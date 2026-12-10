import { createHash } from 'node:crypto';
import { z } from 'zod';

const title = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[^\u0000-\u001f\u007f]+$/u);
const description = z
  .string()
  .trim()
  .min(1)
  .max(4000)
  .regex(/^[^\u0000]+$/u);
const priority = z.enum(['LOW', 'NORMAL', 'HIGH', 'URGENT']);
const status = z.enum(['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED']);

export const ticketWrites = {
  create_ticket: { access: 'write', version: 1 },
  update_ticket: { access: 'write', version: 1 },
} as const;

export const proposal = z.discriminatedUnion('tool', [
  z.strictObject({
    tool: z.literal('create_ticket'),
    arguments: z.strictObject({
      title,
      description,
      priority: priority.default('NORMAL'),
    }),
  }),
  z.strictObject({
    tool: z.literal('update_ticket'),
    arguments: z.strictObject({
      ticketId: z.uuid(),
      version: z.number().int().min(0).max(2147483646),
      title: title.optional(),
      description: description.optional(),
      priority: priority.optional(),
      status: status.optional(),
    }),
  }),
]);
export type Proposal = z.output<typeof proposal>;

export function binding(input: Proposal) {
  const entries = Object.entries(input.arguments).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return createHash('sha256')
    .update(
      JSON.stringify([input.tool, ticketWrites[input.tool].version, entries]),
    )
    .digest('hex');
}

export function legalTransition(
  from: z.infer<typeof status>,
  to?: z.infer<typeof status>,
) {
  if (!to || from === to) return true;
  return (
    (from === 'OPEN' && to === 'IN_PROGRESS') ||
    (from === 'IN_PROGRESS' && to === 'RESOLVED') ||
    (from === 'RESOLVED' && (to === 'CLOSED' || to === 'IN_PROGRESS'))
  );
}
