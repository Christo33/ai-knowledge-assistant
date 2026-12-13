import {
  initializeTelemetry,
  shutdownTelemetry,
} from '../observability/telemetry';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { MCP_REQUEST_BYTES, readMcpScope } from './mcp.config';
import { McpGateway } from './mcp-gateway';
import { AuthModule } from '../auth/auth.module';
import { AccessService } from '../auth/access.service';
import { legacyVerificationEnabled } from '../collections/collections-api-key.guard';
import { Module } from '@nestjs/common';
import { McpModule } from './mcp.module';

@Module({ imports: [McpModule, AuthModule] })
class StdioModule {}

async function bootstrap() {
  initializeTelemetry();
  if (process.env.MCP_STDIO_ENABLED !== 'true')
    throw new Error('stdio is disabled');
  const scope = readMcpScope(process.env);
  const app = await NestFactory.createApplicationContext(StdioModule, {
    logger: false,
    abortOnError: false,
  });
  const stop = new AbortController();
  const gateway = app.get(McpGateway);
  let server: ReturnType<McpGateway['server']> | undefined;
  const shutdown = async () => {
    if (stop.signal.aborted) return;
    stop.abort();
    try {
      await server?.close();
    } finally {
      await app.close();
      await shutdownTelemetry();
      process.stdin.pause();
    }
  };
  const close = () => {
    void shutdown().catch(() => {
      process.stderr.write('MCP stdio shutdown failed.\n');
      process.exitCode = 1;
    });
  };
  try {
    const authenticate = async () => {
      if (!legacyVerificationEnabled())
        await app
          .get(AccessService)
          .mcp(process.env.MCP_SERVICE_TOKEN, scope.collectionId);
    };
    await authenticate();
    const principal = await gateway.principal(scope.collectionId, stop.signal);
    server = gateway.server(
      { ...principal, recheck: authenticate },
      stop.signal,
      scope.toolTimeoutMs,
    );
    server.onclose = close;
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
    process.stdin.once('end', close);
    await server.connect(
      new StdioServerTransport(process.stdin, process.stdout, {
        maxBufferSize: MCP_REQUEST_BYTES,
      }),
    );
  } catch {
    await shutdown();
    throw new Error('MCP stdio initialization failed');
  }
}

bootstrap().catch(() => {
  process.stderr.write(
    'MCP stdio startup failed. Check enablement, the configured collection, and PostgreSQL.\n',
  );
  process.exitCode = 1;
});
