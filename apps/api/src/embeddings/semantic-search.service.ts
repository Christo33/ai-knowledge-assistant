import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { EmbeddingProviderService } from './embedding-provider.service';
import { lockEmbeddingCollection } from './embedding-sql';
import { EmbeddingIdentity } from './embedding-types';

export interface SearchHit {
  documentId: string;
  collectionId: string;
  chunkIndex: number;
  filename: string;
  format: string;
  start: number;
  content: string;
  score: number;
}

export interface EvidenceHit extends SearchHit {
  contentHash: string;
  page?: number;
}

export class NoActiveEmbeddingModel extends ConflictException {
  constructor() {
    super('No active embedding model');
  }
}

interface EvidenceOptions {
  signal: AbortSignal;
  minimum: (model: EmbeddingIdentity) => number;
}

function eligibleDocuments(collectionId: string, modelId: string) {
  return Prisma.sql`
    SELECT d.id, d.collection_id, d.filename, d.format::text AS format
    FROM documents d JOIN document_processing_jobs p ON p.document_id = d.id AND p.status = 'SUCCEEDED'
    WHERE d.collection_id = ${collectionId}::uuid
      AND NOT EXISTS (
        SELECT 1 FROM document_chunks c
        WHERE c.document_id = d.id AND NOT EXISTS (
          SELECT 1 FROM document_chunk_embeddings e
          WHERE e.collection_id = d.collection_id AND e.document_id = c.document_id AND e.position = c.position
            AND e.model_id = ${modelId}::uuid AND e.content_hash = c.content_hash
        )
      )
  `;
}

@Injectable()
export class SemanticSearchService {
  private readonly logger = new Logger(SemanticSearchService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly provider: EmbeddingProviderService,
  ) {}

  async search(collectionId: string, text: string, topK: number) {
    const result = await this.retrieve(collectionId, text, topK);
    return {
      ...result,
      hits: result.hits.map(
        ({
          documentId,
          collectionId,
          chunkIndex,
          filename,
          format,
          start,
          content,
          score,
        }) => ({
          documentId,
          collectionId,
          chunkIndex,
          filename,
          format,
          start,
          content,
          score,
        }),
      ),
    };
  }

  async retrieve(
    collectionId: string,
    text: string,
    topK: number,
    options?: EvidenceOptions,
  ) {
    const db = this.prisma.db;
    options?.signal.throwIfAborted();
    const collection = await db.knowledgeCollection.findUnique({
      where: { id: collectionId },
      select: {
        embeddingSettings: {
          select: { activeModel: true, similarityThreshold: true },
        },
      },
    });
    if (!collection) throw new NotFoundException('Collection not found');
    const settingsBefore = collection.embeddingSettings;
    const model = settingsBefore?.activeModel;
    if (!model) throw new NoActiveEmbeddingModel();
    const minimum = options?.minimum(model) ?? -1;
    const eligible = eligibleDocuments(collectionId, model.id);
    if (options) {
      options.signal.throwIfAborted();
      const [row] = await db.$queryRaw<{ available: boolean }[]>`
        SELECT EXISTS (
          SELECT 1 FROM (${eligible}) d JOIN document_chunks c ON c.document_id = d.id
        ) AS available
      `;
      options.signal.throwIfAborted();
      if (!row.available) {
        return {
          modelId: model.id,
          threshold: Math.max(minimum, settingsBefore.similarityThreshold),
          usage: null,
          hits: [],
        };
      }
    }

    const start = performance.now();
    const { vectors, usage } = await this.provider.embed(
      model,
      [text],
      'query',
      options?.signal,
    );
    options?.signal.throwIfAborted();
    const { hits, threshold } = await db.$transaction(async (tx) => {
      await lockEmbeddingCollection(tx, collectionId);
      options?.signal.throwIfAborted();
      const settings = await tx.collectionEmbeddingSettings.findUnique({
        where: { collectionId },
      });
      if (!settings || settings.activeModelId !== model.id) {
        throw new ConflictException('Active model changed. Retry the search.');
      }
      const threshold = Math.max(minimum, settings.similarityThreshold);
      const hits = await tx.$queryRaw<EvidenceHit[]>`
        WITH scored AS (
          SELECT d.id AS "documentId", d.collection_id AS "collectionId", c.position AS "chunkIndex",
                 d.filename, d.format, c.start, c.content, c.content_hash AS "contentHash",
                 1 - (e.embedding <=> ${vectors[0]}::vector) AS score
          FROM (${eligible}) d JOIN document_chunks c ON c.document_id = d.id
          JOIN document_chunk_embeddings e ON e.collection_id = d.collection_id AND e.document_id = c.document_id
            AND e.position = c.position AND e.model_id = ${model.id}::uuid AND e.content_hash = c.content_hash
        )
        SELECT * FROM scored WHERE score >= ${threshold}
        ORDER BY score DESC, "documentId", "chunkIndex" LIMIT ${topK}
      `;
      return { hits, threshold };
    });
    options?.signal.throwIfAborted();
    this.logger.log({
      modelId: model.id,
      usage,
      latencyMs: Math.round(performance.now() - start),
    });
    return { modelId: model.id, threshold, usage, hits };
  }

  async evidenceIsCurrent(
    collectionId: string,
    modelId: string,
    hits: EvidenceHit[],
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const expected = Prisma.join(
      hits.map(
        (hit) => Prisma.sql`
      (${hit.documentId}::uuid, ${hit.chunkIndex}::int, ${hit.contentHash}::text,
       ${hit.filename}::text, ${hit.format}::text, ${hit.start}::int)
    `,
      ),
    );
    const valid = await this.prisma.db.$transaction(async (tx) => {
      await lockEmbeddingCollection(tx, collectionId);
      signal.throwIfAborted();
      const settings = await tx.collectionEmbeddingSettings.findUnique({
        where: { collectionId },
      });
      if (
        !settings ||
        settings.activeModelId !== modelId ||
        hits.some(
          (hit) =>
            hit.collectionId !== collectionId ||
            hit.score < settings.similarityThreshold,
        )
      )
        return false;
      const [row] = await tx.$queryRaw<{ count: number }[]>`
        SELECT count(*)::int AS count
        FROM (VALUES ${expected}) AS wanted(document_id, position, content_hash, filename, format, start)
        JOIN (${eligibleDocuments(collectionId, modelId)}) d ON d.id = wanted.document_id
          AND d.filename = wanted.filename AND d.format = wanted.format
        JOIN document_chunks c ON c.document_id = d.id AND c.position = wanted.position
          AND c.content_hash = wanted.content_hash AND c.start = wanted.start
      `;
      return row.count === hits.length;
    });
    signal.throwIfAborted();
    return valid;
  }
}
