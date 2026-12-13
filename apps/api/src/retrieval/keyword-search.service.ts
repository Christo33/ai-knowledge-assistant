import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { lockEmbeddingCollection } from '../embeddings/embedding-sql';
import type { EvidenceHit } from '../embeddings/semantic-search.service';
import { PrismaService } from '../prisma.service';
import type { ChunkEvidence } from './retrieval.types';

export function keywordCandidatesQuery(
  collectionId: string,
  query: string,
  limit: number,
) {
  return Prisma.sql`
    WITH parsed AS (SELECT websearch_to_tsquery('pg_catalog.simple'::regconfig, ${query}) AS tsq)
    SELECT d.id AS "documentId", d.collection_id AS "collectionId", c.position AS "chunkIndex",
           d.filename, d.format::text AS format, c.start, c.content, c.content_hash AS "contentHash",
           ts_rank_cd(to_tsvector('pg_catalog.simple'::regconfig, c.content), tsq, 32)::float8 AS score
      FROM parsed CROSS JOIN document_chunks c
      JOIN documents d ON d.id = c.document_id
      JOIN document_processing_jobs p ON p.document_id = d.id AND p.status = 'SUCCEEDED'
     WHERE d.collection_id = ${collectionId}::uuid AND numnode(tsq) > 0 AND querytree(tsq) <> 'T'
       AND to_tsvector('pg_catalog.simple'::regconfig, c.content) @@ tsq
     ORDER BY score DESC, d.id, c.position LIMIT ${limit}
  `;
}

@Injectable()
export class KeywordSearchService {
  constructor(private readonly prisma: PrismaService) {}

  async search(
    collectionId: string,
    query: string,
    limit: number,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const db = this.prisma.db;
    const collection = await db.knowledgeCollection.findUnique({
      where: { id: collectionId },
      select: { id: true },
    });
    if (!collection) throw new NotFoundException('Collection not found');
    signal.throwIfAborted();
    const hits = await db.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET LOCAL statement_timeout = '5s'`;
        signal.throwIfAborted();
        return tx.$queryRaw<EvidenceHit[]>(
          keywordCandidatesQuery(collectionId, query, limit),
        );
      },
      { timeout: 6500, maxWait: 2000 },
    );
    signal.throwIfAborted();
    return hits;
  }

  async evidenceIsCurrent(
    collectionId: string,
    hits: ChunkEvidence[],
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    if (hits.some((hit) => hit.collectionId !== collectionId)) return false;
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
      const [row] = await tx.$queryRaw<{ count: number }[]>`
        SELECT count(*)::int AS count FROM (VALUES ${expected}) AS wanted(document_id, position, content_hash, filename, format, start)
        JOIN documents d ON d.id = wanted.document_id AND d.collection_id = ${collectionId}::uuid
          AND d.filename = wanted.filename AND d.format::text = wanted.format
        JOIN document_processing_jobs p ON p.document_id = d.id AND p.status = 'SUCCEEDED'
        JOIN document_chunks c ON c.document_id = d.id AND c.position = wanted.position
          AND c.content_hash = wanted.content_hash AND c.start = wanted.start
      `;
      return row.count === hits.length;
    });
    signal.throwIfAborted();
    return valid;
  }
}
