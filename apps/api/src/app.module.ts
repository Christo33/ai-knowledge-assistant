import { StreamModule } from './streaming/stream.module';
import { RealtimeGateway } from './realtime/realtime.gateway';
import { ObservabilityModule } from './observability/observability.module';
import { EvaluationModule } from './evaluation/evaluation.module';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { SecurityModule } from './security/security.module';
import { SecurityInterceptor } from './security/security.interceptor';
import { Module } from '@nestjs/common';
import { AgentModule } from './agent/agent.module';
import { ApprovalModule } from './approvals/approval.module';
import { AuthModule } from './auth/auth.module';
import { CollectionsApiKeyGuard } from './collections/collections-api-key.guard';
import { CollectionsController } from './collections/collections.controller';
import { DocumentJobs } from './documents/document-jobs';
import { DocumentWorker } from './documents/document-worker';
import { DocumentsController } from './documents/documents.controller';
import { DocumentsModule } from './documents/documents.module';
import { EmbeddingWorker } from './embeddings/embedding-worker';
import { EmbeddingModule } from './embeddings/embedding.module';
import { HealthController } from './health.controller';
import { LlmModule } from './llm/llm.module';
import { McpHttpModule } from './mcp/mcp-http.module';
import { MemoryModule } from './memory/memory.module';
import { PrismaModule } from './prisma.module';
import { RagModule } from './rag/rag.module';
import { WorkflowModule } from './workflows/workflow.module';

@Module({
  imports: [
    SecurityModule,
    StreamModule,
    ObservabilityModule,
    EvaluationModule,
    PrismaModule,
    LlmModule,
    EmbeddingModule,
    RagModule,
    DocumentsModule,
    AgentModule,
    McpHttpModule,
    WorkflowModule,
    MemoryModule,
    ApprovalModule,
    AuthModule,
  ],
  controllers: [HealthController, CollectionsController, DocumentsController],
  providers: [
    { provide: APP_INTERCEPTOR, useClass: SecurityInterceptor },
    CollectionsApiKeyGuard,
    ...(process.env.REALTIME_ENABLED === 'true' ? [RealtimeGateway] : []),
    DocumentJobs,
    DocumentWorker,
    EmbeddingWorker,
  ],
})
export class AppModule {}
