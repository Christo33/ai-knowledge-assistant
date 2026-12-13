import { randomUUID } from 'node:crypto';
import { z } from 'zod';

export const resource = z.enum([
  'document',
  'embedding',
  'workflow',
  'approval',
  'evaluation',
  'budget',
  'usage',
]);
export type Resource = z.infer<typeof resource>;
const uuid = z.uuid();
export const subscription = z.strictObject({ resource, collectionId: uuid });
export const command = z.strictObject({
  action: z.enum(['subscribe', 'unsubscribe', 'sync']),
  scope: subscription,
});
export const eventSchema = z.strictObject({
  schemaVersion: z.literal(1),
  eventId: uuid,
  type: z.literal('resource.invalidated'),
  timestamp: z.iso.datetime(),
  resource,
  resourceId: uuid,
  collectionId: uuid,
  committed: z.boolean(),
  outcome: z
    .enum(['completed', 'partial', 'blocked', 'failed', 'cancelled', 'denied'])
    .optional(),
  phase: z
    .enum([
      'started',
      'route',
      'knowledge',
      'research',
      'action',
      'finish',
      'finished',
    ])
    .optional(),
  stateVersion: z.number().int().nonnegative().optional(),
});
export type RealtimeEvent = z.infer<typeof eventSchema>;
interface Target {
  collectionId: string;
  resource: Resource;
  resourceId: string;
  owner?: string;
  sessionId?: string;
  phase?: RealtimeEvent['phase'];
  outcome?: RealtimeEvent['outcome'];
  committed?: boolean;
  stateVersion?: number;
}
export interface RoutedEvent {
  event: RealtimeEvent;
  owner?: string;
  sessionId?: string;
}
let listener: ((event: RoutedEvent) => void) | undefined;

export function listenRealtime(next: (event: RoutedEvent) => void) {
  listener = next;
  return () => {
    if (listener === next) listener = undefined;
  };
}

export function invalidate(target: Target) {
  if (!listener) return;
  const { owner, sessionId, ...payload } = target;
  const checked = eventSchema.safeParse({
    ...payload,
    schemaVersion: 1,
    eventId: randomUUID(),
    type: 'resource.invalidated',
    timestamp: new Date().toISOString(),
    committed:
      target.committed ??
      (target.resource !== 'workflow' && target.resource !== 'usage'),
  });
  if (checked.success) {
    try {
      listener({ event: checked.data, owner, sessionId });
    } catch {
      /* Delivery is independent of the committed state. */
    }
  }
}
