import { Observed } from '../observability/telemetry';
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { chunkText } from './chunking';
import { DocumentJobs } from './document-jobs';
import { ExtractionError, extractText } from './extraction';
import { PROCESSING_TIMEOUT_MS } from './ingestion-limits';

@Injectable()
export class DocumentWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DocumentWorker.name);
  private readonly shutdown = new AbortController();
  private timer?: NodeJS.Timeout;
  private active?: Promise<void>;
  private wakeRequested = false;
  private idleDelay = 1000;

  constructor(private readonly jobs: DocumentJobs) {}

  onModuleInit() {
    if (this.enabled) this.schedule(1000);
  }

  async onModuleDestroy() {
    this.shutdown.abort();
    clearTimeout(this.timer);
    await this.active;
  }

  private get enabled() {
    return (
      !!process.env.DATABASE_URL &&
      process.env.DOCUMENT_WORKER_PAUSED !== 'true'
    );
  }

  wake() {
    if (!this.enabled || this.shutdown.signal.aborted) return;
    this.idleDelay = 1000;
    if (this.active) {
      this.wakeRequested = true;
      return;
    }
    this.schedule(0);
  }

  private schedule(delay: number) {
    clearTimeout(this.timer);
    if (this.shutdown.signal.aborted) return;
    this.timer = setTimeout(() => {
      const cycle = this.processOne()
        .catch(() => {
          this.logger.warn(
            'Document job could not be processed. Outstanding leases can be recovered.',
          );
          return false;
        })
        .then((processed) => {
          this.active = undefined;
          if (this.wakeRequested) {
            this.wakeRequested = false;
            this.wake();
            return;
          }
          this.idleDelay = processed
            ? 1000
            : Math.min(4000, this.idleDelay * 2);
          this.schedule(this.idleDelay);
        });
      this.active = cycle;
    }, delay).unref();
  }

  @Observed('document.job')
  private async processOne() {
    const claim = await this.jobs.claim();
    if (!claim || this.shutdown.signal.aborted) return false;
    const signal = AbortSignal.any([
      this.shutdown.signal,
      AbortSignal.timeout(PROCESSING_TIMEOUT_MS),
    ]);
    let chunks;
    try {
      const { format, payload } = await this.jobs.load(claim);
      if (signal.aborted) throw new ExtractionError('TIMEOUT', true);
      const text = await extractText(format, payload, signal);
      chunks = chunkText(text);
      if (signal.aborted) throw new ExtractionError('TIMEOUT', true);
    } catch (error) {
      if (this.shutdown.signal.aborted) return false;
      const failure =
        error instanceof ExtractionError
          ? error
          : new ExtractionError('WORKER_FAILURE', true);
      await this.jobs.fail(claim, failure);
      return true;
    }
    await this.jobs.succeed(claim, chunks);
    return true;
  }
}
