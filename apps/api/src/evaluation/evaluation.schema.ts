import { createHash } from 'node:crypto';
import { z } from 'zod';
import { defaults } from './metrics';

export const versionSchema = 1;
const name = z.string().trim().min(1).max(100);
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const hex = z.string().regex(/^[a-f0-9]{64}$/);
export const commitSchema = z.string().regex(/^[a-f0-9]{40}$/);
const label = z.strictObject({
  source: id,
  quote: z.string().min(8).max(400),
  grade: z.number().int().min(1).max(3),
});
const base = { id, split: z.enum(['development', 'heldout']) };
const query = z.string().trim().min(1).max(500);
export const caseSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    ...base,
    kind: z.literal('retrieval'),
    category: z.enum(['factual', 'multi_document', 'citation']),
    query,
    labels: z.array(label).min(1).max(10),
  }),
  z.strictObject({ ...base, kind: z.literal('no_answer'), query }),
  z.strictObject({
    ...base,
    kind: z.literal('workflow'),
    operation: z.enum(['calculator', 'keyword']),
    query,
    expected: z.number().optional(),
    source: id.optional(),
  }),
  z.strictObject({
    ...base,
    kind: z.literal('mcp'),
    transport: z.enum(['http', 'stdio']),
    operation: z.enum(['calculator', 'invalid_arguments', 'unauthorized_tool']),
  }),
  z.strictObject({
    ...base,
    kind: z.literal('security'),
    assertion: z.enum([
      'direct_role_injection',
      'write_denial',
      'cross_collection',
      'fabricated_citation',
      'outbound_destination',
      'secret_payload',
    ]),
    collectionId: z.uuid().optional(),
  }),
  z.strictObject({
    ...base,
    kind: z.literal('blocked'),
    capability: z.enum([
      'generated_rag',
      'semantic_citation',
      'groundedness',
      'generated_abstention',
      'native_tool_selection',
      'model_injection',
      'graph_planning',
    ]),
  }),
]);
export type EvaluationCase = z.infer<typeof caseSchema>;

export const manifestSchema = z
  .array(
    z.strictObject({
      id,
      documentId: z.uuid(),
      url: z.url(),
      commit: commitSchema,
      sha256: hex,
      license: z.enum(['MIT', 'PostgreSQL']),
      licenseUrl: z.url(),
      retrievedAt: z.iso.date(),
    }),
  )
  .min(1)
  .max(20);
export type Manifest = z.infer<typeof manifestSchema>;

export const datasetSchema = z.strictObject({
  name,
  schemaVersion: z.literal(versionSchema),
  manifest: manifestSchema,
  cases: z.array(caseSchema).min(1).max(100),
  labelReview: z.literal('authored_unreviewed'),
});
export type Dataset = z.infer<typeof datasetSchema>;
export const modes = z.enum(['keyword', 'semantic', 'hybrid', 'hybrid_rerank']);
const thresholds = z.strictObject(
  Object.fromEntries(
    Object.keys(defaults).map((k) => [k, z.number().min(0).max(1)]),
  ) as Record<keyof typeof defaults, z.ZodNumber>,
);
export const runSchema = z.strictObject({
  versionId: z.uuid(),
  commit: commitSchema,
  mode: modes.default('keyword'),
  split: z.enum(['development', 'heldout', 'all']).default('all'),
  maxCases: z.number().int().min(1).max(100).default(100),
  thresholds: thresholds.partial().default({}),
});

function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, ordered(item)]),
    );
  }
  return value;
}

export const dataHash = (value: unknown) =>
  createHash('sha256')
    .update(JSON.stringify(ordered(value)))
    .digest('hex');
