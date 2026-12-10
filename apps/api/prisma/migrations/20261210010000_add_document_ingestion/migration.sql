BEGIN;

CREATE TYPE "document_format" AS ENUM ('PDF', 'TXT', 'MARKDOWN');
CREATE TYPE "document_job_status" AS ENUM ('QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED');

CREATE TABLE "documents" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "collection_id" UUID NOT NULL,
    "filename" VARCHAR(255) NOT NULL,
    "format" "document_format" NOT NULL,
    "sha256" CHAR(64) NOT NULL,
    "size_bytes" INTEGER NOT NULL CHECK ("size_bytes" BETWEEN 1 AND 5242880),
    "payload" BYTEA NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "documents_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "documents_collection_id_fkey" FOREIGN KEY ("collection_id")
        REFERENCES "knowledge_collections"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "documents_collection_id_sha256_key" ON "documents"("collection_id", "sha256");
CREATE INDEX "documents_collection_id_created_at_id_idx" ON "documents"("collection_id", "created_at", "id");

CREATE TABLE "document_chunks" (
    "document_id" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    "start" INTEGER NOT NULL,
    "content" TEXT NOT NULL,
    CONSTRAINT "document_chunks_pkey" PRIMARY KEY ("document_id", "position"),
    CONSTRAINT "document_chunks_document_id_fkey" FOREIGN KEY ("document_id")
        REFERENCES "documents"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "document_processing_jobs" (
    "document_id" UUID NOT NULL,
    "status" "document_job_status" NOT NULL DEFAULT 'QUEUED',
    "attempts" INTEGER NOT NULL DEFAULT 0 CHECK ("attempts" BETWEEN 0 AND 2),
    "available_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lease_until" TIMESTAMP(3),
    "lease_token" UUID,
    "error_code" VARCHAR(32),
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "document_processing_jobs_pkey" PRIMARY KEY ("document_id"),
    CONSTRAINT "document_processing_jobs_lease_check" CHECK (
        ("status" = 'RUNNING' AND "lease_until" IS NOT NULL AND "lease_token" IS NOT NULL)
        OR ("status" <> 'RUNNING' AND "lease_until" IS NULL AND "lease_token" IS NULL)
    ),
    CONSTRAINT "document_processing_jobs_document_id_fkey" FOREIGN KEY ("document_id")
        REFERENCES "documents"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "document_processing_jobs_status_available_at_document_id_idx"
    ON "document_processing_jobs"("status", "available_at", "document_id");

COMMIT;
