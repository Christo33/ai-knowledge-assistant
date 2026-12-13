import { invalidate } from '../realtime/events';
import { Injectable } from '@nestjs/common';
import { EmbeddingModel, Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma.service';
import { EmbeddingRegistry } from './embedding-registry';
import { appliesTo, lockEmbeddingCollection } from './embedding-sql';
import { EmbeddingError, LEASE_SECONDS, MAX_ATTEMPTS } from './embedding-types';

interface WorkItem {
  documentId: string;
  position: number;
  contentHash: string;
  content: string;
  attempts: number;
}

interface Batch {
  collectionId: string;
  model: EmbeddingModel;
  leaseToken: string;
  items: WorkItem[];
}

@Injectable()
export class EmbeddingJobs {
  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: EmbeddingRegistry,
  ) {}

  async claim(): Promise<Batch | undefined> {
    const { models, batchSize } = this.registry.config;
    if (!models.length) return;
    const db = this.prisma.db;
    await db.$executeRaw`
      UPDATE embedding_jobs
         SET status = CASE WHEN attempts < ${MAX_ATTEMPTS} THEN 'QUEUED'::document_job_status ELSE 'FAILED'::document_job_status END,
             lease_until = NULL, lease_token = NULL, error_code = 'INTERRUPTED', available_at = timezone('UTC', now())
       WHERE status = 'RUNNING' AND lease_until <= timezone('UTC', now())
    `;
    const batch = await db.$transaction(async (tx) => {
      const [lock] = await tx.$queryRaw<
        { acquired: boolean }[]
      >`SELECT pg_try_advisory_xact_lock(170420, 2) AS acquired`;
      if (!lock.acquired) return;
      const configured = Prisma.join(
        models.map(
          (model) => Prisma.sql`
        (${model.provider}::text, ${model.name}::text, ${model.version}::text, ${model.dimensions}::int, ${model.taskMode}::text)
      `,
        ),
      );
      const [scope] = await tx.$queryRaw<
        { collectionId: string; modelId: string }[]
      >`
        SELECT j.collection_id AS "collectionId", j.model_id AS "modelId"
          FROM embedding_jobs j JOIN collection_embedding_settings s ON s.collection_id = j.collection_id
          JOIN embedding_models m ON m.id = j.model_id
          JOIN document_processing_jobs p ON p.document_id = j.document_id AND p.status = 'SUCCEEDED'
         WHERE j.status = 'QUEUED' AND j.attempts < ${MAX_ATTEMPTS} AND j.available_at <= timezone('UTC', now())
           AND ${appliesTo(Prisma.sql`j.model_id`)}
           AND (m.provider, m.name, m.version, m.dimensions, m.task_mode) IN (${configured})
           AND NOT EXISTS (SELECT 1 FROM embedding_jobs WHERE status = 'RUNNING')
         ORDER BY j.available_at, j.document_id, j.position, j.model_id LIMIT 1
      `;
      if (!scope) return;
      await lockEmbeddingCollection(tx, scope.collectionId);
      const leaseToken = randomUUID();
      const items = await tx.$queryRaw<WorkItem[]>`
        WITH candidates AS (
          SELECT j.document_id, j.position, c.content, c.content_hash
            FROM embedding_jobs j
            JOIN collection_embedding_settings s ON s.collection_id = j.collection_id
            JOIN document_chunks c ON c.document_id = j.document_id AND c.position = j.position
            JOIN document_processing_jobs p ON p.document_id = j.document_id AND p.status = 'SUCCEEDED'
           WHERE j.collection_id = ${scope.collectionId}::uuid AND j.model_id = ${scope.modelId}::uuid
             AND j.status = 'QUEUED' AND j.attempts < ${MAX_ATTEMPTS} AND j.available_at <= timezone('UTC', now())
             AND ${appliesTo(Prisma.sql`j.model_id`)}
           ORDER BY j.available_at, j.document_id, j.position FOR UPDATE OF j SKIP LOCKED LIMIT ${batchSize}
        )
        UPDATE embedding_jobs j
           SET status = 'RUNNING', lease_token = ${leaseToken}::uuid,
               lease_until = timezone('UTC', now()) + make_interval(secs => ${LEASE_SECONDS}::integer),
               attempts = CASE WHEN j.content_hash = c.content_hash THEN j.attempts + 1 ELSE 1 END,
               content_hash = c.content_hash, error_code = NULL
          FROM candidates c
         WHERE j.collection_id = ${scope.collectionId}::uuid AND j.model_id = ${scope.modelId}::uuid
           AND j.document_id = c.document_id AND j.position = c.position
        RETURNING j.document_id AS "documentId", j.position, j.content_hash AS "contentHash", c.content, j.attempts
      `;
      if (!items.length) return;
      const model = await tx.embeddingModel.findUniqueOrThrow({
        where: { id: scope.modelId },
      });
      return { collectionId: scope.collectionId, model, leaseToken, items };
    });
    if (batch)
      invalidate({
        resource: 'embedding',
        resourceId: batch.collectionId,
        collectionId: batch.collectionId,
      });
    return batch;
  }

  async finish(
    batch: Batch,
    outcome: { vectors: string[] } | { error: EmbeddingError },
  ) {
    const { collectionId, model, items, leaseToken } = batch;
    const changed = await this.prisma.db.$transaction(async (tx) => {
      let changed = false;
      await lockEmbeddingCollection(tx, collectionId);
      const [settings] = await tx.$queryRaw<{ usable: boolean }[]>`
        SELECT (${appliesTo(Prisma.sql`${model.id}::uuid`)}) IS TRUE AS usable
        FROM collection_embedding_settings s WHERE s.collection_id = ${collectionId}::uuid
      `;
      for (const [index, item] of items.entries()) {
        const { documentId, position } = item;
        const where = {
          collectionId,
          documentId,
          position,
          modelId: model.id,
          status: 'RUNNING' as const,
          leaseToken,
          leaseUntil: { gt: new Date() },
        };
        if (!settings?.usable) {
          const deleted = await tx.embeddingJob.deleteMany({ where });
          changed ||= deleted.count > 0;
          continue;
        }
        const job = await tx.embeddingJob.findFirst({
          where,
          select: {
            contentHash: true,
            chunk: { select: { contentHash: true } },
          },
        });
        if (!job) continue;
        const stale =
          job.chunk.contentHash !== item.contentHash ||
          job.contentHash !== item.contentHash;
        const error = 'error' in outcome ? outcome.error : undefined;
        const retry =
          error?.retryable &&
          item.attempts < MAX_ATTEMPTS &&
          error.retryAfterMs <= 3_600_000;
        const availableAt = new Date(
          Date.now() + (retry ? Math.max(1000, error.retryAfterMs) : 0),
        );
        const updated = await tx.embeddingJob.updateMany({
          where,
          data: {
            status: stale || retry ? 'QUEUED' : error ? 'FAILED' : 'SUCCEEDED',
            attempts: stale ? 0 : undefined,
            contentHash: job.chunk.contentHash,
            leaseToken: null,
            leaseUntil: null,
            availableAt,
            errorCode: stale ? null : (error?.code ?? null),
          },
        });
        changed ||= updated.count > 0;
        if (updated.count && !stale && 'vectors' in outcome) {
          await tx.$executeRaw`
            INSERT INTO document_chunk_embeddings (collection_id, document_id, position, model_id, dimensions, content_hash, embedding)
            VALUES (${collectionId}::uuid, ${documentId}::uuid, ${position}, ${model.id}::uuid,
                    ${model.dimensions}, ${item.contentHash}, ${outcome.vectors[index]}::vector)
            ON CONFLICT (document_id, position, model_id) DO UPDATE
              SET embedding = EXCLUDED.embedding, content_hash = EXCLUDED.content_hash, created_at = timezone('UTC', now())
          `;
        }
      }
      return changed;
    });
    if (changed)
      invalidate({
        resource: 'embedding',
        resourceId: collectionId,
        collectionId,
      });
  }
}
