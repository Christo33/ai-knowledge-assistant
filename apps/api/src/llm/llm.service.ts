import { nativeResponse, type NativePlan } from './native-stream';
import { hasCredential } from '../security/content';
import { Injectable, Logger } from '@nestjs/common';
import { setTimeout as wait } from 'node:timers/promises';
import { LlmLimits } from './llm-limits';
import {
  GenerationRequest,
  LlmError,
  MAX_OUTPUT_TOKENS,
  ProviderId,
  TokenUsage,
} from './llm.types';
import { GENERAL_ANSWER_PROMPT } from './prompt';
import { ProviderRegistry } from './provider.registry';
import type { ToolRoundRequest } from './tool-round.types';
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

export interface GenerationOptions {
  reserveAttempt?: () => void;
  retry?: boolean;
  countTokens?: boolean;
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

  prepareNative(providerId: ProviderId, user: string) {
    const provider = this.registry.get(providerId);
    const request = {
      system: GENERAL_ANSWER_PROMPT.system,
      user,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
    };
    if (
      estimateInputTokens(request) + request.maxOutputTokens >
      provider.contextTokens
    )
      throw new LlmError('context_limit');
    if (!provider.prepareStream) throw new LlmError('disabled');
    return provider.prepareStream(request);
  }

  native(provider: ProviderId, plan: NativePlan, parent: AbortSignal) {
    return this.limits.withSlot(async () => {
      const signal = AbortSignal.any([
        parent,
        AbortSignal.timeout(this.registry.timeoutMs),
      ]);
      signal.throwIfAborted();
      this.limits.recordAttempt();
      const result = await nativeResponse(provider, plan, signal);
      if (hasCredential(result.json)) throw new LlmError('invalid_output');
      const output = parseAnswer(result.json);
      if (
        hasCredential(JSON.stringify(output)) ||
        output.answer.includes(GENERAL_ANSWER_PROMPT.system) ||
        /<\/?(?:think|analysis|reasoning)\b/iu.test(JSON.stringify(output))
      )
        throw new LlmError('invalid_output');
      const deltas: string[] = [];
      let chunk = '';
      for (const delta of result.deltas) {
        for (const point of delta) {
          if (chunk.length + point.length > 1000) {
            deltas.push(chunk);
            chunk = '';
          }
          chunk += point;
        }
      }
      if (chunk) deltas.push(chunk);
      return { output, usage: result.usage, deltas };
    });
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
    options?: GenerationOptions,
  ) {
    return this.run(providerId, request, promptVersion, parse, signal, options);
  }

  async toolRound(
    providerId: ProviderId,
    request: ToolRoundRequest,
    parent: AbortSignal,
    reserve: (input: number, output: number) => void,
  ) {
    const provider = this.registry.get(providerId);
    const native = provider.toolRound?.bind(provider);
    if (!provider.toolsEnabled || !native)
      throw new LlmError('tool_calling_unsupported');
    const input = Buffer.byteLength(JSON.stringify(request), 'utf8') + 512;
    if (input + request.maxOutputTokens > provider.contextTokens)
      throw new LlmError('context_limit');
    return this.limits.withSlot(async () => {
      const timeout = AbortSignal.timeout(this.registry.timeoutMs);
      const signal = AbortSignal.any([timeout, parent]);
      const result = await this.withRetry(
        () => native(request, signal),
        signal,
        performance.now() + this.registry.timeoutMs,
        () => {
          reserve(input, request.maxOutputTokens);
          this.limits.recordAttempt();
        },
      );
      if (hasCredential(JSON.stringify(result)))
        throw new LlmError('invalid_output');
      return { ...result, model: provider.model };
    });
  }

  private async run<T>(
    providerId: ProviderId,
    request: GenerationRequest,
    promptVersion: string,
    parse: (json: string) => T,
    parentSignal?: AbortSignal,
    options?: GenerationOptions,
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
          options?.reserveAttempt?.();
          this.limits.recordAttempt();
          attempts++;
        };
        if (
          options?.countTokens !== false &&
          request.responseFormat &&
          provider.countInputTokens
        ) {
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
        return this.withRetry(
          () => provider.generate(request, signal),
          signal,
          deadline,
          reserve,
          options?.retry,
        );
      });

      usage = result.usage;
      if (hasCredential(result.json)) throw new LlmError('invalid_output');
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

  private async withRetry<T>(
    run: () => Promise<T>,
    signal: AbortSignal,
    deadline: number,
    reserveAttempt: () => void,
    retry = true,
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      if (signal.aborted || performance.now() >= deadline)
        throw new LlmError('timeout');
      reserveAttempt();
      try {
        const result = await run();
        if (signal.aborted || performance.now() >= deadline)
          throw new LlmError('timeout');
        return result;
      } catch (error) {
        if (signal.aborted || performance.now() >= deadline)
          throw new LlmError('timeout');
        if (
          !(error instanceof LlmError) ||
          error.code !== 'upstream_transient' ||
          !retry ||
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
