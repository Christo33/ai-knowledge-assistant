-- CreateTable
CREATE TABLE "security_policies" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "scope" VARCHAR(36) NOT NULL,
    "kind" VARCHAR(16) NOT NULL,
    "destination" VARCHAR(512) NOT NULL,
    "classification" VARCHAR(16) NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "ownerId" UUID,

    CONSTRAINT "security_policies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "security_counters" (
    "key" VARCHAR(128) NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "security_counters_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "security_reservations" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "requestId" UUID NOT NULL,
    "userId" UUID,
    "collectionId" UUID,
    "provider" VARCHAR(16) NOT NULL,
    "status" VARCHAR(16) NOT NULL,
    "inputTokens" INTEGER,
    "outputTokens" INTEGER,
    "totalTokens" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "security_reservations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "security_audit" (
    "id" BIGSERIAL NOT NULL,
    "requestId" UUID,
    "userId" UUID,
    "collectionId" UUID,
    "code" VARCHAR(40) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "security_audit_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "security_policies_scope_kind_destination_key" ON "security_policies"("scope", "kind", "destination");

-- CreateIndex
CREATE INDEX "security_counters_expiresAt_idx" ON "security_counters"("expiresAt");

-- CreateIndex
CREATE INDEX "security_reservations_status_updatedAt_idx" ON "security_reservations"("status", "updatedAt");

-- CreateIndex
CREATE INDEX "security_reservations_requestId_idx" ON "security_reservations"("requestId");

-- CreateIndex
CREATE INDEX "security_audit_createdAt_idx" ON "security_audit"("createdAt");

ALTER TABLE "security_counters" ADD CONSTRAINT "security_counter_nonnegative" CHECK ("count" >= 0);
ALTER TABLE "security_reservations" ADD CONSTRAINT "security_reservation_status" CHECK ("status" IN ('reserved','attempted','completed','released','uncertain'));
ALTER TABLE "security_policies" ADD CONSTRAINT "security_policy_kind" CHECK ("kind" IN ('inference','embedding','research','mcp'));
ALTER TABLE "security_policies" ADD CONSTRAINT "security_policy_classification" CHECK ("classification" IN ('public','collection'));
