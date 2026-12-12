import { SecurityModule } from '../security/security.module';
import { Module } from '@nestjs/common';
import { McpClientManager } from './mcp-client.manager';

@Module({
  imports: [SecurityModule],
  providers: [McpClientManager],
  exports: [McpClientManager],
})
export class McpClientModule {}
