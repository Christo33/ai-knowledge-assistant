import { httpObservation } from '../observability/telemetry';
import {
  Injectable,
  Module,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  createServer,
  IncomingMessage,
  Server,
  ServerResponse,
} from 'node:http';
import {
  COLLECTIONS_API_KEY_HEADER,
  isValidCollectionApiKey,
  legacyVerificationEnabled,
} from '../collections/collections-api-key.guard';
import { AccessService } from '../auth/access.service';
import { MCP_REQUEST_BYTES, readMcpScope } from './mcp.config';
import { McpGateway } from './mcp-gateway';
import { McpModule } from './mcp.module';

@Injectable()
export class McpHttpServer implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly stopping = new AbortController();
  private inFlight = 0;
  private minuteStart = performance.now();
  private minuteRequests = 0;
  private server?: Server;

  constructor(
    private readonly gateway: McpGateway,
    private readonly access: AccessService,
  ) {}

  async onApplicationBootstrap() {
    if (process.env.MCP_HTTP_ENABLED !== 'true') return;
    const scope = readMcpScope(process.env);
    const port = Number(process.env.MCP_HTTP_PORT ?? 4202);
    if (!Number.isInteger(port) || port < 1 || port > 65_535)
      throw new Error('Invalid MCP_HTTP_PORT');
    const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
    if (port === 80) {
      hosts.add('127.0.0.1');
      hosts.add('localhost');
    }
    const server = createServer(
      {
        maxHeaderSize: 8192,
        headersTimeout: 5000,
        requestTimeout: 15000,
        connectionsCheckingInterval: 1000,
      },
      (req, res) =>
        httpObservation(req, res, () => {
          void this.handle(req, res, scope, hosts).catch(() => {
            if (!res.headersSent) this.reply(res, 500);
            else res.destroy();
          });
        }),
    );
    server.maxConnections = 16;
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
  }

  async onModuleDestroy() {
    this.stopping.abort();
    const server = this.server;
    if (!server?.listening) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  private async handle(
    req: IncomingMessage,
    res: ServerResponse,
    scope: ReturnType<typeof readMcpScope>,
    hosts: Set<string>,
  ) {
    if (req.url !== '/mcp') return this.reply(res, 404);
    const hostHeaders = req.headersDistinct.host;
    if (
      hostHeaders?.length !== 1 ||
      !hosts.has(hostHeaders[0]) ||
      req.headers.origin !== undefined
    ) {
      return this.reply(res, 403);
    }
    const credential = req.headers[COLLECTIONS_API_KEY_HEADER];
    const authenticate = async () => {
      if (legacyVerificationEnabled() && isValidCollectionApiKey(credential))
        return;
      await this.access.mcp(credential, scope.collectionId);
    };
    try {
      await authenticate();
    } catch {
      return this.reply(res, 401);
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return this.reply(res, 405);
    }
    if (this.stopping.signal.aborted || this.inFlight >= 2)
      return this.reply(res, 429);
    if (Number(req.headers['content-length']) > MCP_REQUEST_BYTES)
      return this.reply(res, 413);
    const now = performance.now();
    if (now - this.minuteStart >= 60_000) {
      this.minuteStart = now;
      this.minuteRequests = 0;
    }
    if (this.minuteRequests >= 120) return this.reply(res, 429);
    this.minuteRequests++;

    this.inFlight++;
    const disconnect = new AbortController();
    const close = () => {
      if (!res.writableEnded) disconnect.abort();
    };
    res.once('close', close);
    const signal = AbortSignal.any([disconnect.signal, this.stopping.signal]);
    let sdk: ReturnType<McpGateway['server']> | undefined;
    try {
      const principal = await this.gateway.principal(
        scope.collectionId,
        signal,
      );
      if (res.destroyed) return;
      sdk = this.gateway.server(
        { ...principal, recheck: authenticate },
        signal,
        scope.toolTimeoutMs,
      );
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
        maxRequestBodySize: MCP_REQUEST_BYTES,
      });
      await sdk.connect(transport);
      await transport.handleRequest(req, res);
    } finally {
      this.inFlight--;
      res.off('close', close);
      await sdk?.close();
    }
  }

  private reply(res: ServerResponse, status: number) {
    res.writeHead(status, { Connection: 'close' }).end();
  }
}

@Module({ imports: [McpModule], providers: [McpHttpServer] })
export class McpHttpModule {}
