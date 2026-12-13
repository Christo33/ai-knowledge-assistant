-- AlterTable
ALTER TABLE "security_reservations" ADD COLUMN     "cachedTokens" INTEGER,
ADD COLUMN     "estimatedCost" DECIMAL(24,12),
ADD COLUMN     "model" VARCHAR(128),
ADD COLUMN     "priceId" UUID,
ADD COLUMN     "reasoningTokens" INTEGER,
ADD COLUMN     "reservedCost" DECIMAL(24,12),
ADD COLUMN     "usageSource" VARCHAR(24);

-- CreateTable
CREATE TABLE "provider_prices" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "provider" VARCHAR(16) NOT NULL,
    "model" VARCHAR(128) NOT NULL,
    "currency" CHAR(3) NOT NULL DEFAULT 'USD',
    "inputPerMillion" DECIMAL(24,12) NOT NULL,
    "outputPerMillion" DECIMAL(24,12) NOT NULL,
    "requestFee" DECIMAL(24,12) NOT NULL,
    "effectiveAt" TIMESTAMP(3) NOT NULL,
    "verifiedAt" TIMESTAMP(3) NOT NULL,
    "verifiedBy" VARCHAR(64) NOT NULL,
    "sourceUrl" VARCHAR(512) NOT NULL,
    "inputLimit" INTEGER NOT NULL,
    "outputLimit" INTEGER NOT NULL,

    CONSTRAINT "provider_prices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "monetary_policies" (
    "scope" VARCHAR(36) NOT NULL,
    "period" VARCHAR(8) NOT NULL,
    "limit" DECIMAL(24,12) NOT NULL,

    CONSTRAINT "monetary_policies_pkey" PRIMARY KEY ("scope","period")
);

-- CreateTable
CREATE TABLE "monetary_warnings" (
    "scope" VARCHAR(36) NOT NULL,
    "period" VARCHAR(8) NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "threshold" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "monetary_warnings_pkey" PRIMARY KEY ("scope","period","startsAt","threshold")
);

-- CreateIndex
CREATE UNIQUE INDEX "provider_prices_provider_model_effectiveAt_key" ON "provider_prices"("provider", "model", "effectiveAt");

-- CreateIndex
CREATE INDEX "monetary_warnings_createdAt_idx" ON "monetary_warnings"("createdAt");

-- CreateIndex
CREATE INDEX "security_reservations_userId_createdAt_id_idx" ON "security_reservations"("userId", "createdAt", "id");

-- CreateIndex
CREATE INDEX "security_reservations_collectionId_createdAt_id_idx" ON "security_reservations"("collectionId", "createdAt", "id");

-- CreateIndex
CREATE INDEX "security_reservations_createdAt_id_idx" ON "security_reservations"("createdAt", "id");


ALTER TABLE provider_prices ADD CONSTRAINT provider_prices_bounds CHECK (
  currency='USD' AND "inputPerMillion">=0 AND "outputPerMillion">=0 AND "requestFee">=0
  AND "inputLimit" BETWEEN 1 AND 10000000 AND "outputLimit" BETWEEN 1 AND 1000000
  AND "verifiedBy"<>'' AND "sourceUrl" LIKE 'https://%'
);
ALTER TABLE monetary_policies ADD CONSTRAINT monetary_policy_bounds CHECK (
  period IN ('day','month') AND "limit">0 AND (scope='global' OR scope ~ '^[0-9a-f-]{36}$')
);
ALTER TABLE security_reservations ADD CONSTRAINT reservation_price_fk
  FOREIGN KEY ("priceId") REFERENCES provider_prices(id) ON DELETE RESTRICT;
CREATE FUNCTION reject_provider_price_change() RETURNS trigger LANGUAGE plpgsql AS E'BEGIN
  RAISE EXCEPTION ''Provider price versions are immutable'' USING ERRCODE = ''23514''\x3b
END\x3b';
CREATE TRIGGER provider_prices_immutable BEFORE UPDATE OR DELETE ON provider_prices
FOR EACH ROW EXECUTE FUNCTION reject_provider_price_change();
