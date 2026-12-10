import { z } from 'zod';
import { EmbeddingIdentity, MAX_DIMENSIONS } from './embedding-types';

const configuredModels = z
  .array(
    z.strictObject({
      name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
      version: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
      dimensions: z.number().int().min(1).max(MAX_DIMENSIONS),
      taskMode: z.enum(['retrieval', 'none']),
    }),
  )
  .max(16);

export interface EmbeddingConfig {
  models: EmbeddingIdentity[];
  apiKey?: string;
  batchSize: number;
  timeoutMs: number;
}

export function readEmbeddingConfig(env: NodeJS.ProcessEnv): EmbeddingConfig {
  const key = env.GEMINI_EMBEDDING_API_KEY;
  let raw: unknown;
  try {
    raw = JSON.parse(env.GEMINI_EMBEDDING_MODELS || '[]');
  } catch {
    raw = undefined;
  }
  const decoded = configuredModels.safeParse(raw);
  const unique =
    decoded.success &&
    new Set(decoded.data.map((model) => model.name + ':' + model.version))
      .size === decoded.data.length;
  const apiKey = key && /^[!-~]+$/.test(key) ? key : undefined;
  const models =
    apiKey && decoded.success && unique
      ? decoded.data.map((model) => ({ ...model, provider: 'gemini' }))
      : [];
  const timeout = Number(env.EMBEDDING_TIMEOUT_MS);
  const batch = Number(env.EMBEDDING_BATCH_SIZE);
  return {
    models,
    apiKey,
    batchSize: Number.isInteger(batch) && batch >= 1 && batch <= 8 ? batch : 8,
    timeoutMs:
      Number.isInteger(timeout) && timeout >= 1 && timeout <= 60_000
        ? timeout
        : 30_000,
  };
}
