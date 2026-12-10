import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { EmbeddingProviderService } from './embedding-provider.service';
import { lockEmbeddingCollection } from './embedding-sql';

interface SearchHit {
  documentId: string;
  collectionId: string;
  chunkIndex: number;
  filename: string;
  format: string;
  start: number;
  content: string;
  score: number;
}

@Injectable()
export class SemanticSearchService {
  private readonly logger = new Logger(SemanticSearchService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly provider: EmbeddingProviderService,
  ) {}

  async search(collectionId: string, text: string, topK: number) {
    const db = this.prisma.db;
    const collection = await db.knowledgeCollection.findUnique({
      where: { id: collectionId },
      select: { embeddingSettings: { select: { activeModel: true } } },
    });
    if (!collection) throw new NotFoundException('Collection not found');
    const model = collection.embeddingSettings?.activeModel;
    if (!model) throw new ConflictException('No active embedding model');
    const start = performance.now();
    const { vectors, usage } = await this.provider.embed(
      model,
      [text],
      'query',
    );
    const { hits, threshold } = await db.$transaction(async (tx) => {
      await lockEmbeddingCollection(tx, collectionId);
      const settings = await tx.collectionEmbeddingSettings.findUnique({
        where: { collectionId },
      });
      if (!settings || settings.activeModelId !== model.id)
        throw new ConflictException('Active model changed. Retry the search.');
      const hits = await tx.$queryRaw<SearchHit[]>`
        WITH eligible AS (
          SELECT d.id, d.collection_id, d.filename, d.format::text AS format
          FROM documents d JOIN document_processing_jobs p ON p.document_id = d.id AND p.status = 'SUCCEEDED'
          WHERE d.collection_id = ${collectionId}::uuid
            AND NOT EXISTS (
              SELECT 1 FROM document_chunks c
              WHERE c.document_id = d.id AND NOT EXISTS (
                SELECT 1 FROM document_chunk_embeddings e
                WHERE e.collection_id = d.collection_id AND e.document_id = c.document_id AND e.position = c.position
                  AND e.model_id = ${model.id}::uuid AND e.content_hash = c.content_hash
              )
            )
        ), scored AS (
          SELECT d.id AS "documentId", d.collection_id AS "collectionId", c.position AS "chunkIndex",
                 d.filename, d.format, c.start, c.content, 1 - (e.embedding <=> ${vectors[0]}::vector) AS score
          FROM eligible d JOIN document_chunks c ON c.document_id = d.id
          JOIN document_chunk_embeddings e ON e.collection_id = d.collection_id AND e.document_id = c.document_id
            AND e.position = c.position AND e.model_id = ${model.id}::uuid AND e.content_hash = c.content_hash
        )
        SELECT * FROM scored WHERE score >= ${settings.similarityThreshold}
        ORDER BY score DESC, "documentId", "chunkIndex" LIMIT ${topK}
      `;
      return { hits, threshold: settings.similarityThreshold };
    });
    this.logger.log({
      modelId: model.id,
      usage,
      latencyMs: Math.round(performance.now() - start),
    });
    return { modelId: model.id, threshold, usage, hits };
  }
}
