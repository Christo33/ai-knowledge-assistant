import { Prisma } from '@prisma/client';

export async function lockEmbeddingCollection(
  tx: Prisma.TransactionClient,
  collectionId: string,
) {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${collectionId}::uuid::text, 8925))::text`;
}

export function appliesTo(model: Prisma.Sql) {
  return Prisma.sql`(${model} = s.active_model_id OR ${model} = s.target_model_id OR
       (${model} = s.previous_model_id AND s.rollback_until > timezone('UTC', now())))`;
}

export async function enqueueMissing(
  tx: Prisma.TransactionClient,
  collectionId: string,
  options: { modelId: string } | { documentId: string },
) {
  const target =
    'modelId' in options
      ? Prisma.sql`CROSS JOIN (SELECT ${options.modelId}::uuid AS id) AS model`
      : Prisma.sql`JOIN collection_embedding_settings s ON s.collection_id = d.collection_id
      CROSS JOIN LATERAL (SELECT DISTINCT id FROM unnest(ARRAY[s.active_model_id, s.target_model_id,
        CASE WHEN s.rollback_until > timezone('UTC', now()) THEN s.previous_model_id END]) AS ids(id)
        WHERE id IS NOT NULL) AS model`;
  const scope =
    'documentId' in options
      ? Prisma.sql`AND d.id = ${options.documentId}::uuid`
      : Prisma.empty;
  return tx.$executeRaw`
    INSERT INTO embedding_jobs (collection_id, document_id, position, model_id, content_hash)
    SELECT d.collection_id, c.document_id, c.position, model.id, c.content_hash
      FROM documents d JOIN document_processing_jobs p ON p.document_id = d.id AND p.status = 'SUCCEEDED'
      JOIN document_chunks c ON c.document_id = d.id
      ${target}
      LEFT JOIN document_chunk_embeddings e ON e.collection_id = d.collection_id AND e.document_id = c.document_id
        AND e.position = c.position AND e.model_id = model.id AND e.content_hash = c.content_hash
     WHERE d.collection_id = ${collectionId}::uuid ${scope} AND e.document_id IS NULL
    ON CONFLICT (document_id, position, model_id) DO UPDATE SET
      content_hash = EXCLUDED.content_hash,
      status = CASE WHEN embedding_jobs.status = 'RUNNING' THEN 'RUNNING'::document_job_status
                    ELSE 'QUEUED'::document_job_status END,
      attempts = 0, available_at = timezone('UTC', now()), error_code = NULL
    WHERE embedding_jobs.content_hash IS DISTINCT FROM EXCLUDED.content_hash OR embedding_jobs.status IN ('FAILED', 'SUCCEEDED')
  `;
}

export async function missingChunks(
  tx: Prisma.TransactionClient,
  collectionId: string,
  modelId: string,
) {
  const [row] = await tx.$queryRaw<{ count: bigint }[]>`
    SELECT count(*) AS count FROM documents d
    JOIN document_processing_jobs p ON p.document_id = d.id AND p.status = 'SUCCEEDED'
    JOIN document_chunks c ON c.document_id = d.id
    WHERE d.collection_id = ${collectionId}::uuid
      AND NOT EXISTS (
        SELECT 1 FROM document_chunk_embeddings e
         WHERE e.collection_id = d.collection_id AND e.document_id = c.document_id AND e.position = c.position
           AND e.model_id = ${modelId}::uuid AND e.content_hash = c.content_hash
      )
  `;
  return Number(row.count);
}
