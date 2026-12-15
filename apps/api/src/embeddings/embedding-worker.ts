import { Observed } from '../observability/telemetry';
import { SecurityFault, SecurityService } from '../security/security.service';
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { EmbeddingJobs } from './embedding-jobs';
import { EmbeddingProviderService } from './embedding-provider.service';
import { EmbeddingRegistry } from './embedding-registry';
import { EmbeddingError } from './embedding-types';

@Injectable()
export class EmbeddingWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EmbeddingWorker.name);
  private readonly stop = new AbortController();
  private timer?: NodeJS.Timeout;
  private active?: Promise<void>;

  constructor(
    private readonly jobs: EmbeddingJobs,
    private readonly provider: EmbeddingProviderService,
    private readonly registry: EmbeddingRegistry,
    private readonly security: SecurityService,
  ) {}

  onModuleInit() {
    if (
      process.env.DATABASE_URL &&
      process.env.EMBEDDING_WORKER_PAUSED !== 'true' &&
      this.registry.config.models.length
    )
      this.schedule();
  }

  async onModuleDestroy() {
    this.stop.abort();
    clearTimeout(this.timer);
    await this.active;
  }

  private schedule() {
    if (this.stop.signal.aborted) return;
    this.timer = setTimeout(() => {
      this.active = this.process()
        .catch(() => {
          this.logger.warn(
            'Embedding batch could not be completed. Expired leases are recoverable.',
          );
        })
        .finally(() => this.schedule());
    }, 1000).unref();
  }

  @Observed('embedding.job')
  private async process() {
    const batch = await this.jobs.claim();
    if (!batch || this.stop.signal.aborted) return;
    const start = performance.now();
    let result;
    try {
      result = await this.security.embeddingJob(batch.collectionId, () =>
        this.provider.embed(
          batch.model,
          batch.items.map((item) => item.content),
          'document',
          this.stop.signal,
        ),
      );
    } catch (error) {
      if (this.stop.signal.aborted) return;
      const failure =
        error instanceof EmbeddingError
          ? error
          : new EmbeddingError(
              'provider_failure',
              !(error instanceof SecurityFault),
            );
      await this.jobs.finish(batch, { error: failure });
      this.logger.warn({
        modelId: batch.model.id,
        code: failure.code,
        latencyMs: Math.round(performance.now() - start),
      });
      return;
    }
    await this.jobs.finish(batch, result);
    this.logger.log({
      modelId: batch.model.id,
      count: batch.items.length,
      usage: result.usage,
      latencyMs: Math.round(performance.now() - start),
    });
  }
}
