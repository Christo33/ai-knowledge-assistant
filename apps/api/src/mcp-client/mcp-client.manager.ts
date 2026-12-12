import { SecurityService } from '../security/security.service';
import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  CallToolResultSchema,
  ListToolsResultSchema,
  ToolListChangedNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { ApprovedServer, readServers, remoteName } from './mcp-client.config';
import { McpNetworkError, pinnedFetch } from './pinned-http';
import { remoteValidator } from './remote-schema';

export class RemoteToolError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

interface Discovery {
  input: ReturnType<typeof remoteValidator>;
  output?: ReturnType<typeof remoteValidator>;
}
interface Connection {
  client: Client;
  discovery: Map<string, Discovery>;
  transport?: StreamableHTTPClientTransport;
  busy: boolean;
  closed: boolean;
  discoveredAt: number;
  idle?: NodeJS.Timeout;
  closing?: Promise<void>;
}

@Injectable()
export class McpClientManager implements OnModuleDestroy {
  constructor(private readonly security: SecurityService) {}

  readonly servers = readServers(process.env);
  private readonly connections = new Map<string, Connection>();
  private readonly stop = new AbortController();

  async onModuleDestroy() {
    this.stop.abort();
    await Promise.all(
      [...this.connections].map(([id, entry]) => this.drop(id, entry)),
    );
  }

  async discover(server: ApprovedServer, signal: AbortSignal) {
    return this.withConnection(server, signal, async (entry) =>
      server.tools
        .filter((tool) => entry.discovery.has(tool.name))
        .map((tool) => ({
          name: remoteName(server.id, tool.name),
          description: tool.description,
        })),
    );
  }

  async call(
    server: ApprovedServer,
    name: string,
    args: Record<string, unknown>,
    parent: AbortSignal,
  ) {
    const approved = server.tools.find((tool) => tool.name === name);
    if (!approved) throw new RemoteToolError('unknown_tool');
    const signal = AbortSignal.any([parent, AbortSignal.timeout(10_000)]);
    try {
      return await this.withConnection(
        server,
        signal,
        async ({ client, discovery }) => {
          const tool = discovery.get(name);
          if (!tool) throw new RemoteToolError('remote_tool_unavailable');
          if (!tool.input(args).valid)
            throw new RemoteToolError('invalid_arguments');
          const result = await client.request(
            {
              method: 'tools/call',
              params: { name, arguments: args },
            },
            CallToolResultSchema,
            { signal },
          );
          if (result.isError) throw new RemoteToolError('remote_tool_failed');
          if (Buffer.byteLength(JSON.stringify(result)) > 8192)
            throw new RemoteToolError('tool_result_too_large');
          if (tool.output && !tool.output(result.structuredContent).valid)
            throw new RemoteToolError('invalid_tool_output');
          if (
            !result.structuredContent &&
            result.content.some((item) => item.type !== 'text')
          )
            throw new RemoteToolError('invalid_tool_output');
          const sources = result.structuredContent?.sources;
          if (
            Array.isArray(sources) &&
            sources.some((source: unknown) => {
              const citation = (
                source as { citation?: { collectionId?: unknown } } | null
              )?.citation;
              return (
                citation?.collectionId !== undefined &&
                citation.collectionId !== server.collectionId
              );
            })
          )
            throw new RemoteToolError('permission_denied');
          return (
            result.structuredContent ??
            result.content
              .map((item) => (item.type === 'text' ? item.text : ''))
              .join('\n')
          );
        },
        approved.idempotent,
      );
    } catch (error) {
      if (signal.aborted) throw new RemoteToolError('tool_timeout');
      throw error;
    }
  }

  private async withConnection<T>(
    server: ApprovedServer,
    parent: AbortSignal,
    run: (entry: Connection) => Promise<T>,
    retryCall = false,
  ): Promise<T> {
    if (!this.servers.includes(server))
      throw new RemoteToolError('permission_denied');
    const signal = AbortSignal.any([parent, this.stop.signal]);
    const connectionSignal = AbortSignal.any([
      signal,
      AbortSignal.timeout(5_000),
    ]);
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      let entry = this.connections.get(server.id);
      if (entry?.busy || entry?.closing)
        throw new RemoteToolError('concurrency_limit');
      if (entry && performance.now() - entry.discoveredAt >= 60_000) {
        await this.drop(server.id, entry);
        signal.throwIfAborted();
        entry = this.connections.get(server.id);
        if (entry) throw new RemoteToolError('concurrency_limit');
      }
      if (!entry && this.connections.size >= 2) {
        const idle = [...this.connections].find(
          ([, value]) => !value.busy && !value.closing,
        );
        if (!idle) throw new RemoteToolError('concurrency_limit');
        await this.drop(...idle);
        if (this.connections.size >= 2 || this.connections.has(server.id))
          throw new RemoteToolError('concurrency_limit');
        signal.throwIfAborted();
      }
      const connecting = !entry;
      if (!entry) {
        entry = {
          client: new Client({ name: 'aka-mcp-client', version: '0.1.0' }),
          discovery: new Map(),
          busy: false,
          closed: false,
          discoveredAt: performance.now(),
        };
        this.connections.set(server.id, entry);
      }
      clearTimeout(entry.idle);
      entry.busy = true;
      try {
        if (connecting) await this.connect(server, entry, connectionSignal);
        return await run(entry);
      } catch (error) {
        const disconnected = entry.closed;
        if (!(error instanceof RemoteToolError) || connecting || signal.aborted)
          await this.drop(server.id, entry);
        if (signal.aborted) throw signal.reason;
        if (error instanceof RemoteToolError) throw error;
        const transient =
          disconnected ||
          error instanceof McpNetworkError ||
          (error instanceof StreamableHTTPError &&
            [404, 502, 503, 504].includes(error.code ?? 0));
        if (
          attempt ||
          connectionSignal.aborted ||
          !transient ||
          (!connecting && !retryCall)
        )
          throw new RemoteToolError('remote_provider_unavailable');
      } finally {
        entry.busy = false;
        if (this.connections.get(server.id) === entry && !entry.closing)
          entry.idle = setTimeout(
            () => void this.drop(server.id, entry),
            60_000,
          ).unref();
      }
    }
  }

  private async connect(
    server: ApprovedServer,
    entry: Connection,
    parent: AbortSignal,
  ) {
    const signal = parent;
    const transport =
      server.transport === 'stdio'
        ? new StdioClientTransport({
            command: server.command,
            args: server.args,
            env: server.variables,
            stderr: 'ignore',
            maxBufferSize: 65_536,
          })
        : new StreamableHTTPClientTransport(server.endpoint, {
            fetch: server.localDevelopment
              ? pinnedFetch(server.endpoint, true)
              : (input, init) => {
                  if (!this.security)
                    throw new RemoteToolError('remote_provider_unavailable');
                  const pinned = pinnedFetch(server.endpoint, false);
                  return this.security.fetch('mcp', (target, options) =>
                    pinned(target as string, options),
                  )(input, init);
                },
            requestInit: {
              redirect: 'error',
              headers: server.apiKey ? { 'X-API-Key': server.apiKey } : {},
            },
            reconnectionOptions: {
              maxRetries: 0,
              initialReconnectionDelay: 0,
              maxReconnectionDelay: 0,
              reconnectionDelayGrowFactor: 1,
            },
          });

    if (transport instanceof StreamableHTTPClientTransport)
      entry.transport = transport;
    entry.client.onclose = () => {
      entry.closed = true;
      clearTimeout(entry.idle);
      if (!entry.busy && !entry.closing) this.connections.delete(server.id);
    };
    entry.client.setNotificationHandler(
      ToolListChangedNotificationSchema,
      () => {
        entry.discoveredAt = -Infinity;
      },
    );
    await entry.client.connect(transport, { signal });
    if (!entry.client.getServerCapabilities()?.tools)
      throw new Error('Tools unsupported');

    const validator = new AjvJsonSchemaValidator();
    const names = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 4; page++) {
      const result = await entry.client.request(
        {
          method: 'tools/list',
          params: { cursor },
        },
        ListToolsResultSchema,
        { signal },
      );
      for (const tool of result.tools) {
        if (
          names.has(tool.name) ||
          names.size >= 30 ||
          !/^[a-zA-Z0-9_.-]{1,64}$/.test(tool.name) ||
          (tool.description?.length ?? 0) > 1024
        )
          throw new Error('Invalid tool discovery');
        names.add(tool.name);
        if (!server.tools.some((allowed) => allowed.name === tool.name))
          continue;
        entry.discovery.set(tool.name, {
          input: remoteValidator(validator, tool.inputSchema, true),
          output:
            tool.outputSchema && remoteValidator(validator, tool.outputSchema),
        });
      }
      cursor = result.nextCursor;
      if (!cursor) return;
      if (cursor.length > 256) break;
    }
    throw new Error('Discovery limit exceeded');
  }

  private drop(id: string, entry: Connection) {
    clearTimeout(entry.idle);
    entry.closing ??= Promise.resolve().then(async () => {
      if (!entry.busy && entry.transport?.sessionId)
        await entry.transport.terminateSession().catch(() => undefined);
      await entry.client.close().catch(() => undefined);
      if (this.connections.get(id) === entry) this.connections.delete(id);
    });
    return entry.closing;
  }
}
