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

  constructor(
    private readonly config: Extract<ProviderConfig, { id: 'gemini' }>,
    private readonly fetcher: typeof fetch,
  ) {
    this.model = config.model;
    this.contextTokens = config.contextTokens;
  }

  async generate(request: GenerationRequest, signal: AbortSignal) {
    const value = await postJson(
      this.fetcher,
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:generateContent`,
      { 'x-goog-api-key': this.config.apiKey },
      {
        systemInstruction: { parts: [{ text: request.system }] },
        contents: [{ role: 'user', parts: [{ text: request.user }] }],
        generationConfig: {
          maxOutputTokens: request.maxOutputTokens,
          responseMimeType: 'application/json',
          responseJsonSchema: answerJsonSchema,
        },
      },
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
