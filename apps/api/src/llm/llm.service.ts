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
import { parseAnswer } from './structured-output';

export function estimateInputTokens(request: GenerationRequest) {
  return (
    Buffer.byteLength(request.system + request.user, 'utf8') +
    (request.responseFormat
      ? Buffer.byteLength(JSON.stringify(request.responseFormat), 'utf8')
      : 0) +
    256
  );
}

@Injectable()
export class LlmService {
  private readonly limits = new LlmLimits();
  private readonly logger = new Logger(LlmService.name);

  constructor(private readonly registry: ProviderRegistry) {}

  generate(providerId: ProviderId, user: string) {
    return this.run(
      providerId,
      {
        system: GENERAL_ANSWER_PROMPT.system,
        user,
        maxOutputTokens: MAX_OUTPUT_TOKENS,
      },
      GENERAL_ANSWER_PROMPT.version,
      parseAnswer,
    ).then(({ output, metadata }) => ({ ...output, metadata }));
  }

  contextTokens(providerId: ProviderId) {
    return this.registry.get(providerId).contextTokens;
  }

  generateStructured<T>(
    providerId: ProviderId,
    request: GenerationRequest,
    promptVersion: string,
    parse: (json: string) => T,
    signal: AbortSignal,
  ) {
    return this.run(providerId, request, promptVersion, parse, signal);
  }

  private async run<T>(
    providerId: ProviderId,
    request: GenerationRequest,
    promptVersion: string,
    parse: (json: string) => T,
    parentSignal?: AbortSignal,
  ) {
    const start = performance.now();
    let model: string | undefined;
    let usage: TokenUsage | null = null;
    let attempts = 0;
    let inputTokens = { count: estimateInputTokens(request), estimated: true };
    try {
      const provider = this.registry.get(providerId);
      model = provider.model;
      if (
        inputTokens.count + request.maxOutputTokens >
        provider.contextTokens
      ) {
        throw new LlmError('context_limit');
      }

      const result = await this.limits.withSlot(async () => {
        const deadline = start + this.registry.timeoutMs;
        const remainingMs = Math.floor(deadline - performance.now());
        if (remainingMs <= 0 || parentSignal?.aborted)
          throw new LlmError('timeout');
        const timeout = AbortSignal.timeout(remainingMs);
        const signal = parentSignal
          ? AbortSignal.any([parentSignal, timeout])
          : timeout;
        const reserve = () => {
          this.limits.recordAttempt();
          attempts++;
        };
        if (request.responseFormat && provider.countInputTokens) {
          reserve();
          try {
            inputTokens = {
              count: await provider.countInputTokens(request, signal),
              estimated: false,
            };
          } catch (error) {
            // Some otherwise compatible Gemini models reject the CountTokens request.
            if (
              !(error instanceof LlmError) ||
              error.code !== 'upstream_rejected'
            )
              throw error;
          }
          if (
            inputTokens.count + request.maxOutputTokens >
            provider.contextTokens
          )
            throw new LlmError('context_limit');
        }
        return this.generateWithRetry(
          provider,
          request,
          signal,
          deadline,
          reserve,
        );
      });

      usage = result.usage;
      const output = parse(result.json);
      const latencyMs = Math.round(performance.now() - start);
      const metadata = {
        provider: providerId,
        model,
        promptVersion,
        usage,
        latencyMs,
      };
      this.logger.log({ ...metadata, attempts, outcome: 'ok' });
      return { output, metadata, inputTokens };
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
