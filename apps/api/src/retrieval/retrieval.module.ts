import { Module } from '@nestjs/common';
import { EmbeddingModule } from '../embeddings/embedding.module';
import { PrismaModule } from '../prisma.module';
import { KeywordSearchService } from './keyword-search.service';
import { RETRIEVAL_CONFIG, readRetrievalConfig } from './retrieval.config';
import { RetrievalController } from './retrieval.controller';
import { RetrievalService } from './retrieval.service';

@Module({
  imports: [EmbeddingModule, PrismaModule],
  controllers: [RetrievalController],
  providers: [
    KeywordSearchService,
    RetrievalService,
    {
      provide: RETRIEVAL_CONFIG,
      useFactory: () => readRetrievalConfig(process.env),
    },
  ],
  exports: [RetrievalService],
})
export class RetrievalModule {}
