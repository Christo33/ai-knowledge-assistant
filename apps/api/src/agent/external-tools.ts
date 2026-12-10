import { BadRequestException, Injectable, OnModuleInit } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { remoteName } from '../mcp-client/mcp-client.config';
import {
  McpClientManager,
  RemoteToolError,
} from '../mcp-client/mcp-client.manager';
import { ResearchService } from '../research/research.service';
import { researchQuery, SearchError } from '../research/search-provider';
import { ToolPermission, ToolPrincipal } from './tool-permissions';
import { ToolFailure, toolOutput, ToolRegistry } from './tool-registry';

const noArguments = z.strictObject({});
const reserved = new Set([
  'collectionId',
  'role',
  'roles',
  'userId',
  'permissions',
  '__proto__',
  'prototype',
  'constructor',
]);
const remoteArguments = z
  .record(
    z
      .string()
      .regex(/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/)
      .refine((key) => !reserved.has(key)),
    z.union([z.string().max(500), z.number(), z.boolean(), z.null()]),
  )
  .refine(
    (args) =>
      Object.keys(args).length <= 12 &&
      Buffer.byteLength(JSON.stringify(args)) <= 2048,
  );
const approval = z.strictObject({
  name: z.string().regex(/^mcp_[a-z][a-z0-9_]{1,60}$/),
  arguments: remoteArguments,
});

@Injectable()
export class ExternalTools implements OnModuleInit {
  constructor(
    private readonly registry: ToolRegistry,
    private readonly manager: McpClientManager,
    private readonly research: ResearchService,
  ) {}

  onModuleInit() {
    this.registry.add({
      name: 'search_web',
      description:
        'Look up the public query explicitly approved by the caller. Returns search snippets.',
      access: 'external_read',
      permission: 'research:external',
      timeoutMs: 15_000,
      input: noArguments,
      output: toolOutput,
      run: async (_args, principal, signal) => {
        if (!principal.researchQuery)
          throw new ToolFailure('permission_denied');
        try {
          const sources = await this.research.search(
            principal.researchQuery,
            signal,
          );
          const id = randomBytes(6).toString('hex');
          const entries = sources.map(({ snippet, ...metadata }, index) => ({
            citation: {
              kind: 'web' as const,
              sourceId: `s_${id}_${index + 1}`,
              ...metadata,
            },
            excerpt: snippet,
          }));
          while (Buffer.byteLength(JSON.stringify({ sources: entries })) > 7600)
            entries.pop();
          return { value: { sources: entries } };
        } catch (error) {
          if (error instanceof SearchError) throw new ToolFailure(error.code);
          throw error;
        }
      },
    });
    for (const server of this.manager.servers) {
      for (const tool of server.tools) {
        const name = remoteName(server.id, tool.name);
        this.registry.add({
          name,
          description: tool.description,
          access: 'external_read',
          permission: 'mcp:remote',
          input: noArguments,
          output: toolOutput,
          run: async (_args, principal, signal) => {
            if (
              principal.collectionId !== server.collectionId ||
              principal.remoteTool?.name !== name
            )
              throw new ToolFailure('permission_denied');
            try {
              const result = await this.manager.call(
                server,
                tool.name,
                principal.remoteTool.arguments,
                signal,
              );
              const excerpt =
                typeof result === 'string' ? result : JSON.stringify(result);
              if (!excerpt?.trim()) return { value: { sources: [] } };
              const bytes = Buffer.byteLength(JSON.stringify(excerpt));
              if (bytes > 7600 || Array.from(excerpt).length > 2400)
                throw new ToolFailure('tool_result_too_large');
              return {
                value: {
                  sources: [
                    {
                      citation: {
                        kind: 'remote',
                        sourceId: `s_${randomBytes(6).toString('hex')}_1`,
                        server: server.id,
                        tool: tool.name,
                      },
                      excerpt,
                    },
                  ],
                },
              };
            } catch (error) {
              if (error instanceof RemoteToolError)
                throw new ToolFailure(error.code);
              throw error;
            }
          },
        });
      }
    }
  }

  approve(
    principal: ToolPrincipal,
    web: unknown,
    remote: unknown,
  ): ToolPrincipal {
    if (web === undefined && remote === undefined) return principal;
    const permissions = new Set<ToolPermission>(principal.permissions);
    const next = { ...principal, permissions };
    if (web !== undefined) {
      const query = researchQuery.safeParse(web);
      if (!query.success)
        throw new BadRequestException({ code: 'invalid_research_query' });
      next.researchQuery = query.data;
      permissions.add('research:external');
    }
    if (remote !== undefined) {
      const parsed = approval.safeParse(remote);
      if (!parsed.success)
        throw new BadRequestException({ code: 'invalid_remote_approval' });
      const server = this.manager.servers.find(
        (entry) =>
          entry.collectionId === principal.collectionId &&
          entry.tools.some(
            (tool) => remoteName(entry.id, tool.name) === parsed.data.name,
          ),
      );
      if (!server)
        throw new BadRequestException({ code: 'remote_tool_unavailable' });
      next.remoteTool = parsed.data;
      permissions.add('mcp:remote');
    }
    return next;
  }
}
