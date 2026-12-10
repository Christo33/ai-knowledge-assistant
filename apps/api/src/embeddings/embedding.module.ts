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
  imports: [PrismaModule],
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
      useFactory: () =>
        new EmbeddingRegistry(readEmbeddingConfig(process.env), fetch),
    },
  ],
})
export class EmbeddingModule {}
