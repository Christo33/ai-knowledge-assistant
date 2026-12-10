import { Injectable, Logger } from '@nestjs/common';
import { setTimeout as wait } from 'node:timers/promises';
import { LlmLimits } from './llm-limits';
import {
  GenerationRequest,
  LlmError,
  LlmProvider,
  MAX_OUTPUT_TOKENS,
  ProviderId,
  ProviderResult,
  TokenUsage,
} from './llm.types';
import { GENERAL_ANSWER_PROMPT } from './prompt';
import { ProviderRegistry } from './provider.registry';
import { parseAnswer, StructuredAnswer } from './structured-output';

interface GenerationResponse extends StructuredAnswer {
  metadata: {
    provider: ProviderId;
    model: string;
    promptVersion: string;
    usage: TokenUsage | null;
    latencyMs: number;
  };
}

@Injectable()
export class LlmService {
  private readonly limits = new LlmLimits();
  private readonly logger = new Logger(LlmService.name);

  constructor(private readonly registry: ProviderRegistry) {}

  async generate(
    providerId: ProviderId,
    user: string,
  ): Promise<GenerationResponse> {
    const start = performance.now();
    let model: string | undefined;
    let usage: TokenUsage | null = null;
    let attempts = 0;
    try {
      const provider = this.registry.get(providerId);
      model = provider.model;
      const system = GENERAL_ANSWER_PROMPT.system;
      const estimatedTokens =
        Buffer.byteLength(system + user, 'utf8') + 256 + MAX_OUTPUT_TOKENS;
      if (estimatedTokens > provider.contextTokens)
        throw new LlmError('context_limit');

      const result = await this.limits.withSlot(() => {
        const deadline = start + this.registry.timeoutMs;
        const remainingMs = Math.floor(deadline - performance.now());
        if (remainingMs <= 0) throw new LlmError('timeout');
        const signal = AbortSignal.timeout(remainingMs);
        return this.generateWithRetry(
          provider,
          { system, user, maxOutputTokens: MAX_OUTPUT_TOKENS },
          signal,
          deadline,
          () => {
            this.limits.recordAttempt();
            attempts++;
          },
        );
      });

      usage = result.usage;
      const answer = parseAnswer(result.json);
      const latencyMs = Math.round(performance.now() - start);
      const metadata = {
        provider: providerId,
        model,
        promptVersion: GENERAL_ANSWER_PROMPT.version,
        usage,
        latencyMs,
      };
      this.logger.log({ ...metadata, attempts, outcome: 'ok' });
      return { ...answer, metadata };
    } catch (error) {
      const normalized =
        error instanceof LlmError ? error : new LlmError('internal');
      this.logger.warn({
        provider: providerId,
        model,
        attempts,
        usage,
        latencyMs: Math.round(performance.now() - start),
        outcome: normalized.code,
      });
      throw normalized;
    }
  }

  private async generateWithRetry(
    provider: LlmProvider,
    request: GenerationRequest,
    signal: AbortSignal,
    deadline: number,
    reserveAttempt: () => void,
  ): Promise<ProviderResult> {
    for (let attempt = 0; ; attempt++) {
      if (signal.aborted || performance.now() >= deadline)
        throw new LlmError('timeout');
      reserveAttempt();
      try {
        const result = await provider.generate(request, signal);
        if (signal.aborted || performance.now() >= deadline)
          throw new LlmError('timeout');
        return result;
      } catch (error) {
        if (signal.aborted || performance.now() >= deadline)
          throw new LlmError('timeout');
        if (
          !(error instanceof LlmError) ||
          error.code !== 'upstream_transient' ||
          attempt > 0
        )
          throw error;

        const delay = Math.max(error.retryAfterMs, 200);
        if (delay >= deadline - performance.now()) throw error;
        await wait(delay, undefined, { signal }).catch(() => {
          throw new LlmError('timeout');
        });
      }
    }
  }
}
