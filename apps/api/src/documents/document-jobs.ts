import { invalidate } from '../realtime/events';
import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  enqueueMissing,
  lockEmbeddingCollection,
} from '../embeddings/embedding-sql';
import { PrismaService } from '../prisma.service';
import { DocumentChunkInput } from './chunking';
import { ExtractionError } from './extraction';
import { LEASE_SECONDS, MAX_ATTEMPTS } from './ingestion-limits';

interface DocumentClaim {
  documentId: string;
  collectionId: string;
  attempts: number;
  leaseToken: string;
}

@Injectable()
export class DocumentJobs {
  constructor(private readonly prisma: PrismaService) {}

  async claim() {
    const leaseToken = randomUUID();
    const claimed = await this.prisma.db.$transaction(async (tx) => {
      const [lock] = await tx.$queryRaw<{ acquired: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(170420, 1) AS acquired
      `;
      if (!lock.acquired) return undefined;

      await tx.$executeRaw`
        UPDATE document_processing_jobs
           SET status = CASE WHEN attempts < ${MAX_ATTEMPTS} THEN 'QUEUED'::document_job_status
                             ELSE 'FAILED'::document_job_status END,
               lease_until = NULL, lease_token = NULL, error_code = 'INTERRUPTED',
               available_at = timezone('UTC', now()), updated_at = timezone('UTC', now())
         WHERE status = 'RUNNING' AND lease_until <= timezone('UTC', now())
      `;

      const [claim] = await tx.$queryRaw<DocumentClaim[]>`
        WITH next_job AS (
          SELECT document_id FROM document_processing_jobs
           WHERE status = 'QUEUED' AND attempts < ${MAX_ATTEMPTS}
             AND available_at <= timezone('UTC', now())
             AND NOT EXISTS (SELECT 1 FROM document_processing_jobs WHERE status = 'RUNNING')
           ORDER BY available_at, document_id
           FOR UPDATE SKIP LOCKED LIMIT 1
        )
        UPDATE document_processing_jobs AS job
           SET status = 'RUNNING', attempts = job.attempts + 1, lease_token = ${leaseToken}::uuid,
               lease_until = timezone('UTC', now()) + make_interval(secs => ${LEASE_SECONDS}::integer),
               error_code = NULL, updated_at = timezone('UTC', now())
          FROM next_job WHERE job.document_id = next_job.document_id
        RETURNING (SELECT collection_id FROM documents WHERE id=job.document_id) AS "collectionId", job.document_id AS "documentId", job.attempts, job.lease_token AS "leaseToken"
      `;
      return claim;
    });
    if (claimed)
      invalidate({
        resource: 'document',
        resourceId: claimed.documentId,
        collectionId: claimed.collectionId,
      });
    return claimed;
  }

  load(claim: DocumentClaim) {
    return this.prisma.db.document.findUniqueOrThrow({
      where: { id: claim.documentId },
      select: { format: true, payload: true },
    });
  }

  async succeed(claim: DocumentClaim, chunks: DocumentChunkInput[]) {
    const changed = await this.prisma.db.$transaction(async (tx) => {
      const updated = await tx.documentProcessingJob.updateMany({
        where: {
          documentId: claim.documentId,
          status: 'RUNNING',
          leaseToken: claim.leaseToken,
        },
        data: { status: 'SUCCEEDED', leaseUntil: null, leaseToken: null },
      });
      if (updated.count === 0) return;
      const { collectionId } = await tx.document.findUniqueOrThrow({
        where: { id: claim.documentId },
        select: { collectionId: true },
      });
      await lockEmbeddingCollection(tx, collectionId);
      await tx.documentChunk.createMany({
        data: chunks.map((chunk) => ({
          ...chunk,
          documentId: claim.documentId,
        })),
      });
      const enqueued = await enqueueMissing(tx, collectionId, {
        documentId: claim.documentId,
      });
      return { collectionId, enqueued };
    });
    if (changed) {
      invalidate({
        resource: 'document',
        resourceId: claim.documentId,
        collectionId: changed.collectionId,
      });
      if (changed.enqueued)
        invalidate({
          resource: 'embedding',
          resourceId: changed.collectionId,
          collectionId: changed.collectionId,
        });
    }
  }

  async fail(claim: DocumentClaim, error: ExtractionError) {
    const retry = error.retryable && claim.attempts < MAX_ATTEMPTS;
    const availableAt = new Date(Date.now() + (retry ? 2000 : 0));
    const updated = await this.prisma.db.documentProcessingJob.updateMany({
      where: {
        documentId: claim.documentId,
        status: 'RUNNING',
        leaseToken: claim.leaseToken,
      },
      data: {
        status: retry ? 'QUEUED' : 'FAILED',
        leaseUntil: null,
        leaseToken: null,
        errorCode: error.code,
        availableAt,
      },
    });
    if (updated.count)
      invalidate({
        resource: 'document',
        resourceId: claim.documentId,
        collectionId: claim.collectionId,
      });
  }
}
