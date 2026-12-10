export interface EmbeddingIdentity {
  provider: string;
  name: string;
  version: string;
  dimensions: number;
  taskMode: string;
}

export type EmbeddingTask = 'document' | 'query';
export interface EmbeddingUsage {
  promptTokens?: number;
  totalTokens?: number;
  billableCharacters?: number;
}
export interface EmbeddingResult {
  vectors: number[][];
  usage: EmbeddingUsage | null;
}
export interface EmbeddingProvider {
  embed(
    model: EmbeddingIdentity,
    inputs: string[],
    task: EmbeddingTask,
    signal: AbortSignal,
  ): Promise<EmbeddingResult>;
}

export class EmbeddingError extends Error {
  constructor(
    readonly code: string,
    readonly retryable = false,
    readonly retryAfterMs = 0,
  ) {
    super(code);
  }
}

export const MAX_ATTEMPTS = 2;
export const LEASE_SECONDS = 75;
export const MAX_QUERY_CHARACTERS = 2000;
export const MAX_DIMENSIONS = 3072;
