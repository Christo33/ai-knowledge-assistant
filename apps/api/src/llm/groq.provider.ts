import { groqToolRound } from './native-tool-rounds';
import type { ToolRoundRequest } from './tool-round.types';
import { z } from 'zod';
import { ProviderConfig } from './llm.config';
import { GenerationRequest, LlmError, LlmProvider } from './llm.types';
import { normalizeUsage, postJson } from './provider-http';
import { answerJsonSchema } from './structured-output';

const responseSchema = z.object({
  choices: z
    .array(
      z.object({
        finish_reason: z.literal('stop'),
        message: z.object({ content: z.string() }),
      }),
    )
    .length(1),
  usage: z
    .object({
      prompt_tokens: z.unknown(),
      completion_tokens: z.unknown(),
      total_tokens: z.unknown(),
      completion_tokens_details: z
        .object({ reasoning_tokens: z.unknown() })
        .nullish(),
    })
    .nullish(),
});

export class GroqProvider implements LlmProvider {
  readonly id = 'groq';
  readonly model: string;
  readonly contextTokens: number;
  readonly toolsEnabled: boolean;

  constructor(
    private readonly config: Extract<ProviderConfig, { id: 'groq' }>,
    private readonly fetcher: typeof fetch,
    private readonly streamFetcher = fetcher,
  ) {
    this.model = config.model;
    this.contextTokens = config.contextTokens;
    this.toolsEnabled = config.toolsEnabled;
  }

  toolRound(request: ToolRoundRequest, signal: AbortSignal) {
    return groqToolRound(
      this.fetcher,
      this.config.apiKey,
      this.model,
      request,
      signal,
    );
  }

  prepareStream(request: GenerationRequest) {
    return {
      url: 'https://api.groq.com/openai/v1/chat/completions',
      headers: { Authorization: `Bearer ${this.config.apiKey}` },
      fetcher: this.streamFetcher,
      body: {
        model: this.model,
        messages: [
          { role: 'system', content: request.system },
          { role: 'user', content: request.user },
        ],
        max_completion_tokens: request.maxOutputTokens,
        stream: true,
        response_format: { type: 'json_object' },
      },
    };
  }

  async generate(request: GenerationRequest, signal: AbortSignal) {
    const responseFormat =
      this.config.outputMode === 'json_schema'
        ? {
            type: 'json_schema',
            json_schema: {
              name: request.responseFormat?.name ?? 'general_answer',
              strict: true,
              schema: request.responseFormat?.schema ?? answerJsonSchema,
            },
          }
        : { type: 'json_object' };
    const value = await postJson(
      this.fetcher,
      'https://api.groq.com/openai/v1/chat/completions',
      { Authorization: `Bearer ${this.config.apiKey}` },
      {
        model: this.model,
        messages: [
          { role: 'system', content: request.system },
          { role: 'user', content: request.user },
        ],
        max_completion_tokens: request.maxOutputTokens,
        response_format: responseFormat,
      },
      signal,
    );
    const result = responseSchema.safeParse(value);
    if (!result.success) throw new LlmError('invalid_output');

    const usage = result.data.usage;
    return {
      json: result.data.choices[0].message.content,
      usage: normalizeUsage({
        inputTokens: usage?.prompt_tokens,
        outputTokens: usage?.completion_tokens,
        totalTokens: usage?.total_tokens,
        reasoningTokens: usage?.completion_tokens_details?.reasoning_tokens,
      }),
    };
  }
}
