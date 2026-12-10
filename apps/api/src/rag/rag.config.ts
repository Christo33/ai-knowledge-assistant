import { z } from 'zod';
import { EmbeddingIdentity } from '../embeddings/embedding-types';

const thresholds = z
  .array(
    z.strictObject({
      provider: z.string().min(1).max(24),
      name: z.string().min(1).max(128),
      version: z.string().min(1).max(64),
      threshold: z.number().min(-1).max(1),
    }),
  )
  .max(32);

export interface RagConfig {
  contextTokens: number;
  timeoutMs: number;
  minimumForModel: (model: EmbeddingIdentity) => number;
}

export const RAG_CONFIG = Symbol('RAG_CONFIG');

export function readRagConfig(env: NodeJS.ProcessEnv): RagConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(env.RAG_MODEL_THRESHOLDS || '[]');
  } catch {
    raw = undefined;
  }
  const result = thresholds.safeParse(raw);
  const rules = result.success ? result.data : [];
  const contextTokens = Number(env.RAG_CONTEXT_TOKENS);
  const timeoutMs = Number(env.RAG_TIMEOUT_MS);
  return {
    contextTokens:
      Number.isInteger(contextTokens) &&
      contextTokens > 0 &&
      contextTokens <= 12_000
        ? contextTokens
        : 3000,
    timeoutMs:
      Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 60_000
        ? timeoutMs
        : 60_000,
    minimumForModel: (model) =>
      rules.reduce(
        (minimum, rule) =>
          rule.provider === model.provider &&
          rule.name === model.name &&
          rule.version === model.version
            ? Math.max(minimum, rule.threshold)
            : minimum,
        -1,
      ),
  };
}
