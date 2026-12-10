import type { EmbeddingIdentity } from '../embeddings/embedding-types';
import type { EvidenceHit } from '../embeddings/semantic-search.service';

export const RETRIEVAL_MODES = ['vector', 'keyword', 'hybrid'] as const;
export type RetrievalMode = (typeof RETRIEVAL_MODES)[number];
export const MAX_CANDIDATES_PER_METHOD = 20;
export const MAX_MERGED_CANDIDATES = 40;

export type ChunkEvidence = Omit<EvidenceHit, 'score'>;
export interface MethodRank {
  rank: number;
  score: number;
}
export interface RetrievalHit extends ChunkEvidence {
  methods: { vector?: MethodRank; keyword?: MethodRank };
  rrfScore?: number;
  rerankBoost?: number;
}

export interface RetrievalOptions {
  mode: RetrievalMode;
  topK: number;
  rerank?: boolean;
  signal: AbortSignal;
  minimum: (model: EmbeddingIdentity) => number;
}
