import { z } from 'zod';

const id = z.uuid();
export const streamInput = z.discriminatedUnion('mode', [
  z.strictObject({
    mode: z.literal('keyword'),
    query: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .refine((query) => !query.includes('\0')),
  }),
  z.strictObject({
    mode: z.literal('generation'),
    provider: z.enum(['gemini', 'groq']),
    prompt: z.string().trim().min(1).max(4000),
  }),
]);
export const usage = z
  .strictObject({
    inputTokens: z.number().int().nonnegative().optional(),
    outputTokens: z.number().int().nonnegative().optional(),
    totalTokens: z.number().int().nonnegative().optional(),
    reasoningTokens: z.number().int().nonnegative().optional(),
  })
  .nullable();
export const streamResult = z.discriminatedUnion('mode', [
  z.strictObject({
    mode: z.literal('keyword'),
    sources: z
      .array(
        z.strictObject({
          documentId: id,
          chunkIndex: z.number().int().nonnegative(),
        }),
      )
      .max(5),
  }),
  z.strictObject({
    mode: z.literal('generation'),
    output: z.strictObject({
      answer: z.string().min(1).max(6000),
      limitations: z.array(z.string().max(1000)).max(12),
    }),
    usage,
  }),
]);
const base = { schemaVersion: z.literal(1), executionId: id, streamId: id };
const frame = z.discriminatedUnion('type', [
  z.strictObject({ ...base, type: z.literal('started') }),
  z.strictObject({ ...base, type: z.literal('heartbeat') }),
  z.strictObject({
    ...base,
    type: z.literal('provider_delta'),
    jsonFragment: z.string().max(1000),
  }),
  z.strictObject({ ...base, type: z.literal('usage'), usage }),
  z.strictObject({
    ...base,
    type: z.literal('completed'),
    result: streamResult,
  }),
  z.strictObject({ ...base, type: z.literal('cancelled') }),
  z.strictObject({
    ...base,
    type: z.literal('error'),
    code: z.enum(['execution_failed', 'timeout', 'interrupted']),
  }),
]);

export type StreamResult = z.infer<typeof streamResult>;
export type StreamInput = z.infer<typeof streamInput>;
type Frame = z.infer<typeof frame>;
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;
export type StreamEvent = DistributiveOmit<Frame, keyof typeof base>;

export function encodeEvent(
  event: StreamEvent,
  executionId: string,
  streamId: string,
  eventId: string,
  limit = 8192,
) {
  const data = frame.parse({
    ...event,
    schemaVersion: 1,
    executionId,
    streamId,
  });
  const encoded =
    'id: ' +
    id.parse(eventId) +
    '\nevent: ' +
    data.type +
    '\ndata: ' +
    JSON.stringify(data) +
    '\n\n';
  if (Buffer.byteLength(encoded) > limit) throw new Error('sse_event_limit');
  return encoded;
}
