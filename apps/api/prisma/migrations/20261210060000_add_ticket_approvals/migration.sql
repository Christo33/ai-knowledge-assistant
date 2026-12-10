-- AlterTable
ALTER TABLE "support_tickets" ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 0,
ALTER COLUMN "title" SET DATA TYPE VARCHAR(200),
ALTER COLUMN "description" SET DATA TYPE VARCHAR(4000);

-- CreateTable
CREATE TABLE "ticket_approvals" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "executionId" UUID NOT NULL,
    "threadId" UUID NOT NULL,
    "idempotencyKey" UUID NOT NULL,
    "collectionId" UUID NOT NULL,
    "sessionId" UUID NOT NULL,
    "principalId" UUID NOT NULL,
    "conversationId" UUID NOT NULL,
    "tool" VARCHAR(24) NOT NULL,
    "schemaVersion" INTEGER NOT NULL,
    "arguments" JSONB NOT NULL,
    "argumentsHash" CHAR(64) NOT NULL,
    "targetId" UUID,
    "targetVersion" INTEGER,
    "status" VARCHAR(16) NOT NULL DEFAULT 'pending',
    "waiting" BOOLEAN NOT NULL DEFAULT false,
    "graphDone" BOOLEAN NOT NULL DEFAULT false,
    "graphAttempts" INTEGER NOT NULL DEFAULT 0,
    "checkpoints" INTEGER NOT NULL DEFAULT 0,
    "checkpointBytes" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "receipt" JSONB,

    CONSTRAINT "ticket_approvals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ticket_approval_audit" (
    "id" BIGSERIAL NOT NULL,
    "approvalId" UUID NOT NULL,
    "executionId" UUID NOT NULL,
    "principalId" UUID NOT NULL,
    "sessionId" UUID NOT NULL,
    "collectionId" UUID NOT NULL,
    "tool" VARCHAR(24) NOT NULL,
    "event" VARCHAR(32) NOT NULL,
    "outcome" VARCHAR(40) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ticket_approval_audit_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ticket_approvals_executionId_key" ON "ticket_approvals"("executionId");

-- CreateIndex
CREATE UNIQUE INDEX "ticket_approvals_threadId_key" ON "ticket_approvals"("threadId");

-- CreateIndex
CREATE INDEX "ticket_approvals_sessionId_principalId_createdAt_id_idx" ON "ticket_approvals"("sessionId", "principalId", "createdAt", "id");

-- CreateIndex
CREATE INDEX "ticket_approvals_status_expiresAt_idx" ON "ticket_approvals"("status", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "ticket_approvals_conversationId_idempotencyKey_key" ON "ticket_approvals"("conversationId", "idempotencyKey");

-- CreateIndex
CREATE INDEX "ticket_approval_audit_createdAt_idx" ON "ticket_approval_audit"("createdAt");

-- CreateIndex
CREATE INDEX "ticket_approval_audit_approvalId_id_idx" ON "ticket_approval_audit"("approvalId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "conversations_id_sessionId_collectionId_key" ON "conversations"("id", "sessionId", "collectionId");

-- AddForeignKey
ALTER TABLE "ticket_approvals" ADD CONSTRAINT "ticket_approvals_conversationId_sessionId_collectionId_fkey" FOREIGN KEY ("conversationId", "sessionId", "collectionId") REFERENCES "conversations"("id", "sessionId", "collectionId") ON DELETE CASCADE ON UPDATE CASCADE;


ALTER TABLE "ticket_approvals" ADD CONSTRAINT ticket_approval_status CHECK ("status" IN ('pending', 'approved', 'rejected', 'expired', 'revoked', 'executing', 'executed', 'failed'));
ALTER TABLE "ticket_approvals" ADD CONSTRAINT ticket_approval_tool CHECK ("tool" IN ('create_ticket','update_ticket'));
ALTER TABLE "ticket_approvals" ADD CONSTRAINT ticket_approval_payload CHECK (octet_length("arguments"::text) <= 8192);

-- Escaped semicolons keep the function body intact with the Prisma JS migration runner.
CREATE FUNCTION p13_preserve_ticket_approval_binding() RETURNS trigger
LANGUAGE plpgsql AS E'
BEGIN
    IF ROW(OLD.id, OLD."executionId", OLD."threadId", OLD."idempotencyKey", OLD."collectionId",
           OLD."sessionId", OLD."principalId", OLD."conversationId", OLD.tool, OLD."schemaVersion",
           OLD.arguments, OLD."argumentsHash", OLD."targetId", OLD."targetVersion", OLD."createdAt")
       IS DISTINCT FROM
       ROW(NEW.id, NEW."executionId", NEW."threadId", NEW."idempotencyKey", NEW."collectionId",
           NEW."sessionId", NEW."principalId", NEW."conversationId", NEW.tool, NEW."schemaVersion",
           NEW.arguments, NEW."argumentsHash", NEW."targetId", NEW."targetVersion", NEW."createdAt") THEN
        RAISE EXCEPTION ''Ticket approval binding is immutable'' USING ERRCODE = ''23514''\x3b
    END IF\x3b
    RETURN NEW\x3b
END\x3b
';

CREATE TRIGGER ticket_approval_binding_immutable
BEFORE UPDATE ON "ticket_approvals"
FOR EACH ROW EXECUTE FUNCTION p13_preserve_ticket_approval_binding();
