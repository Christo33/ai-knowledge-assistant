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

  constructor(private readonly jobs: DocumentJobs) {}

  onModuleInit() {
    if (process.env.DATABASE_URL) this.schedule();
  }

  async onModuleDestroy() {
    this.shutdown.abort();
    clearTimeout(this.timer);
    await this.active;
  }

  private schedule() {
    if (this.shutdown.signal.aborted) return;
    this.timer = setTimeout(() => {
      this.active = this.processOne()
        .catch(() => {
          this.logger.warn(
            'Document job could not be processed. Outstanding leases can be recovered.',
          );
        })
        .finally(() => this.schedule());
    }, 1000).unref();
  }

  @Observed('document.job')
  private async processOne() {
    const claim = await this.jobs.claim();
    if (!claim || this.shutdown.signal.aborted) return;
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
      if (this.shutdown.signal.aborted) return;
      const failure =
        error instanceof ExtractionError
          ? error
          : new ExtractionError('WORKER_FAILURE', true);
      await this.jobs.fail(claim, failure);
      return;
    }
    await this.jobs.succeed(claim, chunks);
  }
}
