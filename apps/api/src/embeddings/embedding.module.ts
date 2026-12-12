import { SecurityService } from '../security/security.service';
import { SecurityModule } from '../security/security.module';
import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma.module';
import { readEmbeddingConfig } from './embedding-config';
import {
  CollectionEmbeddingsController,
  EmbeddingModelsController,
} from './embedding.controller';
import { EmbeddingIndexService } from './embedding-index.service';
import { EmbeddingJobs } from './embedding-jobs';
import { EmbeddingProviderService } from './embedding-provider.service';
import { EmbeddingRegistry } from './embedding-registry';
import { SemanticSearchService } from './semantic-search.service';

@Module({
  imports: [SecurityModule, PrismaModule],
  controllers: [EmbeddingModelsController, CollectionEmbeddingsController],
  exports: [
    SemanticSearchService,
    EmbeddingJobs,
    EmbeddingProviderService,
    EmbeddingRegistry,
  ],
  providers: [
    EmbeddingIndexService,
    EmbeddingJobs,
    EmbeddingProviderService,
    SemanticSearchService,
    {
      provide: EmbeddingRegistry,
      inject: [SecurityService],
      useFactory: (security: SecurityService) =>
        new EmbeddingRegistry(
          readEmbeddingConfig(process.env),
          security.fetch('embedding'),
        ),
    },
  ],
})
export class EmbeddingModule {}
