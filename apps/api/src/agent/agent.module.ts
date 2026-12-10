import { Module } from '@nestjs/common';
import { ToolsModule } from './tools.module';
import { LlmModule } from '../llm/llm.module';
import { AgentController } from './agent.controller';
import { AGENT_LIMITS, AgentService, agentLimits } from './agent.service';

@Module({
  imports: [ToolsModule, LlmModule],
  controllers: [AgentController],
  providers: [AgentService, { provide: AGENT_LIMITS, useValue: agentLimits }],
})
export class AgentModule {}
