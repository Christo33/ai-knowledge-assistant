-- AlterTable
ALTER TABLE "memory_sessions" ADD COLUMN     "userId" UUID;

-- CreateTable
CREATE TABLE "auth_users" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "email" VARCHAR(254) NOT NULL,
    "passwordHash" VARCHAR(255) NOT NULL,
    "platformAdmin" BOOLEAN NOT NULL DEFAULT false,
    "disabledAt" TIMESTAMP(3),
    "passwordChangedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "auth_users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "auth_sessions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "userId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "inactiveAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "auth_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "auth_refresh_credentials" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "sessionId" UUID NOT NULL,
    "digest" CHAR(64) NOT NULL,
    "parentId" UUID,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "auth_refresh_credentials_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "auth_collection_memberships" (
    "collectionId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "role" VARCHAR(16) NOT NULL,

    CONSTRAINT "auth_collection_memberships_pkey" PRIMARY KEY ("collectionId","userId")
);

-- CreateTable
CREATE TABLE "auth_events" (
    "id" BIGSERIAL NOT NULL,
    "actorId" UUID,
    "targetId" UUID,
    "sessionId" UUID,
    "collectionId" UUID,
    "event" VARCHAR(40) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "auth_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "auth_mcp_credentials" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "collectionId" UUID NOT NULL,
    "digest" CHAR(64) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "auth_mcp_credentials_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "auth_users_email_key" ON "auth_users"("email");

-- CreateIndex
CREATE INDEX "auth_sessions_userId_revokedAt_expiresAt_idx" ON "auth_sessions"("userId", "revokedAt", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "auth_refresh_credentials_digest_key" ON "auth_refresh_credentials"("digest");

-- CreateIndex
CREATE UNIQUE INDEX "auth_refresh_credentials_parentId_key" ON "auth_refresh_credentials"("parentId");

-- CreateIndex
CREATE INDEX "auth_refresh_credentials_sessionId_idx" ON "auth_refresh_credentials"("sessionId");

-- CreateIndex
CREATE INDEX "auth_collection_memberships_userId_collectionId_idx" ON "auth_collection_memberships"("userId", "collectionId");

-- CreateIndex
CREATE INDEX "auth_events_createdAt_idx" ON "auth_events"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "auth_mcp_credentials_digest_key" ON "auth_mcp_credentials"("digest");

-- CreateIndex
CREATE INDEX "auth_mcp_credentials_collectionId_expiresAt_idx" ON "auth_mcp_credentials"("collectionId", "expiresAt");

-- AddForeignKey
ALTER TABLE "memory_sessions" ADD CONSTRAINT "memory_sessions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "auth_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "auth_sessions" ADD CONSTRAINT "auth_sessions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "auth_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "auth_refresh_credentials" ADD CONSTRAINT "auth_refresh_credentials_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "auth_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "auth_refresh_credentials" ADD CONSTRAINT "auth_refresh_credentials_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "auth_refresh_credentials"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "auth_collection_memberships" ADD CONSTRAINT "auth_collection_memberships_userId_fkey" FOREIGN KEY ("userId") REFERENCES "auth_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "auth_collection_memberships" ADD CONSTRAINT "auth_collection_memberships_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "knowledge_collections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "auth_mcp_credentials" ADD CONSTRAINT "auth_mcp_credentials_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "knowledge_collections"("id") ON DELETE CASCADE ON UPDATE CASCADE;


ALTER TABLE "auth_collection_memberships" ADD CONSTRAINT "auth_membership_role" CHECK ("role" IN ('viewer','editor','approver','admin'));
ALTER TABLE "auth_users" ADD CONSTRAINT "auth_email_normalized" CHECK ("email" = lower(trim("email")));
WITH revoked AS (
  UPDATE "ticket_approvals" SET "status"='revoked' WHERE "status" IN ('pending','approved','executing')
  RETURNING *
)
INSERT INTO "ticket_approval_audit" ("approvalId","executionId","principalId","sessionId","collectionId","tool","event","outcome")
SELECT "id","executionId","principalId","sessionId","collectionId","tool",'revoked','legacy_identity_quarantined' FROM revoked;

ALTER TABLE "ticket_approvals" ADD COLUMN "proposerUserId" UUID, ADD COLUMN "proposerAuthSessionId" UUID, ADD COLUMN "decidedByUserId" UUID;
ALTER TABLE "ticket_approvals" ADD CONSTRAINT "ticket_approvals_proposer_fkey" FOREIGN KEY ("proposerUserId") REFERENCES "auth_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ticket_approvals" ADD CONSTRAINT "ticket_approvals_decider_fkey" FOREIGN KEY ("decidedByUserId") REFERENCES "auth_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ticket_approvals" ADD CONSTRAINT "ticket_approvals_proposer_session_fkey" FOREIGN KEY ("proposerAuthSessionId") REFERENCES "auth_sessions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ticket_approvals" ADD CONSTRAINT "ticket_approvals_authenticated_binding" CHECK (
  ("proposerUserId" IS NULL AND "proposerAuthSessionId" IS NULL AND "decidedByUserId" IS NULL)
  OR ("proposerUserId" IS NOT NULL AND "proposerAuthSessionId" IS NOT NULL AND "proposerUserId" = "principalId"
      AND "decidedByUserId" IS DISTINCT FROM "proposerUserId" AND "status" NOT IN ('executing','executed'))
);
CREATE INDEX "ticket_approvals_proposer_user_idx" ON "ticket_approvals" ("proposerUserId", "collectionId");
