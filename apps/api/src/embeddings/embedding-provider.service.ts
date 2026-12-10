import { Injectable } from '@nestjs/common';
import { setTimeout as wait } from 'node:timers/promises';
import { toSql } from 'pgvector';
import { EmbeddingRegistry } from './embedding-registry';
import {
  EmbeddingError,
  EmbeddingIdentity,
  EmbeddingTask,
} from './embedding-types';

export function vectorParameter(values: number[], dimensions: number) {
  if (values.length !== dimensions)
    throw new EmbeddingError('dimension_mismatch');
  const rounded = values.map((value) => Math.fround(value));
  if (rounded.some((value) => !Number.isFinite(value)))
    throw new EmbeddingError('invalid_vector');
  const norm = Math.hypot(...rounded);
  if (norm === 0) throw new EmbeddingError('invalid_vector');
  const vector = toSql(rounded.map((value) => value / norm));
  if (vector === null) throw new EmbeddingError('invalid_vector');
  return vector;
}

@Injectable()
export class EmbeddingProviderService {
  constructor(private readonly registry: EmbeddingRegistry) {}

  async embed(
    model: EmbeddingIdentity,
    inputs: string[],
    task: EmbeddingTask,
    shutdown?: AbortSignal,
  ) {
    const adapter = this.registry.adapter(model);
    const timeout = AbortSignal.timeout(this.registry.config.timeoutMs);
    const signal = shutdown ? AbortSignal.any([timeout, shutdown]) : timeout;
    const deadline = performance.now() + this.registry.config.timeoutMs;
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await adapter.embed(model, inputs, task, signal);
        if (signal.aborted || performance.now() >= deadline)
          throw new EmbeddingError('timeout', true);
        return {
          vectors: result.vectors.map((values) =>
            vectorParameter(values, model.dimensions),
          ),
          usage: result.usage,
        };
      } catch (error) {
        if (signal.aborted) throw new EmbeddingError('timeout', true);
        if (
          task === 'document' ||
          attempt > 0 ||
          !(error instanceof EmbeddingError) ||
          !error.retryable
        )
          throw error;
        const delay = Math.max(200, error.retryAfterMs);
        if (delay >= deadline - performance.now()) throw error;
        await wait(delay, undefined, { signal }).catch(() => {
          throw new EmbeddingError('timeout', true);
        });
      }
    }
  }
}
