import { SecurityModule } from '../security/security.module';
import { Module } from '@nestjs/common';
import { McpClientModule } from '../mcp-client/mcp-client.module';
import { ResearchService } from '../research/research.service';
import { SearchProviderRegistry } from '../research/search-provider';
import { ExternalTools } from './external-tools';
import { ToolsModule } from './tools.module';
import { LlmModule } from '../llm/llm.module';
import { McpDiscoveryController } from './mcp-discovery.controller';
import { AgentController } from './agent.controller';
import { AGENT_LIMITS, AgentService, agentLimits } from './agent.service';

@Module({
  imports: [SecurityModule, ToolsModule, LlmModule, McpClientModule],
  controllers: [AgentController, McpDiscoveryController],
  exports: [ExternalTools],
  providers: [
    AgentService,
    ExternalTools,
    ResearchService,
    SearchProviderRegistry,
    { provide: AGENT_LIMITS, useValue: agentLimits },
  ],
})
export class AgentModule {}
