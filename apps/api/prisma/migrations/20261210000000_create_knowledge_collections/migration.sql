CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE "knowledge_collections" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "name" VARCHAR(100) NOT NULL,
    "description" VARCHAR(1000),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "knowledge_collections_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "knowledge_collections_name_key" ON "knowledge_collections"("name");
