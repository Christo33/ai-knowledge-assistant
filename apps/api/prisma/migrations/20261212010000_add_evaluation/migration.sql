-- AlterTable
ALTER TABLE "knowledge_collections" ADD COLUMN     "evaluationOnly" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "evaluation_datasets" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "collectionId" UUID NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "createdBy" UUID NOT NULL,

    CONSTRAINT "evaluation_datasets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "evaluation_versions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "datasetId" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "schemaVersion" INTEGER NOT NULL,
    "digest" CHAR(64) NOT NULL,
    "manifest" JSONB NOT NULL,
    "cases" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "evaluation_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "evaluation_runs" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "versionId" UUID NOT NULL,
    "actorId" UUID NOT NULL,
    "commit" CHAR(40) NOT NULL,
    "mode" VARCHAR(20) NOT NULL,
    "split" VARCHAR(12) NOT NULL,
    "config" JSONB NOT NULL,
    "status" VARCHAR(16) NOT NULL,
    "cursor" INTEGER NOT NULL DEFAULT 0,
    "total" INTEGER NOT NULL,
    "recoveries" INTEGER NOT NULL DEFAULT 0,
    "fence" UUID,
    "leaseUntil" TIMESTAMP(3),
    "retryAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "evaluation_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "evaluation_outcomes" (
    "runId" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    "caseId" VARCHAR(64) NOT NULL,
    "status" VARCHAR(10) NOT NULL,
    "latencyMs" INTEGER,
    "detail" JSONB NOT NULL,

    CONSTRAINT "evaluation_outcomes_pkey" PRIMARY KEY ("runId","position")
);

-- CreateIndex
CREATE UNIQUE INDEX "evaluation_datasets_collectionId_name_key" ON "evaluation_datasets"("collectionId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "evaluation_versions_datasetId_version_key" ON "evaluation_versions"("datasetId", "version");

-- CreateIndex
CREATE INDEX "evaluation_runs_actorId_createdAt_idx" ON "evaluation_runs"("actorId", "createdAt");

-- CreateIndex
CREATE INDEX "evaluation_runs_status_updatedAt_idx" ON "evaluation_runs"("status", "updatedAt");

-- AddForeignKey
ALTER TABLE "evaluation_datasets" ADD CONSTRAINT "evaluation_datasets_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "knowledge_collections"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "evaluation_versions" ADD CONSTRAINT "evaluation_versions_datasetId_fkey" FOREIGN KEY ("datasetId") REFERENCES "evaluation_datasets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "evaluation_runs" ADD CONSTRAINT "evaluation_runs_versionId_fkey" FOREIGN KEY ("versionId") REFERENCES "evaluation_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "evaluation_outcomes" ADD CONSTRAINT "evaluation_outcomes_runId_fkey" FOREIGN KEY ("runId") REFERENCES "evaluation_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "evaluation_runs" ADD CONSTRAINT evaluation_run_status CHECK ("status" IN ('queued','running','completed','partial','failed','cancelled','blocked'));
ALTER TABLE "evaluation_outcomes" ADD CONSTRAINT evaluation_outcome_status CHECK ("status" IN ('passed','failed','blocked','skipped'));
CREATE UNIQUE INDEX evaluation_one_active ON evaluation_runs ((true)) WHERE status IN ('queued','running');
CREATE FUNCTION prevent_evaluation_version_edit() RETURNS trigger LANGUAGE plpgsql AS E'BEGIN
  RAISE EXCEPTION ''Evaluation dataset versions are immutable'' USING ERRCODE = ''23514''\x3b
END\x3b';
CREATE TRIGGER evaluation_version_immutable BEFORE UPDATE OR DELETE ON evaluation_versions
FOR EACH ROW EXECUTE FUNCTION prevent_evaluation_version_edit();
