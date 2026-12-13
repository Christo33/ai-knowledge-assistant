import { geminiToolRound } from './native-tool-rounds';
import type { ToolRoundRequest } from './tool-round.types';
import { z } from 'zod';
import { ProviderConfig } from './llm.config';
import { GenerationRequest, LlmError, LlmProvider } from './llm.types';
import { normalizeUsage, postJson } from './provider-http';
import { answerJsonSchema } from './structured-output';

const responseSchema = z.object({
  candidates: z
    .array(
      z.object({
        finishReason: z.literal('STOP'),
        content: z.object({
          parts: z.array(
            z.object({
              text: z.string().optional(),
              thought: z.boolean().optional(),
            }),
          ),
        }),
      }),
    )
    .length(1),
  usageMetadata: z
    .object({
      promptTokenCount: z.unknown(),
      candidatesTokenCount: z.unknown(),
      totalTokenCount: z.unknown(),
      thoughtsTokenCount: z.unknown(),
    })
    .nullish(),
});

export class GeminiProvider implements LlmProvider {
  readonly id = 'gemini';
  readonly model: string;
  readonly contextTokens: number;
  readonly toolsEnabled: boolean;

  constructor(
    private readonly config: Extract<ProviderConfig, { id: 'gemini' }>,
    private readonly fetcher: typeof fetch,
    private readonly streamFetcher = fetcher,
  ) {
    this.model = config.model;
    this.contextTokens = config.contextTokens;
    this.toolsEnabled = config.toolsEnabled;
  }

  private body(request: GenerationRequest) {
    return {
      systemInstruction: { parts: [{ text: request.system }] },
      contents: [{ role: 'user', parts: [{ text: request.user }] }],
      generationConfig: {
        maxOutputTokens: request.maxOutputTokens,
        responseMimeType: 'application/json',
        responseJsonSchema: request.responseFormat?.schema ?? answerJsonSchema,
      },
    };
  }

  async countInputTokens(request: GenerationRequest, signal: AbortSignal) {
    const response = await postJson(
      this.fetcher,
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:countTokens`,
      { 'x-goog-api-key': this.config.apiKey },
      {
        generateContentRequest: {
          model: `models/${this.model}`,
          ...this.body(request),
        },
      },
      signal,
    );
    const result = z
      .object({ totalTokens: z.number().int().safe().nonnegative() })
      .safeParse(response);
    if (!result.success) throw new LlmError('invalid_output');
    return result.data.totalTokens;
  }

  toolRound(request: ToolRoundRequest, signal: AbortSignal) {
    return geminiToolRound(
      this.fetcher,
      this.config.apiKey,
      this.model,
      request,
      signal,
    );
  }

  prepareStream(request: GenerationRequest) {
    return {
      url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:streamGenerateContent?alt=sse`,
      headers: { 'x-goog-api-key': this.config.apiKey },
      body: this.body(request),
      fetcher: this.streamFetcher,
    };
  }

  async generate(request: GenerationRequest, signal: AbortSignal) {
    const value = await postJson(
      this.fetcher,
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:generateContent`,
      { 'x-goog-api-key': this.config.apiKey },
      this.body(request),
      signal,
    );
    const result = responseSchema.safeParse(value);
    if (!result.success) throw new LlmError('invalid_output');

    const usage = result.data.usageMetadata;
    return {
      json: result.data.candidates[0].content.parts
        .filter((part) => !part.thought)
        .map((part) => part.text)
        .join(''),
      usage: normalizeUsage({
        inputTokens: usage?.promptTokenCount,
        outputTokens: usage?.candidatesTokenCount,
        totalTokens: usage?.totalTokenCount,
        reasoningTokens: usage?.thoughtsTokenCount,
      }),
    };
  }
}
