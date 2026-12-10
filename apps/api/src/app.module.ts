import { Module } from '@nestjs/common';
import { CollectionsApiKeyGuard } from './collections/collections-api-key.guard';
import { CollectionsController } from './collections/collections.controller';
import { DocumentJobs } from './documents/document-jobs';
import { DocumentWorker } from './documents/document-worker';
import { DocumentsController } from './documents/documents.controller';
import { DocumentsService } from './documents/documents.service';
import { HealthController } from './health.controller';
import { LlmModule } from './llm/llm.module';
import { PrismaService } from './prisma.service';

@Module({
  imports: [LlmModule],
  controllers: [HealthController, CollectionsController, DocumentsController],
  providers: [
    PrismaService,
    CollectionsApiKeyGuard,
    DocumentsService,
    DocumentJobs,
    DocumentWorker,
  ],
})
export class AppModule {}
