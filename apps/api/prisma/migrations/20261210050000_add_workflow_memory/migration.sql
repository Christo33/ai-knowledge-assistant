-- CreateTable
CREATE TABLE "memory_sessions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "collectionId" UUID NOT NULL,
    "tokenHash" CHAR(64) NOT NULL,
    "keyHash" CHAR(64) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "memory_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "conversations" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "sessionId" UUID NOT NULL,
    "collectionId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "deleting" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "conversations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "memory_executions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "conversationId" UUID NOT NULL,
    "threadId" UUID NOT NULL,
    "idempotencyKey" UUID NOT NULL,
    "graphVersion" INTEGER NOT NULL DEFAULT 1,
    "status" VARCHAR(16) NOT NULL DEFAULT 'created',
    "inputHash" CHAR(64) NOT NULL,
    "input" JSONB NOT NULL,
    "fence" UUID,
    "deadline" TIMESTAMP(3) NOT NULL,
    "leaseUntil" TIMESTAMP(3),
    "recoveries" INTEGER NOT NULL DEFAULT 0,
    "nodes" INTEGER NOT NULL DEFAULT 0,
    "toolCalls" INTEGER NOT NULL DEFAULT 0,
    "checkpoints" INTEGER NOT NULL DEFAULT 0,
    "checkpointBytes" INTEGER NOT NULL DEFAULT 0,
    "checkpointExpiresAt" TIMESTAMP(3) NOT NULL,
    "checkpointDeleted" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "memory_executions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "conversation_messages" (
    "seq" BIGSERIAL NOT NULL,
    "conversationId" UUID NOT NULL,
    "executionId" UUID NOT NULL,
    "role" VARCHAR(8) NOT NULL,
    "content" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "conversation_messages_pkey" PRIMARY KEY ("seq")
);

-- CreateIndex
CREATE UNIQUE INDEX "memory_sessions_tokenHash_key" ON "memory_sessions"("tokenHash");

-- CreateIndex
CREATE INDEX "memory_sessions_expiresAt_idx" ON "memory_sessions"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "memory_sessions_id_collectionId_key" ON "memory_sessions"("id", "collectionId");

-- CreateIndex
CREATE INDEX "conversations_sessionId_createdAt_id_idx" ON "conversations"("sessionId", "createdAt", "id");

-- CreateIndex
CREATE INDEX "conversations_expiresAt_idx" ON "conversations"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "memory_executions_threadId_key" ON "memory_executions"("threadId");

-- CreateIndex
CREATE INDEX "memory_executions_conversationId_status_idx" ON "memory_executions"("conversationId", "status");

-- CreateIndex
CREATE INDEX "memory_executions_checkpointDeleted_checkpointExpiresAt_idx" ON "memory_executions"("checkpointDeleted", "checkpointExpiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "memory_executions_conversationId_idempotencyKey_key" ON "memory_executions"("conversationId", "idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "memory_executions_id_conversationId_key" ON "memory_executions"("id", "conversationId");

-- CreateIndex
CREATE INDEX "conversation_messages_conversationId_seq_idx" ON "conversation_messages"("conversationId", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "conversation_messages_executionId_role_key" ON "conversation_messages"("executionId", "role");

-- AddForeignKey
ALTER TABLE "memory_sessions" ADD CONSTRAINT "memory_sessions_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "knowledge_collections"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_sessionId_collectionId_fkey" FOREIGN KEY ("sessionId", "collectionId") REFERENCES "memory_sessions"("id", "collectionId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memory_executions" ADD CONSTRAINT "memory_executions_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversation_messages" ADD CONSTRAINT "conversation_messages_executionId_conversationId_fkey" FOREIGN KEY ("executionId", "conversationId") REFERENCES "memory_executions"("id", "conversationId") ON DELETE CASCADE ON UPDATE CASCADE;


ALTER TABLE "memory_executions" ADD CONSTRAINT memory_execution_status CHECK ("status" IN ('created', 'running', 'interrupted', 'completed', 'partial', 'blocked', 'failed', 'cancelled'));
CREATE UNIQUE INDEX memory_one_active_execution ON "memory_executions" ("conversationId") WHERE "status" IN ('created', 'running', 'interrupted');
ALTER TABLE "conversation_messages" ADD CONSTRAINT memory_message_role CHECK ("role" IN ('user', 'result'));
ALTER TABLE "conversation_messages" ADD CONSTRAINT memory_message_bytes CHECK (octet_length("content"::text) <= 8192);
