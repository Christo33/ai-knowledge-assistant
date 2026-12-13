import { Observed } from '../observability/telemetry';
import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { LlmLimits } from '../llm/llm-limits';
import { EmbeddingError } from '../embeddings/embedding-types';
import {
  NoActiveEmbeddingModel,
  SemanticSearchService,
} from '../embeddings/semantic-search.service';
import { KeywordSearchService } from './keyword-search.service';
import { fuseRanks, rankedMethod, rerankCandidates } from './rank-fusion';
import { RETRIEVAL_CONFIG, RetrievalConfig } from './retrieval.config';
import { RetrievalHit, RetrievalOptions } from './retrieval.types';

function unavailable(error: unknown) {
  if (error instanceof NoActiveEmbeddingModel)
    return 'no_active_embedding_model';
  if (
    error instanceof EmbeddingError &&
    ['disabled', 'upstream_auth', 'upstream_transient', 'timeout'].includes(
      error.code,
    )
  ) {
    return error.code;
  }
}

@Injectable()
export class RetrievalService {
  private readonly requests = new LlmLimits();
  constructor(
    private readonly semantic: SemanticSearchService,
    private readonly keyword: KeywordSearchService,
    @Inject(RETRIEVAL_CONFIG) private readonly config: RetrievalConfig,
  ) {}

  retrieveLimited(
    collectionId: string,
    query: string,
    options: RetrievalOptions,
  ) {
    return this.requests.withSlot(() => {
      options.signal.throwIfAborted();
      this.requests.recordAttempt();
      return this.retrieve(collectionId, query, options);
    });
  }

  @Observed('retrieval')
  async retrieve(
    collectionId: string,
    query: string,
    options: RetrievalOptions,
  ) {
    if (query.includes(String.fromCharCode(0)))
      throw new BadRequestException('Query contains an invalid character');
    const { mode, signal, topK } = options;
    signal.throwIfAborted();
    if (options.rerank && (mode !== 'hybrid' || !this.config.rerankEnabled)) {
      throw new BadRequestException(
        'Reranking requires hybrid mode and server enablement',
      );
    }
    const { candidatesPerMethod } = this.config;
    const base = {
      requestedMode: mode,
      mode,
      degraded: null as { reason: string } | null,
      reranked: false,
    };
    if (mode === 'vector') {
      const result = await this.semantic.retrieve(
        collectionId,
        query,
        Math.min(topK, candidatesPerMethod),
        options,
      );
      return {
        ...base,
        ...result,
        candidateCounts: { vector: result.hits.length, keyword: null },
        hits: rankedMethod(result.hits, 'vector'),
      };
    }
    const keywords = this.keyword.search(
      collectionId,
      query,
      candidatesPerMethod,
      signal,
    );
    if (mode === 'keyword') {
      const results = await keywords;
      return {
        ...base,
        modelId: null,
        threshold: null,
        usage: null,
        candidateCounts: { vector: null, keyword: results.length },
        hits: rankedMethod(results, 'keyword').slice(0, topK),
      };
    }
    const [vector, keyword] = await Promise.allSettled([
      this.semantic.retrieve(collectionId, query, candidatesPerMethod, options),
      keywords,
    ]);
    signal.throwIfAborted();
    if (keyword.status === 'rejected') throw keyword.reason;
    if (vector.status === 'rejected') {
      const reason = unavailable(vector.reason);
      if (!this.config.allowKeywordFallback || !reason) throw vector.reason;
      return {
        ...base,
        mode: 'keyword' as const,
        degraded: { reason },
        modelId: null,
        threshold: null,
        usage: null,
        candidateCounts: { vector: null, keyword: keyword.value.length },
        hits: rankedMethod(keyword.value, 'keyword').slice(0, topK),
      };
    }
    const fused = fuseRanks(vector.value.hits, keyword.value, this.config);
    const reranked = Boolean(
      options.rerank && this.config.rerankMaxFraction && fused.length,
    );
    const hits = reranked ? rerankCandidates(fused, query, this.config) : fused;
    return {
      ...base,
      ...vector.value,
      reranked,
      candidateCounts: {
        vector: vector.value.hits.length,
        keyword: keyword.value.length,
      },
      hits: hits.slice(0, topK),
    };
  }

  async evidenceIsCurrent(
    collectionId: string,
    modelId: string | null,
    hits: RetrievalHit[],
    signal: AbortSignal,
  ) {
    const vectorHits = hits.flatMap((hit) =>
      hit.methods.vector ? [{ ...hit, score: hit.methods.vector.score }] : [],
    );
    const keywordHits = hits.filter((hit) => !hit.methods.vector);
    if (
      vectorHits.length &&
      (!modelId ||
        !(await this.semantic.evidenceIsCurrent(
          collectionId,
          modelId,
          vectorHits,
          signal,
        )))
    ) {
      return false;
    }
    return (
      !keywordHits.length ||
      this.keyword.evidenceIsCurrent(collectionId, keywordHits, signal)
    );
  }
}
