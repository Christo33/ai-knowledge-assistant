-- CreateTable
CREATE TABLE "stream_executions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "requestKey" UUID NOT NULL,
    "collectionId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "sessionId" UUID NOT NULL,
    "mode" VARCHAR(12) NOT NULL,
    "status" VARCHAR(20) NOT NULL,
    "leaseUntil" TIMESTAMP(3) NOT NULL,
    "result" JSONB,
    "errorCode" VARCHAR(32),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "stream_executions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "stream_executions_status_leaseUntil_idx" ON "stream_executions"("status", "leaseUntil");

-- CreateIndex
CREATE INDEX "stream_executions_updatedAt_idx" ON "stream_executions"("updatedAt");

-- CreateIndex
CREATE INDEX "stream_executions_userId_createdAt_idx" ON "stream_executions"("userId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "stream_executions_sessionId_requestKey_key" ON "stream_executions"("sessionId", "requestKey");


ALTER TABLE stream_executions ADD CONSTRAINT stream_executions_mode_check CHECK (mode IN ('keyword','generation'));
ALTER TABLE stream_executions ADD CONSTRAINT stream_executions_status_check
  CHECK (status IN ('running','cancel_requested','completed','cancelled','interrupted','failed'));
ALTER TABLE stream_executions ADD CONSTRAINT stream_executions_completion_check
  CHECK ((status='completed') = (result IS NOT NULL));
