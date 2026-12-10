import { Module } from '@nestjs/common';
import { DocumentsModule } from '../documents/documents.module';
import { LlmModule } from '../llm/llm.module';
import { RetrievalModule } from '../retrieval/retrieval.module';
import { AgentController } from './agent.controller';
import { AGENT_LIMITS, AgentService, agentLimits } from './agent.service';
import { ToolDispatcher } from './tool-dispatcher';
import { ToolPermissions } from './tool-permissions';
import { ToolRegistry } from './tool-registry';

@Module({
  imports: [DocumentsModule, LlmModule, RetrievalModule],
  controllers: [AgentController],
  providers: [
    AgentService,
    ToolRegistry,
    ToolDispatcher,
    ToolPermissions,
    { provide: AGENT_LIMITS, useValue: agentLimits },
  ],
})
export class AgentModule {}
