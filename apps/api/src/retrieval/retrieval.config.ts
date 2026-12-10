import { MAX_CANDIDATES_PER_METHOD } from './retrieval.types';

export interface RetrievalConfig {
  candidatesPerMethod: number;
  rrfK: number;
  vectorWeight: number;
  keywordWeight: number;
  allowKeywordFallback: boolean;
  rerankEnabled: boolean;
  rerankMaxFraction: number;
}

export const RETRIEVAL_CONFIG = Symbol('RETRIEVAL_CONFIG');

function number(
  value: string | undefined,
  min: number,
  max: number,
  fallback: number,
  integer = false,
) {
  const parsed = value?.trim() ? Number(value) : NaN;
  return Number.isFinite(parsed) &&
    parsed >= min &&
    parsed <= max &&
    (!integer || Number.isInteger(parsed))
    ? parsed
    : fallback;
}

export function readRetrievalConfig(env: NodeJS.ProcessEnv): RetrievalConfig {
  return {
    candidatesPerMethod: number(
      env.RETRIEVAL_CANDIDATES,
      1,
      MAX_CANDIDATES_PER_METHOD,
      20,
      true,
    ),
    rrfK: number(env.RETRIEVAL_RRF_K, 1, 200, 60, true),
    vectorWeight: number(env.RETRIEVAL_VECTOR_WEIGHT, 0.1, 10, 1),
    keywordWeight: number(env.RETRIEVAL_KEYWORD_WEIGHT, 0.1, 10, 1),
    allowKeywordFallback: env.RETRIEVAL_ALLOW_KEYWORD_FALLBACK === 'true',
    rerankEnabled: env.RETRIEVAL_RERANK_ENABLED === 'true',
    rerankMaxFraction: number(env.RETRIEVAL_RERANK_MAX_FRACTION, 0, 0.25, 0.1),
  };
}
