import { Module } from '@nestjs/common';
import { McpClientManager } from './mcp-client.manager';

@Module({ providers: [McpClientManager], exports: [McpClientManager] })
export class McpClientModule {}
