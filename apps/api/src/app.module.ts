import { Module } from '@nestjs/common';
import { CollectionsApiKeyGuard } from './collections/collections-api-key.guard';
import { CollectionsController } from './collections/collections.controller';
import { DocumentJobs } from './documents/document-jobs';
import { DocumentWorker } from './documents/document-worker';
import { DocumentsController } from './documents/documents.controller';
import { DocumentsService } from './documents/documents.service';
import { EmbeddingModule } from './embeddings/embedding.module';
import { HealthController } from './health.controller';
import { LlmModule } from './llm/llm.module';
import { PrismaModule } from './prisma.module';
import { RagModule } from './rag/rag.module';

@Module({
  imports: [PrismaModule, LlmModule, EmbeddingModule, RagModule],
  controllers: [HealthController, CollectionsController, DocumentsController],
  providers: [
    CollectionsApiKeyGuard,
    DocumentsService,
    DocumentJobs,
    DocumentWorker,
  ],
})
export class AppModule {}
