import { Module } from '@nestjs/common';
import { EmbeddingModule } from '../embeddings/embedding.module';
import { LlmModule } from '../llm/llm.module';
import { RAG_CONFIG, readRagConfig } from './rag.config';
import { RagController } from './rag.controller';
import { RagService } from './rag.service';

@Module({
  imports: [EmbeddingModule, LlmModule],
  controllers: [RagController],
  providers: [
    RagService,
    { provide: RAG_CONFIG, useFactory: () => readRagConfig(process.env) },
  ],
})
export class RagModule {}
