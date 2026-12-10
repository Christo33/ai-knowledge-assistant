import { Module } from '@nestjs/common';
import { ToolsModule } from '../agent/tools.module';
import { McpGateway } from './mcp-gateway';

@Module({
  imports: [ToolsModule],
  providers: [McpGateway],
  exports: [McpGateway],
})
export class McpModule {}
