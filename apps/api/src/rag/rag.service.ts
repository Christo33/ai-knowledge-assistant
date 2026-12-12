import {
  ConflictException,
  HttpException,
  Inject,
  Injectable,
} from '@nestjs/common';
import { EmbeddingError } from '../embeddings/embedding-types';
import { llmErrors } from '../llm/llm-http';
import { LlmLimits } from '../llm/llm-limits';
import { GenerationOptions, LlmService } from '../llm/llm.service';
import { LlmError, ProviderId } from '../llm/llm.types';
import { RetrievalService } from '../retrieval/retrieval.service';
import { RetrievalMode } from '../retrieval/retrieval.types';
import { RAG_CONFIG, RagConfig } from './rag.config';
import { assembleContext } from './rag-context';
import { abstain, validateAnswer } from './rag-output';
import { RAG_PROMPT } from './rag-prompt';

export interface RagQuestion {
  collectionId: string;
  provider: ProviderId;
  question: string;
  topK: number;
  minSimilarity?: number;
  mode?: RetrievalMode;
  rerank?: boolean;
}

@Injectable()
export class RagService {
  private readonly requests = new LlmLimits();

  constructor(
    private readonly retrievalService: RetrievalService,
    private readonly llm: LlmService,
    @Inject(RAG_CONFIG) private readonly config: RagConfig,
  ) {}

  async ask(
    input: RagQuestion,
    disconnect: AbortSignal,
    generationOptions?: GenerationOptions,
  ) {
    const start = performance.now();
    const signal = AbortSignal.any([
      AbortSignal.timeout(this.config.timeoutMs),
      disconnect,
    ]);
    const deadline = start + this.config.timeoutMs;
    let stage = 'admission';
    let abort!: () => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      abort = () => reject(new LlmError('timeout'));
    });
    signal.addEventListener('abort', abort, { once: true });
    try {
      const operation = this.requests.withSlot(async () => {
        signal.throwIfAborted();
        this.requests.recordAttempt();
        stage = 'retrieval';
        const result = await this.retrievalService.retrieve(
          input.collectionId,
          input.question,
          {
            mode: input.mode ?? 'vector',
            rerank: input.rerank,
            topK: input.topK,
            signal,
            minimum: (model) =>
              Math.max(
                this.config.minimumForModel(model),
                input.minSimilarity ?? -1,
              ),
          },
        );
        if (result.hits.some((hit) => hit.collectionId !== input.collectionId))
          throw new LlmError('invalid_citation');
        const retrieval = {
          collectionId: input.collectionId,
          requestedMode: result.requestedMode,
          mode: result.mode,
          degraded: result.degraded,
          reranked: result.reranked,
          candidateCounts: result.candidateCounts,
          embeddingModelId: result.modelId,
          threshold: result.threshold,
          retrieved: result.hits.length,
          latencyMs: Math.round(performance.now() - start),
          usage: result.usage,
        };
        const onAbstain = (
          reason: 'no_evidence' | 'context_budget',
          included = 0,
        ) => ({
          ...abstain(),
          retrieval: { ...retrieval, included },
          generation: null,
          reason,
        });
        if (performance.now() >= deadline) throw new LlmError('timeout');
        if (!result.hits.length) return onAbstain('no_evidence');

        stage = 'generation';
        const context = assembleContext(
          input.question,
          result.hits,
          this.config.contextTokens,
          this.llm.contextTokens(input.provider),
        );
        if (!context.sources.length) return onAbstain('context_budget');
        const hits = context.sources.map((source) => source.hit);
        const check = async () => {
          if (
            !(await this.retrievalService.evidenceIsCurrent(
              input.collectionId,
              result.modelId,
              hits,
              signal,
            ))
          ) {
            throw new ConflictException({
              message: 'Retrieved evidence changed. Retry the request.',
              code: 'stale_context',
            });
          }
          if (performance.now() >= deadline) throw new LlmError('timeout');
        };
        await check();
        let generated;
        try {
          generated = await this.llm.generateStructured(
            input.provider,
            context.request,
            RAG_PROMPT.version,
            (json) => validateAnswer(json, context.sources),
            signal,
            generationOptions,
          );
        } catch (error) {
          if (error instanceof LlmError && error.code === 'context_limit') {
            return onAbstain('context_budget', context.sources.length);
          }
          throw error;
        }
        await check();
        return {
          ...generated.output,
          retrieval: { ...retrieval, included: context.sources.length },
          generation: {
            ...generated.metadata,
            inputTokens: generated.inputTokens,
            contextTokensEstimated: context.contextTokens,
            outputTokensReserved: context.request.maxOutputTokens,
          },
          reason:
            generated.output.status === 'insufficient_evidence'
              ? 'insufficient_evidence'
              : null,
        };
      });
      // A database round trip may still be settling. It keeps the request slot,
      // while the caller and outbound transports observe the deadline immediately.
      return await Promise.race([operation, cancelled]);
    } catch (error) {
      if (
        signal.aborted ||
        performance.now() >= deadline ||
        (error instanceof LlmError && error.code === 'timeout')
      ) {
        throw new HttpException(
          { message: 'RAG request deadline exceeded', code: 'timeout', stage },
          504,
        );
      }
      if (error instanceof EmbeddingError) {
        const status =
          error.code === 'timeout'
            ? 504
            : ['disabled', 'upstream_auth', 'upstream_transient'].includes(
                  error.code,
                )
              ? 503
              : 502;
        throw new HttpException(
          {
            message: 'Embedding provider could not complete retrieval',
            code: error.code,
            stage,
          },
          status,
        );
      }
      if (error instanceof LlmError) {
        const [status, message] = llmErrors[error.code];
        throw new HttpException({ message, code: error.code, stage }, status);
      }
      throw error;
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }
}
