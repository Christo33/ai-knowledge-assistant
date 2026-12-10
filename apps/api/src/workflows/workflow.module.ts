import { Module } from '@nestjs/common';
import { AgentModule } from '../agent/agent.module';
import { ToolsModule } from '../agent/tools.module';
import { LlmModule } from '../llm/llm.module';
import { RagModule } from '../rag/rag.module';
import { WorkflowController } from './workflow.controller';
import { WorkflowService } from './workflow.service';

@Module({
  imports: [AgentModule, ToolsModule, RagModule, LlmModule],
  controllers: [WorkflowController],
  providers: [WorkflowService],
  exports: [WorkflowService],
})
export class WorkflowModule {}
