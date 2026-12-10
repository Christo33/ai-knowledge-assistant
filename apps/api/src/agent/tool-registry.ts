import { Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { DocumentsService } from '../documents/documents.service';
import type { ToolDefinition } from '../llm/tool-round.types';
import { assembleContext, safeFilename } from '../rag/rag-context';
import { RetrievalService } from '../retrieval/retrieval.service';
import { RETRIEVAL_MODES, RetrievalHit } from '../retrieval/retrieval.types';
import { TicketsService } from '../tickets/tickets.service';
import { webUrl, published } from '../research/search-provider';
import {
  permitsTool,
  ToolAccess,
  ToolPermission,
  ToolPrincipal,
} from './tool-permissions';

const format = z.enum(['TXT', 'MARKDOWN', 'PDF']);
const uuid = z.uuid();
const sourceId = z.string().regex(/^s_[a-f0-9]{12}_\d{1,2}$/);
const rank = z.strictObject({
  rank: z.number().int().min(1),
  score: z.number(),
});
const ticketStatus = z.enum(['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED']);
const ticketPriority = z.enum(['LOW', 'NORMAL', 'HIGH', 'URGENT']);
const citations = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('web'),
    sourceId,
    title: z.string().max(200),
    url: webUrl,
    provider: z.literal('tavily'),
    retrievedAt: z.iso.datetime(),
    publishedAt: published.optional(),
  }),
  z.strictObject({
    kind: z.literal('remote'),
    sourceId,
    server: z.string().max(12),
    tool: z.string().max(40),
  }),
  z.strictObject({
    kind: z.literal('chunk'),
    sourceId,
    collectionId: uuid,
    documentId: uuid,
    chunkId: z.string(),
    chunkIndex: z.number().int(),
    filename: z.string().max(255),
    format,
    page: z.number().int().optional(),
    start: z.number().int(),
    end: z.number().int(),
    similarity: z.number().optional(),
    retrieval: z
      .strictObject({ vector: rank.optional(), keyword: rank.optional() })
      .optional(),
  }),
  z.strictObject({
    kind: z.literal('document'),
    sourceId,
    collectionId: uuid,
    documentId: uuid,
    filename: z.string().max(255),
    format,
    sizeBytes: z.number().int(),
    status: z.enum(['QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED']).nullable(),
  }),
  z.strictObject({
    kind: z.literal('ticket'),
    sourceId,
    collectionId: uuid,
    ticketId: uuid,
    number: z.string().max(32),
    title: z.string().max(200),
    status: ticketStatus,
    priority: ticketPriority,
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  }),
  z.strictObject({
    kind: z.literal('calculation'),
    sourceId,
    result: z.number(),
  }),
]);
const sources = z
  .array(
    z.strictObject({
      citation: citations,
      excerpt: z
        .string()
        .min(1)
        .refine((value) => Array.from(value).length <= 2400),
    }),
  )
  .max(10);
export const toolOutput = z.strictObject({ sources });
const output = toolOutput;
const searchOutput = z.strictObject({
  sources,
  requestedMode: z.enum(RETRIEVAL_MODES),
  mode: z.enum(RETRIEVAL_MODES),
  degraded: z.strictObject({ reason: z.string().max(48) }).nullable(),
});
export type AgentEvidence = z.infer<typeof sources>[number];
type ToolValue = z.infer<typeof output> | z.infer<typeof searchOutput>;

export class ToolFailure extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

interface ToolRun {
  value: unknown;
  current?: (signal: AbortSignal) => Promise<boolean>;
}

interface ToolSpec<I extends z.ZodType> {
  name: string;
  description: string;
  access: ToolAccess;
  permission: ToolPermission;
  timeoutMs?: number;
  input: I;
  output: z.ZodType<ToolValue>;
  run: (
    args: z.output<I>,
    principal: ToolPrincipal,
    signal: AbortSignal,
  ) => Promise<ToolRun>;
}

export interface RegisteredTool {
  definition: ToolDefinition;
  outputSchema: object;
  access: ToolAccess;
  permission: ToolPermission;
  timeoutMs?: number;
  prepare: (args: unknown) => {
    fingerprint: string;
    run: (
      principal: ToolPrincipal,
      signal: AbortSignal,
    ) => Promise<{ value: ToolValue; current?: ToolRun['current'] }>;
  };
}

const operation = z.enum(['add', 'subtract', 'multiply', 'divide']);
const searchInput = z.strictObject({
  query: z
    .string()
    .max(2000)
    .trim()
    .min(1)
    .refine(
      (value) =>
        Boolean(value.trim()) && !value.includes(String.fromCharCode(0)),
    ),
  mode: z.enum(RETRIEVAL_MODES).default('vector'),
  topK: z.number().int().min(1).max(5).default(3),
});
const listInput = z.strictObject({
  limit: z.number().int().min(1).max(10).default(5),
  offset: z.number().int().min(0).max(1000).default(0),
});
const documentInput = z.strictObject({
  documentId: uuid.transform((value) => value.toLowerCase()),
  fromChunk: z.number().int().min(0).max(10000).default(0),
  limit: z.number().int().min(1).max(3).default(2),
});
const calcInput = z.strictObject({
  operation,
  left: z.number(),
  right: z.number(),
});

export function calculate(
  op: z.infer<typeof operation>,
  left: number,
  right: number,
): number {
  if (!Number.isFinite(left) || !Number.isFinite(right))
    throw new ToolFailure('invalid_arguments');
  if (op === 'divide' && right === 0) throw new ToolFailure('division_by_zero');
  const operations = {
    add: () => left + right,
    subtract: () => left - right,
    multiply: () => left * right,
    divide: () => left / right,
  };
  const result = operations[op]();
  if (!Number.isFinite(result)) throw new ToolFailure('arithmetic_overflow');
  return result;
}

function documentMetadata(row: Awaited<ReturnType<DocumentsService['get']>>) {
  return {
    documentId: row.id,
    collectionId: row.collectionId,
    filename: safeFilename(row.filename),
    format: row.format,
    sizeBytes: row.sizeBytes,
    status: row.job?.status ?? null,
  };
}

@Injectable()
export class ToolRegistry {
  private readonly tools = new Map<string, RegisteredTool>();

  constructor(
    private readonly documents: DocumentsService,
    private readonly retrieval: RetrievalService,
    private readonly tickets: TicketsService,
  ) {
    this.add({
      name: 'search_knowledge',
      description:
        'Search completed collection excerpts by vector, keyword, or hybrid retrieval.',
      access: 'read',
      permission: 'knowledge:read',
      input: searchInput,
      output: searchOutput,
      run: async ({ query, mode, topK }, principal, signal) => {
        const result = await this.retrieval.retrieveLimited(
          principal.collectionId,
          query.trim(),
          { mode, topK, signal, minimum: () => -1 },
        );
        const evidence = this.chunkEvidence(query, result.hits);
        return {
          value: {
            sources: evidence.rows,
            requestedMode: result.requestedMode,
            mode: result.mode,
            degraded: result.degraded,
          },
          current: (nextSignal) =>
            this.retrieval.evidenceIsCurrent(
              principal.collectionId,
              result.modelId,
              evidence.hits,
              nextSignal,
            ),
        };
      },
    });
    this.add({
      name: 'list_documents',
      description: 'List bounded document metadata in the request collection.',
      access: 'read',
      permission: 'knowledge:read',
      input: listInput,
      output,
      run: async ({ limit, offset }, principal, signal) => {
        const rows = await this.documents.list(
          principal.collectionId,
          limit,
          offset,
        );
        signal.throwIfAborted();
        const nonce = randomBytes(6).toString('hex');
        const metadata = rows.map(documentMetadata);
        return {
          value: {
            sources: metadata.map((entry, index) => ({
              citation: {
                kind: 'document',
                sourceId: `s_${nonce}_${index + 1}`,
                ...entry,
              },
              excerpt: JSON.stringify(entry),
            })),
          },
          current: async (nextSignal) => {
            for (const entry of metadata) {
              nextSignal.throwIfAborted();
              const row = await this.documents.get(
                principal.collectionId,
                entry.documentId,
              );
              if (
                JSON.stringify(documentMetadata(row)) !== JSON.stringify(entry)
              )
                return false;
            }
            nextSignal.throwIfAborted();
            return true;
          },
        };
      },
    });
    this.add({
      name: 'get_document',
      description:
        'Read a bounded excerpt page from a completed document UUID in the request collection.',
      access: 'read',
      permission: 'knowledge:read',
      input: documentInput,
      output,
      run: async ({ documentId, fromChunk, limit }, principal, signal) => {
        const row = await this.documents.completedExcerpts(
          principal.collectionId,
          documentId,
          fromChunk,
          limit,
        );
        signal.throwIfAborted();
        const hits = row.chunks.map((chunk) => ({
          documentId: row.id,
          collectionId: principal.collectionId,
          filename: row.filename,
          format: row.format,
          chunkIndex: chunk.position,
          start: chunk.start,
          contentHash: chunk.contentHash,
          content: chunk.content,
          methods: {},
        }));
        const evidence = this.chunkEvidence('', hits);
        return {
          value: { sources: evidence.rows },
          current: (nextSignal) =>
            this.retrieval.evidenceIsCurrent(
              principal.collectionId,
              null,
              evidence.hits,
              nextSignal,
            ),
        };
      },
    });
    this.add({
      name: 'calculate',
      description: 'Add, subtract, multiply or divide two finite numbers.',
      access: 'compute',
      permission: 'arithmetic:calculate',
      input: calcInput,
      output,
      run: async ({ operation, left, right }) => {
        const result = calculate(operation, left, right);
        return {
          value: {
            sources: [
              {
                citation: {
                  kind: 'calculation',
                  sourceId: `s_${randomBytes(6).toString('hex')}_1`,
                  result,
                },
                excerpt: JSON.stringify({ operation, left, right, result }),
              },
            ],
          },
        };
      },
    });
    this.add({
      name: 'list_tickets',
      description:
        'List bounded read-only support ticket metadata in the request collection.',
      access: 'read',
      permission: 'ticket:read',
      input: listInput,
      output,
      run: async ({ limit, offset }, principal, signal) => {
        const rows = await this.tickets.list(
          principal.collectionId,
          limit,
          offset,
        );
        signal.throwIfAborted();
        const nonce = randomBytes(6).toString('hex');
        const entries = rows.map((row, index) =>
          this.ticketEvidence(row, `s_${nonce}_${index + 1}`),
        );
        return {
          value: { sources: entries },
          current: async (nextSignal) => {
            for (const entry of entries) {
              nextSignal.throwIfAborted();
              const row = await this.tickets.get(
                principal.collectionId,
                entry.citation.number,
              );
              if (
                entry.excerpt !==
                this.ticketEvidence(row, entry.citation.sourceId).excerpt
              )
                return false;
            }
            nextSignal.throwIfAborted();
            return true;
          },
        };
      },
    });
    this.add({
      name: 'get_ticket',
      description:
        'Read a support ticket by its number in the request collection.',
      access: 'read',
      permission: 'ticket:read',
      input: z.strictObject({
        number: z
          .string()
          .trim()
          .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/)
          .transform((value) => value.toUpperCase()),
      }),
      output,
      run: async ({ number }, principal, signal) => {
        const row = await this.tickets.get(principal.collectionId, number);
        signal.throwIfAborted();
        const entry = this.ticketEvidence(
          row,
          `s_${randomBytes(6).toString('hex')}_1`,
          row.description,
        );
        return {
          value: { sources: [entry] },
          current: async (nextSignal) => {
            nextSignal.throwIfAborted();
            const updated = await this.tickets.get(
              principal.collectionId,
              number,
            );
            nextSignal.throwIfAborted();
            return (
              entry.excerpt ===
              this.ticketEvidence(
                updated,
                entry.citation.sourceId,
                updated.description,
              ).excerpt
            );
          },
        };
      },
    });
  }

  private ticketEvidence(
    row: Awaited<ReturnType<TicketsService['list']>>[number],
    sourceId: string,
    description?: string,
  ) {
    const details = {
      ticketId: row.id,
      collectionId: row.collectionId,
      number: row.number,
      title: row.title,
      status: row.status,
      priority: row.priority,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
    return {
      citation: { kind: 'ticket' as const, sourceId, ...details },
      excerpt: JSON.stringify({ ...details, description }),
    };
  }

  get(name: string) {
    return this.tools.get(name);
  }

  available(principal: ToolPrincipal) {
    return [...this.tools.values()].filter((tool) =>
      permitsTool(principal, tool),
    );
  }

  definitions(principal: ToolPrincipal) {
    return this.available(principal).map((tool) => tool.definition);
  }

  add<I extends z.ZodType>(spec: ToolSpec<I>) {
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(spec.name) || this.tools.has(spec.name))
      throw new Error('Invalid or duplicate tool name');
    const schema = z.toJSONSchema(spec.input, {
      target: 'draft-7',
      io: 'input',
    });
    delete schema.$schema;
    const outputSchema = z.toJSONSchema(spec.output, { target: 'draft-7' });
    delete outputSchema.$schema;
    this.tools.set(spec.name, {
      definition: {
        name: spec.name,
        description: spec.description,
        parameters: schema,
      },
      outputSchema,
      access: spec.access,
      permission: spec.permission,
      timeoutMs: spec.timeoutMs,
      prepare: (raw) => {
        const parsed = spec.input.safeParse(raw);
        if (!parsed.success) throw new ToolFailure('invalid_arguments');
        const fingerprint =
          spec.name +
          ':' +
          JSON.stringify(
            parsed.data,
            Object.keys(parsed.data as object).sort(),
          );
        return {
          fingerprint,
          run: async (principal, signal) => {
            const result = await spec.run(parsed.data, principal, signal);
            const value = spec.output.safeParse(result.value);
            if (!value.success) throw new ToolFailure('invalid_tool_output');
            return { value: value.data, current: result.current };
          },
        };
      },
    });
  }

  private chunkEvidence(query: string, hits: RetrievalHit[]) {
    const context = assembleContext(query, hits, 5000, 16384);
    return {
      rows: context.sources.map((source) => ({
        citation: { kind: 'chunk', ...source.citation },
        excerpt: source.excerpt,
      })),
      hits: context.sources.map((source) => source.hit),
    };
  }
}
