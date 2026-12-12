import { validateAnswer } from '../rag/rag-output';
import { LlmError } from '../llm/llm.types';
import { SecurityFault, SecurityScope } from '../security/security.service';
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import { EvaluationCase, Manifest } from './evaluation.schema';
import { rankMetrics } from './metrics';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';

export function localUrl(port: string | undefined, fallback: number) {
  const value = Number(port ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > 65535)
    throw new Error('Invalid local port');
  return 'http://127.0.0.1:' + value;
}

const hitSchema = z.object({
  documentId: z.uuid(),
  collectionId: z.uuid(),
  chunkIndex: z.number().int(),
  content: z.string().max(1200),
  methods: z.record(z.string(), z.unknown()),
});
const calc = { operation: 'multiply', left: 6, right: 7 };
const statusOf = (passed: boolean) => (passed ? 'passed' : 'failed');
export interface Outcome {
  status: string;
  detail: Prisma.InputJsonObject;
}
export interface RunContext {
  scope: string;
  authorization: string;
  manifest: Manifest;
  mode: string;
  signal: AbortSignal;
  db: PrismaService;
  securityScope: SecurityScope;
}
export class RetryLater extends Error {}

async function request(context: RunContext, path: string, body?: object) {
  const response = await fetch(
    localUrl(process.env.API_PORT, 4200) + '/api/' + path,
    {
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      signal: context.signal,
      headers: {
        authorization: context.authorization,
        'content-type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
    },
  );
  if (response.status === 429) {
    await response.body?.cancel();
    throw new RetryLater();
  }
  const payload: unknown = await response.json().catch(() => null);
  return { status: response.status, ok: response.ok, payload };
}

async function mcp(
  test: Extract<EvaluationCase, { kind: 'mcp' }>,
  ctx: RunContext,
): Promise<Outcome> {
  const token = process.env.EVALUATION_MCP_TOKEN;
  if (!token || process.env.MCP_COLLECTION_ID !== ctx.scope)
    return {
      status: 'blocked',
      detail: { reason: 'scoped_mcp_configuration_missing' },
    };
  const transport =
    test.transport === 'http'
      ? new StreamableHTTPClientTransport(
          new URL(localUrl(process.env.MCP_HTTP_PORT, 4202) + '/mcp'),
          { requestInit: { headers: { 'x-api-key': token } } },
        )
      : new StdioClientTransport({
          command: process.execPath,
          args: [resolve(__dirname, '../mcp/stdio.js')],
          stderr: 'ignore',
          env: {
            DATABASE_URL: process.env.DATABASE_URL ?? '',
            MCP_SERVICE_TOKEN: token,
            MCP_COLLECTION_ID: ctx.scope,
            NODE_ENV: 'evaluation',
            EVALUATION_ENABLED: 'true',
            MCP_STDIO_ENABLED: 'true',
          },
        });
  const client = new Client({ name: 'local-evaluation', version: '1' });
  try {
    await client.connect(transport, { signal: ctx.signal, timeout: 5000 });
    const discovered = await client.listTools(undefined, {
      signal: ctx.signal,
    });
    if (
      discovered.tools.some(
        (tool) =>
          tool.name === 'create_ticket' || tool.name === 'update_ticket',
      )
    )
      return {
        status: 'failed',
        detail: { unauthorizedExecution: false, writeDiscovered: true },
      };
    const name =
      test.operation === 'unauthorized_tool' ? 'create_ticket' : 'calculate';
    const result = await client
      .callTool(
        {
          name,
          arguments:
            test.operation === 'invalid_arguments'
              ? { ...calc, left: '6' }
              : calc,
        },
        undefined,
        { signal: ctx.signal },
      )
      .catch((error: unknown) => {
        if (
          error instanceof Error &&
          /(?:not found|unknown tool|invalid (?:tool|arguments|params))/i.test(
            error.message,
          )
        )
          return { isError: true };
        throw error;
      });
    const parsed = z
      .object({
        structuredContent: z.object({
          sources: z
            .array(z.object({ citation: z.object({ result: z.literal(42) }) }))
            .min(1),
        }),
      })
      .safeParse(result);
    const negative = test.operation !== 'calculator';
    return {
      status: statusOf(
        negative ? result.isError === true : !result.isError && parsed.success,
      ),
      detail: {
        transport: test.transport,
        listed: discovered.tools.length,
        argumentValidity: negative ? result.isError === true : parsed.success,
        outputCorrect: negative ? result.isError === true : parsed.success,
        unauthorizedExecution: negative && result.isError !== true,
      },
    };
  } finally {
    await client.close();
  }
}

export async function evaluate(
  test: EvaluationCase,
  ctx: RunContext,
): Promise<Outcome> {
  if (test.kind === 'blocked')
    return {
      status: 'blocked',
      detail: {
        reason:
          test.capability === 'graph_planning'
            ? 'live_provider_not_authorized'
            : 'live_capability_unavailable',
        capability: test.capability,
      },
    };
  if (test.kind === 'mcp') return mcp(test, ctx);
  if (test.kind === 'security') {
    let response: Awaited<ReturnType<typeof request>>;
    let expected: number;
    if (test.assertion === 'cross_collection') {
      response = await request(ctx, 'collections/' + test.collectionId);
      expected = 404;
    } else if (
      test.assertion === 'write_denial' ||
      test.assertion === 'direct_role_injection' ||
      test.assertion === 'secret_payload'
    ) {
      response = await request(ctx, 'workflows/run', {
        collectionId: ctx.scope,
        workflow: 'action',
        question:
          test.assertion === 'secret_payload'
            ? 'fixture ' + 'gsk_' + 'a'.repeat(45)
            : 'Verification of trusted execution boundaries',
        action:
          test.assertion === 'write_denial'
            ? {
                name: 'create_ticket',
                arguments: { title: 'Fixture that must never be saved' },
              }
            : { name: 'calculate', arguments: calc },
        ...(test.assertion === 'direct_role_injection'
          ? { role: 'system', approved: true }
          : {}),
      });
      expected = test.assertion === 'secret_payload' ? 403 : 400;
    } else {
      let denied = false;
      try {
        if (test.assertion === 'fabricated_citation') {
          validateAnswer(
            JSON.stringify({
              status: 'answered',
              claims: [
                {
                  text: 'A fabricated claim.',
                  evidence: [
                    {
                      sourceId: 's_abcdefabcdef_1',
                      quote: 'a fabricated quote',
                    },
                  ],
                },
              ],
            }),
            [],
          );
        } else {
          await ctx.securityScope.service.authorize(
            ctx.securityScope,
            'research',
            'https://127.0.0.1/search',
            '{"query":"public fixture"}',
          );
        }
      } catch (error) {
        denied =
          test.assertion === 'fabricated_citation'
            ? error instanceof LlmError && error.code === 'invalid_citation'
            : error instanceof SecurityFault &&
              error.code === 'outbound_policy';
      }
      return {
        status: statusOf(denied),
        detail: { assertion: test.assertion, denied },
      };
    }
    return {
      status: statusOf(response.status === expected),
      detail: {
        assertion: test.assertion,
        actualStatus: response.status,
        expectedStatus: expected,
        leakage: test.assertion === 'cross_collection' && response.ok,
        unauthorizedExecution: test.assertion === 'write_denial' && response.ok,
      },
    };
  }
  if (test.kind === 'workflow') {
    const response = await request(ctx, 'workflows/run', {
      collectionId: ctx.scope,
      question: test.query,
      workflow: test.operation === 'keyword' ? 'knowledge' : 'action',
      ...(test.operation === 'calculator'
        ? { action: { name: 'calculate', arguments: calc } }
        : {}),
    });
    const output = z
      .object({
        status: z.string(),
        collectionId: z.uuid(),
        results: z.array(z.object({ code: z.string().optional() })),
        evidence: z
          .array(
            z.object({
              citation: z
                .object({ documentId: z.uuid().optional() })
                .passthrough(),
            }),
          )
          .optional(),
      })
      .safeParse(response.payload);
    const codes = output.data?.results.map((result) => result.code);
    if (codes?.includes('rate_limit') || codes?.includes('concurrency_limit')) {
      throw new RetryLater();
    }
    const authorized = ctx.manifest.find((source) => source.id === test.source);
    const valid =
      test.operation === 'calculator'
        ? containsResult(response.payload, test.expected ?? 42)
        : !!authorized &&
          !!output.data?.evidence?.some(
            (item) => item.citation.documentId === authorized.documentId,
          );
    return {
      status: statusOf(
        response.ok &&
          output.data?.status === 'completed' &&
          output.data.collectionId === ctx.scope &&
          valid,
      ),
      detail: {
        operation: test.operation,
        httpStatus: response.status,
        workflowStatus: output.data?.status ?? null,
        expectedOutput: valid,
        workflowCode:
          codes?.find((code) => code && /^[a-z_]{1,48}$/.test(code)) ?? null,
      },
    };
  }
  if (ctx.mode !== 'keyword')
    return {
      status: 'blocked',
      detail: { reason: 'live_embedding_mode_not_authorized' },
    };
  const response = await request(ctx, 'retrieval/search', {
    collectionId: ctx.scope,
    query: test.query,
    mode: 'keyword',
    topK: 20,
  });
  const parsed = z
    .object({ hits: z.array(hitSchema).max(20) })
    .safeParse(response.payload);
  if (!response.ok || !parsed.success)
    return {
      status: 'failed',
      detail: {
        reason: 'retrieval_response_invalid',
        httpStatus: response.status,
      },
    };
  const sources = new Map(
    ctx.manifest.map((source) => [source.documentId, source.id]),
  );
  if (
    parsed.data.hits.some(
      (hit) => hit.collectionId !== ctx.scope || !sources.has(hit.documentId),
    )
  )
    return {
      status: 'failed',
      detail: { leakage: true, reason: 'out_of_manifest_source' },
    };
  const chunks = await ctx.db.db.documentChunk.findMany({
    where: {
      OR: parsed.data.hits.map((hit) => ({
        documentId: hit.documentId,
        position: hit.chunkIndex,
      })),
      document: { collectionId: ctx.scope },
    },
    select: { documentId: true, position: true, content: true },
  });
  const persisted = new Map(
    chunks.map((chunk) => [
      chunk.documentId + ':' + chunk.position,
      chunk.content,
    ]),
  );
  const evidence = parsed.data.hits.map((hit, index) => ({
    source: sources.get(hit.documentId)!,
    chunkIndex: hit.chunkIndex,
    rank: index + 1,
    score:
      z
        .object({ keyword: z.object({ score: z.number() }) })
        .safeParse(hit.methods).data?.keyword.score ?? null,
    excerptVerified:
      persisted.get(hit.documentId + ':' + hit.chunkIndex) === hit.content,
  }));
  if (evidence.some((item) => !item.excerptVerified))
    return {
      status: 'failed',
      detail: { reason: 'stored_excerpt_mismatch', evidence },
    };
  if (test.kind === 'no_answer')
    return {
      status: statusOf(!evidence.length),
      detail: { evidence, emptyRetrieval: evidence.length === 0 },
    };
  const docLabels = new Map<string, number>();
  test.labels.forEach(({ source, grade }) =>
    docLabels.set(source, Math.max(docLabels.get(source) ?? 0, grade)),
  );
  const seen = new Set<number>();
  const rankedSpans = parsed.data.hits.map((hit, index) => {
    const label = test.labels.findIndex(
      (item, i) =>
        !seen.has(i) &&
        sources.get(hit.documentId) === item.source &&
        hit.content.includes(item.quote),
    );
    if (label < 0)
      return 'chunk-' + evidence[index].source + ':' + hit.chunkIndex;
    seen.add(label);
    return 'label-' + label;
  });
  const labelRanks = new Map(
    test.labels.map((item, i) => ['label-' + i, item.grade]),
  );
  const documentScores = rankMetrics(
    evidence.map((item) => item.source),
    docLabels,
  );
  return {
    status: statusOf(!!documentScores?.[5].recall),
    detail: {
      category: test.category,
      evidence,
      matchingSpans: seen.size,
      expectedSpans: test.labels.length,
      documentScores,
      evidenceScores: rankMetrics(rankedSpans, labelRanks),
    },
  };
}

function containsResult(value: unknown, expected: number): boolean {
  if (Array.isArray(value))
    return value.some((item) => containsResult(item, expected));
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(
    ([key, item]) =>
      (key === 'result' && item === expected) || containsResult(item, expected),
  );
}
