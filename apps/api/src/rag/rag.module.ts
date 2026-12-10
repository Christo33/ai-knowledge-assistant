import { Module } from '@nestjs/common';
import { LlmModule } from '../llm/llm.module';
import { RetrievalModule } from '../retrieval/retrieval.module';
import { RAG_CONFIG, readRagConfig } from './rag.config';
import { RagController } from './rag.controller';
import { RagService } from './rag.service';

@Module({
  imports: [RetrievalModule, LlmModule],
  controllers: [RagController],
  exports: [RagService],
  providers: [
    RagService,
    { provide: RAG_CONFIG, useFactory: () => readRagConfig(process.env) },
  ],
})
export class RagModule {}
