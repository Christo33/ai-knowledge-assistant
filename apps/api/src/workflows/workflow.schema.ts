import { StateSchema } from '@langchain/langgraph';
import { z } from 'zod';
import { toolOutput } from '../agent/tool-registry';
import { RagService } from '../rag/rag.service';
import { PROVIDERS } from '../llm/llm.types';
import { RETRIEVAL_MODES } from '../retrieval/retrieval.types';

export const phases = ['knowledge', 'research', 'action'] as const;
export const intentSchema = z.enum([...phases, 'combined', 'unsupported']);
export const routeResult = z.strictObject({ intent: intentSchema });
const localAction = z.enum([
  'search_knowledge',
  'list_documents',
  'get_document',
  'list_tickets',
  'get_ticket',
  'calculate',
]);
const remoteName = z.string().regex(/^mcp_[a-z][a-z0-9_]{1,60}$/);
const args = z
  .record(z.string(), z.unknown())
  .refine((value) => Buffer.byteLength(JSON.stringify(value)) <= 2048);

export const workflowInput = z
  .strictObject({
    collectionId: z.uuid().transform((id) => id.toLowerCase()),
    question: z
      .string()
      .trim()
      .min(1)
      .max(2000)
      .regex(/^[^\x00]+$/u),
    workflow: z.enum([...phases, 'combined', 'auto']).default('knowledge'),
    provider: z.enum(PROVIDERS).optional(),
    knowledge: z
      .strictObject({
        mode: z.enum(RETRIEVAL_MODES).default('keyword'),
        answer: z.boolean().default(false),
        topK: z.number().int().min(1).max(5).default(3),
      })
      .default({ mode: 'keyword', answer: false, topK: 3 }),
    webResearchQuery: z.string().trim().min(1).max(500).optional(),
    action: z.strictObject({ name: localAction, arguments: args }).optional(),
    remoteTool: z
      .strictObject({ name: remoteName, arguments: args })
      .optional(),
  })
  .refine((input) => !(input.action && input.remoteTool));

export type WorkflowInput = z.output<typeof workflowInput>;
export type Phase = (typeof phases)[number];
const status = z.enum([
  'completed',
  'partial',
  'blocked',
  'failed',
  'cancelled',
]);
export type Status = z.infer<typeof status>;
const sources = toolOutput.shape.sources;
export type GroundedResult = Awaited<ReturnType<RagService['ask']>>;
const budget = z.strictObject({
  nodes: z.number().int(),
  llmCalls: z.number().int(),
  toolCalls: z.number().int(),
});
export const retrievalMetadata = z.object({
  mode: z.enum(RETRIEVAL_MODES),
  requestedMode: z.enum(RETRIEVAL_MODES),
  degraded: z.strictObject({ reason: z.string().max(48) }).nullable(),
});

const result = z.strictObject({
  phase: z.enum(phases),
  operation: z.string(),
  status: status.exclude(['partial', 'cancelled']),
  code: z.string().optional(),
  sources,
  grounded: z.custom<GroundedResult>().optional(),
  retrievalMode: z.enum(RETRIEVAL_MODES).optional(),
  requestedMode: retrievalMetadata.shape.requestedMode.optional(),
  degraded: retrievalMetadata.shape.degraded.optional(),
});
export type StepResult = z.infer<typeof result>;

export const workflowState = new StateSchema({
  requestId: z.uuid(),
  collectionId: z.uuid(),
  question: z.string().max(2000),
  intent: intentSchema.nullable(),
  routing: z.enum(['explicit', 'semantic']),
  plan: z.array(z.enum(phases)).max(3),
  results: z.array(result).max(3),
  evidence: z.array(sources.element).max(20),
  citations: z.array(sources.element.shape.citation).max(20),
  budgets: budget,
  errors: z.array(z.string()).max(4),
  status: status.nullable(),
});
export type WorkflowState = typeof workflowState.State;
export const workflowLimits = {
  nodes: 12,
  llmCalls: 4,
  toolCalls: 5,
  durationMs: 60_000,
};
