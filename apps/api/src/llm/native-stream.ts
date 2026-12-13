import { z } from 'zod';
import { LlmError, ProviderId, TokenUsage } from './llm.types';
import { normalizeUsage } from './provider-http';
import { readSse } from '../streaming/sse-parser';
import { settleProviderStream } from '../security/security.service';

export interface NativePlan {
  url: string;
  headers: Record<string, string>;
  body: object;
  fetcher: typeof fetch;
}

const nullableText = z.string().nullish();
const groqUsage = z.looseObject({
  prompt_tokens: z.unknown(),
  completion_tokens: z.unknown(),
  total_tokens: z.unknown(),
  completion_tokens_details: z
    .object({ reasoning_tokens: z.unknown() })
    .nullish(),
});
const groq = z.object({
  error: z.unknown().optional(),
  choices: z
    .array(
      z.object({
        index: z.literal(0),
        finish_reason: nullableText,
        delta: z
          .object({
            content: nullableText,
            tool_calls: z.unknown().optional(),
            function_call: z.unknown().optional(),
          })
          .nullish(),
      }),
    )
    .max(1),
  usage: groqUsage.nullish(),
  x_groq: z
    .object({ usage: groqUsage.nullish(), error: z.string().nullish() })
    .optional(),
});
const gemini = z.object({
  error: z.unknown().optional(),
  promptFeedback: z.object({ blockReason: z.string().optional() }).optional(),
  candidates: z
    .array(
      z.object({
        index: z.literal(0).optional(),
        finishReason: z.string().optional(),
        content: z
          .object({
            parts: z
              .array(
                z.object({
                  text: z.string().optional(),
                  thought: z.boolean().optional(),
                  functionCall: z.unknown().optional(),
                  executableCode: z.unknown().optional(),
                  codeExecutionResult: z.unknown().optional(),
                }),
              )
              .max(32),
          })
          .optional(),
      }),
    )
    .max(1)
    .optional(),
  usageMetadata: z
    .object({
      promptTokenCount: z.unknown(),
      candidatesTokenCount: z.unknown(),
      totalTokenCount: z.unknown(),
      thoughtsTokenCount: z.unknown(),
    })
    .nullish(),
});

export async function decodeNative(
  provider: ProviderId,
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  received?: () => void,
): Promise<{
  json: string;
  deltas: string[];
  usage: TokenUsage | null;
  rawUsage?: unknown;
}> {
  const deltas: string[] = [];
  let bytes = 0,
    stopped = false,
    done = false,
    usage: TokenUsage | null = null,
    rawUsage: unknown;
  const add = (delta: string | undefined | null) => {
    if (!delta) return;
    bytes += Buffer.byteLength(delta);
    if (stopped || bytes > 16_384 || deltas.length >= 256)
      throw new LlmError('invalid_output');
    deltas.push(delta);
  };
  for await (const frame of readSse(body, signal, undefined, received)) {
    if (done || frame.event === 'error') throw new LlmError('invalid_output');
    if (provider === 'groq' && frame.data === '[DONE]') {
      if (!stopped) throw new LlmError('invalid_output');
      done = true;
      continue;
    }
    const packet: unknown = JSON.parse(frame.data);
    if (provider === 'groq') {
      const data = groq.parse(packet);
      if (data.error || data.x_groq?.error)
        throw new LlmError('upstream_rejected');
      const choice = data.choices[0];
      if (choice?.delta?.tool_calls || choice?.delta?.function_call)
        throw new LlmError('invalid_output');
      add(choice?.delta?.content);
      if (choice?.finish_reason) {
        if (choice.finish_reason !== 'stop' || stopped)
          throw new LlmError('invalid_output');
        stopped = true;
      }
      const reported = data.usage ?? data.x_groq?.usage;
      if (reported) {
        usage = normalizeUsage({
          inputTokens: reported.prompt_tokens,
          outputTokens: reported.completion_tokens,
          totalTokens: reported.total_tokens,
          reasoningTokens: reported.completion_tokens_details?.reasoning_tokens,
        });
        rawUsage = { usage: reported };
      }
    } else {
      const data = gemini.parse(packet);
      if (data.error || data.promptFeedback?.blockReason)
        throw new LlmError('upstream_rejected');
      const choice = data.candidates?.[0];
      for (const part of choice?.content?.parts ?? []) {
        if (
          part.functionCall ||
          part.executableCode ||
          part.codeExecutionResult
        )
          throw new LlmError('invalid_output');
        if (!part.thought) add(part.text);
      }
      if (choice?.finishReason) {
        if (choice.finishReason !== 'STOP' || stopped)
          throw new LlmError('invalid_output');
        stopped = true;
      }
      if (data.usageMetadata) {
        usage = normalizeUsage({
          inputTokens: data.usageMetadata.promptTokenCount,
          outputTokens: data.usageMetadata.candidatesTokenCount,
          totalTokens: data.usageMetadata.totalTokenCount,
          reasoningTokens: data.usageMetadata.thoughtsTokenCount,
        });
        rawUsage = packet;
      }
    }
  }
  if (!stopped || (provider === 'groq' && !done) || !deltas.length)
    throw new LlmError('invalid_output');
  return { json: deltas.join(''), deltas, usage, rawUsage };
}

export async function nativeResponse(
  provider: ProviderId,
  plan: NativePlan,
  parent: AbortSignal,
) {
  const idle = new AbortController();
  const signal = AbortSignal.any([parent, idle.signal]);
  const configured = Number(process.env.SSE_PROVIDER_IDLE_SECONDS);
  const idleMs =
    (Number.isInteger(configured) && configured >= 3 && configured <= 30
      ? configured
      : 15) * 1000;
  let timer: NodeJS.Timeout | undefined;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => idle.abort(), idleMs).unref();
  };
  arm();
  let response: Response | undefined,
    completed = false;
  try {
    response = await plan.fetcher(plan.url, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: {
        ...plan.headers,
        Accept: 'text/event-stream',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(plan.body),
    });
    if (!response.ok)
      throw new LlmError(
        response.status === 401 || response.status === 403
          ? 'upstream_auth'
          : 'upstream_rejected',
      );
    if (
      !response.body ||
      response.headers
        .get('content-type')
        ?.split(';')[0]
        ?.trim()
        .toLowerCase() !== 'text/event-stream'
    )
      throw new LlmError('invalid_output');
    const result = await decodeNative(provider, response.body, signal, arm);
    await settleProviderStream(response, true, result.rawUsage);
    completed = true;
    return result;
  } catch (error) {
    if (response && !completed)
      await settleProviderStream(response, false).catch(() => undefined);
    if (signal.aborted) throw new LlmError('timeout');
    if (error instanceof LlmError) throw error;
    throw new LlmError('invalid_output');
  } finally {
    clearTimeout(timer);
    if (response?.body && !response.body.locked)
      void response.body.cancel().catch(() => undefined);
  }
}
