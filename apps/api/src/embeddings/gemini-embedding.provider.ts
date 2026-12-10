import { z } from 'zod';
import { LlmError } from '../llm/llm.types';
import { postJson } from '../llm/provider-http';
import {
  EmbeddingError,
  EmbeddingIdentity,
  EmbeddingProvider,
  EmbeddingTask,
} from './embedding-types';

const vectorSchema = z.object({ values: z.array(z.number()) });
const responseSchema = z.object({
  embedding: vectorSchema.optional(),
  embeddings: z.array(vectorSchema).optional(),
  metadata: z.object({ billableCharacterCount: z.unknown() }).nullish(),
  usageMetadata: z
    .object({ promptTokenCount: z.unknown(), totalTokenCount: z.unknown() })
    .nullish(),
});

function count(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

export class GeminiEmbeddingProvider implements EmbeddingProvider {
  constructor(
    private readonly key: string,
    private readonly fetcher: typeof fetch,
  ) {}

  async embed(
    model: EmbeddingIdentity,
    inputs: string[],
    task: EmbeddingTask,
    signal: AbortSignal,
  ) {
    const request = (text: string) => ({
      content: { parts: [{ text }] },
      taskType:
        model.taskMode === 'retrieval'
          ? task === 'document'
            ? 'RETRIEVAL_DOCUMENT'
            : 'RETRIEVAL_QUERY'
          : undefined,
      outputDimensionality: model.dimensions,
    });
    const single = task === 'query';
    const method = single ? 'embedContent' : 'batchEmbedContents';
    const body = single
      ? request(inputs[0])
      : {
          requests: inputs.map((text) => ({
            model: 'models/' + model.name,
            ...request(text),
          })),
        };
    let payload: unknown;
    try {
      payload = await postJson(
        this.fetcher,
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model.name)}:${method}`,
        { 'x-goog-api-key': this.key },
        body,
        signal,
        1024 * 1024,
      );
    } catch (error) {
      if (!(error instanceof LlmError)) throw error;
      throw new EmbeddingError(
        error.code,
        error.code === 'timeout' || error.code === 'upstream_transient',
        error.retryAfterMs,
      );
    }
    const parsed = responseSchema.safeParse(payload);
    if (!parsed.success) throw new EmbeddingError('invalid_output');
    const { embedding, embeddings, metadata, usageMetadata } = parsed.data;
    const vectors = single
      ? embedding
        ? [embedding.values]
        : []
      : (embeddings?.map((value) => value.values) ?? []);
    if (vectors.length !== inputs.length)
      throw new EmbeddingError('invalid_output');
    const usage = {
      promptTokens: count(usageMetadata?.promptTokenCount),
      totalTokens: count(usageMetadata?.totalTokenCount),
      billableCharacters: count(metadata?.billableCharacterCount),
    };
    return {
      vectors,
      usage: Object.values(usage).some((value) => value !== undefined)
        ? usage
        : null,
    };
  }
}
