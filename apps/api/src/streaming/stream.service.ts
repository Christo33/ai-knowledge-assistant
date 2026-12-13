import {
  ConflictException,
  HttpException,
  Injectable,
  NotFoundException,
  OnApplicationBootstrap,
  BeforeApplicationShutdown,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { Response } from 'express';
import { AccessService } from '../auth/access.service';
import type { Identity } from '../auth/auth.service';
import { PrismaService } from '../prisma.service';
import { observed } from '../observability/telemetry';
import { encodeEvent, StreamEvent, StreamResult } from './stream-events';

function limit(key: string, fallback: number, min: number, max: number) {
  const value = Number(process.env[key]);
  return Number.isInteger(value) && value >= min && value <= max
    ? value
    : fallback;
}
export const streamLimits = {
  global: limit('SSE_ACTIVE_STREAMS', 10, 1, 10),
  deadlineMs: limit('SSE_DEADLINE_SECONDS', 60, 2, 60) * 1000,
  heartbeatMs: limit('SSE_HEARTBEAT_SECONDS', 15, 1, 30) * 1000,
  drainMs: limit('SSE_DRAIN_SECONDS', 3, 1, 5) * 1000,
  recheckMs: 2000,
  queueBytes: 65536,
};
type Stop = 'cancelled' | 'interrupted' | 'timeout' | 'denied' | 'slow_client';
interface Active {
  id: string;
  streamId: string;
  collectionId: string;
  actor: Identity;
  expires: number;
  controller: AbortController;
  response: Response;
  nextBeat: number;
  nextCheck: number;
  writing: boolean;
  finished: boolean;
  publishing: boolean;
  bytesSent: number;
  writingBeat?: Promise<void>;
  task?: Promise<void>;
}
const live = ['running', 'cancel_requested'];
export type StreamWork = (
  signal: AbortSignal,
) => Promise<{ result: StreamResult; deltas?: string[] }>;

async function untilAbort<T>(
  work: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  let abort: () => void = () => undefined;
  const stopped = new Promise<never>((_resolve, reject) => {
    abort = () => reject(new Error('stream_aborted'));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
  try {
    return await Promise.race([work, stopped]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

@Injectable()
export class StreamService
  implements OnApplicationBootstrap, BeforeApplicationShutdown
{
  private readonly active = new Map<string, Active>();
  private readonly pendingUsers = new Set<string>();
  private timer?: NodeJS.Timeout;
  private sweepRunning = false;
  private stopping = false;
  private cleanupAt = 0;
  get count() {
    return this.active.size;
  }
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
  ) {}
  onApplicationBootstrap() {
    if (process.env.SSE_ENABLED === 'true')
      this.timer = setInterval(() => {
        void this.sweep();
      }, 500).unref();
  }
  async beforeApplicationShutdown() {
    this.stopping = true;
    clearInterval(this.timer);
    const streams = [...this.active.values()];
    for (const stream of streams)
      stream.controller.abort('interrupted' satisfies Stop);
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.allSettled(streams.map((stream) => stream.task)),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 2500);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    for (const stream of streams)
      if (!stream.response.writableEnded) stream.response.destroy();
  }

  private scope(actor: Identity, collectionId: string, requestKey: string) {
    return {
      sessionId: actor.sessionId,
      userId: actor.id,
      collectionId,
      requestKey,
    };
  }

  async status(actor: Identity, collectionId: string, requestKey: string) {
    await this.access.collection(actor, collectionId, 'read');
    const where = this.scope(actor, collectionId, requestKey);
    await this.prisma.db.streamExecution.updateMany({
      where: {
        ...where,
        status: { in: live },
        leaseUntil: { lte: new Date() },
      },
      data: { status: 'interrupted', errorCode: 'lease_expired' },
    });
    const row = await this.prisma.db.streamExecution.findFirst({
      where,
      select: {
        id: true,
        mode: true,
        status: true,
        result: true,
        errorCode: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    if (!row) throw new NotFoundException();
    return row;
  }

  async cancel(actor: Identity, collectionId: string, requestKey: string) {
    const snapshot = await this.status(actor, collectionId, requestKey);
    const changed = await this.prisma.db.streamExecution.updateMany({
      where: {
        id: snapshot.id,
        ...this.scope(actor, collectionId, requestKey),
        status: 'running',
      },
      data: { status: 'cancel_requested' },
    });
    if (changed.count || snapshot.status === 'cancel_requested') {
      this.active
        .get(snapshot.id)
        ?.controller.abort('cancelled' satisfies Stop);
      return { id: snapshot.id, status: 'cancel_requested' };
    }
    return this.status(actor, collectionId, requestKey);
  }

  async start(
    actor: Identity,
    expires: number,
    collectionId: string,
    requestKey: string,
    mode: string,
    response: Response,
    work: StreamWork,
    admit: () => Promise<void>,
  ) {
    if (
      this.stopping ||
      this.active.size + this.pendingUsers.size >= streamLimits.global ||
      this.pendingUsers.has(actor.id) ||
      [...this.active.values()].some((stream) => stream.actor.id === actor.id)
    )
      throw new HttpException({ code: 'stream_capacity' }, 429);
    this.pendingUsers.add(actor.id);
    let peer: Active;
    try {
      const existing = await this.prisma.db.streamExecution.findUnique({
        where: {
          sessionId_requestKey: { sessionId: actor.sessionId, requestKey },
        },
        select: { id: true },
      });
      if (existing) throw new ConflictException({ code: 'execution_exists' });
      await admit();
      const id = await this.prisma.db
        .$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(190091)`;
            await this.access.collection(actor, collectionId, 'read', tx);
            const [clock] = await tx.$queryRaw<
              { now: Date }[]
            >`SELECT clock_timestamp() AS now`;
            const now = clock.now;
            if (expires <= now.getTime() || response.destroyed || this.stopping)
              throw new HttpException({ code: 'stream_unavailable' }, 503);
            const busy = { status: { in: live }, leaseUntil: { gt: now } };
            const simultaneous = await tx.streamExecution.count({
              where: busy,
            });
            if (
              simultaneous >= streamLimits.global ||
              (await tx.streamExecution.count({
                where: { ...busy, userId: actor.id },
              }))
            )
              throw new HttpException({ code: 'stream_capacity' }, 429);
            const recent = await tx.streamExecution.count({
              where: {
                userId: actor.id,
                createdAt: { gte: new Date(now.getTime() - 86_400_000) },
              },
            });
            if (recent >= 100)
              throw new HttpException({ code: 'stream_history_limit' }, 429);
            return (
              await tx.streamExecution.create({
                data: {
                  ...this.scope(actor, collectionId, requestKey),
                  mode,
                  status: 'running',
                  leaseUntil: new Date(
                    now.getTime() + streamLimits.deadlineMs + 1000,
                  ),
                },
                select: { id: true },
              })
            ).id;
          },
          { timeout: 5000, maxWait: 2000 },
        )
        .catch((error: unknown) => {
          if (
            error instanceof Prisma.PrismaClientKnownRequestError &&
            error.code === 'P2002'
          )
            throw new ConflictException({ code: 'execution_exists' });
          throw error;
        });
      peer = {
        id,
        streamId: randomUUID(),
        collectionId,
        actor,
        expires,
        controller: new AbortController(),
        response,
        nextBeat: Date.now() + streamLimits.heartbeatMs,
        nextCheck: Date.now() + streamLimits.recheckMs,
        writing: false,
        finished: false,
        publishing: false,
        bytesSent: 0,
      };
      this.active.set(id, peer);
    } finally {
      this.pendingUsers.delete(actor.id);
    }
    peer.task = observed('sse.execution', () => this.run(peer, work));
    await peer.task;
  }

  private async authorized(peer: Active, allowCancellation = false) {
    if (!allowCancellation) peer.controller.signal.throwIfAborted();
    try {
      if (peer.expires <= Date.now()) throw new Error('expired');
      const timeout = AbortSignal.timeout(2000);
      await untilAbort(
        this.access.collection(peer.actor, peer.collectionId, 'read'),
        allowCancellation
          ? timeout
          : AbortSignal.any([timeout, peer.controller.signal]),
      );

      if (peer.expires <= Date.now()) throw new Error('expired');
    } catch (error) {
      if (!peer.controller.signal.aborted)
        peer.controller.abort('denied' satisfies Stop);
      throw error;
    }
    if (!allowCancellation) peer.controller.signal.throwIfAborted();
  }

  private async write(peer: Active, event: StreamEvent, terminal = false) {
    if (peer.response.destroyed || peer.response.writableEnded)
      throw new Error('transport_closed');
    if (peer.writing) throw new Error('write_overlap');
    const frame = encodeEvent(event, peer.id, peer.streamId, randomUUID());
    const bytes = Buffer.byteLength(frame);
    if (peer.bytesSent + bytes > streamLimits.queueBytes)
      throw new Error('sse_total_limit');
    peer.bytesSent += bytes;
    peer.writing = true;
    try {
      if (peer.response.writableLength + bytes > streamLimits.queueBytes) {
        peer.controller.abort('slow_client' satisfies Stop);
        throw new Error('slow_client');
      }
      if (!peer.response.write(frame)) {
        const timeout = AbortSignal.timeout(streamLimits.drainMs);
        const signal = terminal
          ? timeout
          : AbortSignal.any([timeout, peer.controller.signal]);
        try {
          await once(peer.response, 'drain', { signal });
        } catch (error) {
          peer.controller.abort('slow_client' satisfies Stop);
          throw error;
        }
      }
      peer.nextBeat = Date.now() + streamLimits.heartbeatMs;
    } finally {
      peer.writing = false;
    }
  }

  private async run(peer: Active, work: StreamWork) {
    const { response, controller, id } = peer;
    const disconnect = () => {
      if (!peer.finished) controller.abort('interrupted' satisfies Stop);
    };
    const deadline = setTimeout(
      () => controller.abort('timeout' satisfies Stop),
      streamLimits.deadlineMs,
    ).unref();
    response.once('close', disconnect);
    response.once('error', disconnect);
    let terminal: StreamEvent | null = null;
    try {
      if (response.destroyed) disconnect();
      await this.authorized(peer);
      response.status(200).set({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, no-transform',
        'X-Accel-Buffering': 'no',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      response.flushHeaders();
      await this.write(peer, { type: 'started' });
      const { result, deltas } = await untilAbort(
        work(controller.signal),
        controller.signal,
      );
      peer.publishing = true;
      await peer.writingBeat;
      await this.authorized(peer);
      // Validate the complete terminal frame before storing a successful result.
      encodeEvent(
        { type: 'completed', result },
        id,
        peer.streamId,
        randomUUID(),
      );
      if (result.mode === 'generation') {
        if (deltas?.length) {
          for (const fragment of deltas) {
            await this.authorized(peer);
            await this.write(peer, {
              type: 'provider_delta',
              jsonFragment: fragment,
            });
          }
        }
        await this.authorized(peer);
        await this.write(peer, { type: 'usage', usage: result.usage });
      }
      await this.authorized(peer);
      const saved = await this.prisma.db.streamExecution.updateMany({
        where: { id, status: 'running' },
        data: { status: 'completed', result },
      });
      if (!saved.count) throw new Error('execution_changed');
      terminal = { type: 'completed', result };
    } catch {
      peer.publishing = true;
      if (
        !controller.signal.aborted &&
        (await this.prisma.db.streamExecution
          .count({ where: { id, status: 'cancel_requested' } })
          .catch(() => 0))
      )
        controller.abort('cancelled' satisfies Stop);
      const reason: unknown = controller.signal.reason;
      const status =
        reason === 'cancelled'
          ? 'cancelled'
          : reason === 'interrupted' || reason === 'denied'
            ? 'interrupted'
            : 'failed';
      const code =
        reason === 'timeout'
          ? 'timeout'
          : status === 'interrupted'
            ? 'interrupted'
            : 'execution_failed';
      const saved = await this.prisma.db.streamExecution
        .updateMany({
          where: { id, status: { in: live } },
          data: { status, errorCode: status === 'cancelled' ? null : code },
        })
        .catch(() => null);
      if (saved?.count && reason !== 'denied' && reason !== 'slow_client')
        terminal =
          status === 'cancelled'
            ? { type: 'cancelled' }
            : { type: 'error', code };
    } finally {
      peer.finished = true;
      clearTimeout(deadline);
      try {
        await peer.writingBeat;
        if (terminal && !response.destroyed) {
          await this.authorized(peer, true);
          if (response.headersSent) await this.write(peer, terminal, true);
          else response.status(503).json({ code: 'stream_unavailable' });
        }
      } catch {
        /* Authorization loss or a disconnected client must receive no final data. */
      }
      if (controller.signal.reason === 'slow_client' && !response.destroyed)
        response.destroy();
      if (!response.writableEnded && !response.destroyed) {
        if (response.headersSent) response.end();
        else response.status(503).json({ code: 'stream_unavailable' });
      }
      response.off('close', disconnect);
      response.off('error', disconnect);
      this.active.delete(id);
    }
  }

  private async sweep() {
    if (this.sweepRunning || this.stopping) return;
    this.sweepRunning = true;
    try {
      const now = Date.now();
      for (const peer of this.active.values()) {
        if (
          peer.finished ||
          peer.controller.signal.aborted ||
          !peer.response.headersSent
        )
          continue;
        if (now >= peer.nextCheck || now >= peer.expires) {
          try {
            await this.authorized(peer);
          } catch {
            peer.controller.abort('denied' satisfies Stop);
            continue;
          }
          peer.nextCheck = now + streamLimits.recheckMs;
        }
        if (
          now >= peer.nextBeat &&
          !peer.publishing &&
          !peer.writing &&
          !peer.finished &&
          peer.response.writableNeedDrain === false
        ) {
          peer.writingBeat = this.write(peer, { type: 'heartbeat' })
            .catch(() => peer.controller.abort('slow_client' satisfies Stop))
            .finally(() => {
              peer.writingBeat = undefined;
            });
        }
      }
      if (now >= this.cleanupAt && process.env.DATABASE_URL) {
        this.cleanupAt = now + 3600_000;
        const cutoff = new Date(now - 7 * 86_400_000);
        await this.prisma.db
          .$executeRaw`DELETE FROM stream_executions WHERE id IN (
          SELECT id FROM stream_executions WHERE "updatedAt"<${cutoff} AND "leaseUntil"<${cutoff}
          ORDER BY "updatedAt" LIMIT 128)`;
      }
    } catch {
      /* Stream-level authorization and lease expiry remain fail-closed. */
    } finally {
      this.sweepRunning = false;
    }
  }
}
