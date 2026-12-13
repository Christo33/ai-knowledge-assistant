import { BeforeApplicationShutdown } from '@nestjs/common';
import {
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  WebSocketGateway,
} from '@nestjs/websockets';
import type { IncomingMessage } from 'node:http';
import type { TLSSocket } from 'node:tls';
import type { Namespace, Socket } from 'socket.io';
import { z } from 'zod';
import { AccessService } from '../auth/access.service';
import { AuthService, Identity } from '../auth/auth.service';
import { loopback } from '../collections/collections-api-key.guard';
import { observed, realtimeState } from '../observability/telemetry';
import { PrismaService } from '../prisma.service';
import { command, listenRealtime, Resource, RoutedEvent } from './events';

function limit(name: string, fallback: number, max: number) {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 && value <= max
    ? value
    : fallback;
}
const limits = {
  global: limit('REALTIME_CONNECTIONS', 50, 50),
  user: limit('REALTIME_USER_CONNECTIONS', 3, 5),
  session: limit('REALTIME_SESSION_CONNECTIONS', 2, 3),
  subscriptions: limit('REALTIME_SUBSCRIPTIONS', 10, 12),
  control: limit('REALTIME_CONTROLS_PER_MINUTE', 20, 40),
  revalidateMs: 1000 * limit('REALTIME_REVALIDATE_SECONDS', 30, 60),
};
const authPayload = z.strictObject({ token: z.string().min(20).max(2048) });
function permittedTransport(req: IncomingMessage) {
  const origin =
    process.env.AUTH_BROWSER_ORIGIN ??
    process.env.WEB_ORIGIN ??
    'http://localhost:4201';
  if (req.headers.origin !== origin) return false;
  try {
    const trusted = new URL(origin);
    if (trusted.origin !== origin) return false;
    if (trusted.protocol === 'https:') {
      return (
        (req.socket as TLSSocket).encrypted === true ||
        (process.env.REALTIME_TRUST_LOOPBACK_TLS_PROXY === 'true' &&
          loopback(req.socket.remoteAddress) &&
          req.headers['x-forwarded-proto'] === 'https')
      );
    }
    return (
      trusted.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(trusted.hostname) &&
      loopback(req.socket.remoteAddress) &&
      !req.headers.forwarded &&
      !req.headers['x-forwarded-for']
    );
  } catch {
    return false;
  }
}

interface Peer {
  socket: Socket;
  actor: Identity;
  expires: number;
  scopes: Map<string, { resource: Resource; collectionId: string }>;
  window: number;
  controls: number;
  checking: boolean;
  slow: number;
}

@WebSocketGateway({
  namespace: '/realtime',
  path: '/socket.io',
  maxHttpBufferSize: 8192,
  perMessageDeflate: false,
  connectTimeout: 5000,
  cors: {
    origin: (
      origin: string | undefined,
      done: (error: Error | null, allowed?: boolean) => void,
    ) =>
      done(
        null,
        origin ===
          (process.env.AUTH_BROWSER_ORIGIN ??
            process.env.WEB_ORIGIN ??
            'http://localhost:4201'),
      ),
  },
  allowRequest: (
    request: IncomingMessage,
    done: (error: string | null, allowed: boolean) => void,
  ) => done(null, permittedTransport(request)),
})
export class RealtimeGateway
  implements
    OnGatewayInit,
    OnGatewayConnection,
    OnGatewayDisconnect,
    BeforeApplicationShutdown
{
  private readonly peers = new Map<string, Peer>();
  private readonly queue: RoutedEvent[] = [];
  private namespace?: Namespace;
  private unsubscribe?: () => void;
  private timer?: NodeJS.Timeout;
  private draining = false;
  private sweeping = false;
  private handshakes = 0;
  private closed = false;

  constructor(
    private readonly auth: AuthService,
    private readonly access: AccessService,
    private readonly prisma: PrismaService,
  ) {}

  afterInit(namespace: Namespace) {
    this.namespace = namespace;
    namespace.server.engine.use(
      (req: IncomingMessage, _res: unknown, next: (error?: Error) => void) => {
        if (!permittedTransport(req) || (req.url?.length ?? 0) > 512)
          return next(new Error('transport_denied'));
        let query: URLSearchParams;
        try {
          query = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams;
        } catch {
          return next(new Error('transport_denied'));
        }
        if (
          [...query.keys()].some(
            (key) => !['EIO', 'transport', 'sid', 't', 'b64'].includes(key),
          )
        )
          return next(new Error('transport_denied'));
        const cap = limits.global + 8;
        if (!query.has('sid') && namespace.server.engine.clientsCount >= cap)
          return next(new Error('transport_busy'));
        next();
      },
    );
    namespace.use((socket, next) => {
      if (
        this.closed ||
        this.handshakes >= 4 ||
        this.peers.size >= limits.global
      )
        return next(new Error('connection_limit'));
      const parsed = authPayload.safeParse(socket.handshake.auth);
      socket.handshake.auth = {};
      if (!parsed.success) return next(new Error('authentication_required'));
      this.handshakes++;
      void observed('realtime.auth', () =>
        this.auth.identifyAccess('Bearer ' + parsed.data.token),
      )
        .then(
          ({ actor, expires }) => {
            if (
              this.closed ||
              this.peers.size >= limits.global ||
              [...this.peers.values()].filter(
                (peer) => peer.actor.id === actor.id,
              ).length >= limits.user ||
              [...this.peers.values()].filter(
                (peer) => peer.actor.sessionId === actor.sessionId,
              ).length >= limits.session
            ) {
              next(new Error('connection_limit'));
              return;
            }
            this.peers.set(socket.id, {
              socket,
              actor,
              expires,
              scopes: new Map(),
              window: Date.now(),
              controls: 0,
              checking: false,
              slow: 0,
            });
            socket.conn.once('close', () => this.peers.delete(socket.id));
            next();
          },
          () => next(new Error('authentication_required')),
        )
        .finally(() => this.handshakes--);
    });
    this.unsubscribe = listenRealtime((routed) => this.enqueue(routed));
    this.timer = setInterval(
      () => void this.sweep(),
      Math.min(limits.revalidateMs, 1000),
    ).unref();
  }

  private nextSweep = 0;
  private async sweep() {
    for (const peer of this.peers.values())
      if (peer.expires <= Date.now()) peer.socket.disconnect(true);
    if (this.sweeping || Date.now() < this.nextSweep) return;
    this.sweeping = true;
    this.nextSweep = Date.now() + limits.revalidateMs;
    try {
      for (const peer of this.peers.values()) await this.fresh(peer);
    } finally {
      this.sweeping = false;
    }
  }

  handleConnection(socket: Socket) {
    const peer = this.peers.get(socket.id);
    if (!peer) return socket.disconnect(true);
    realtimeState('connected', this.peers.size);
    socket.use(([event], next) => {
      if (Date.now() - peer.window >= 60_000) {
        peer.window = Date.now();
        peer.controls = 0;
      }
      if (event !== 'control' || ++peer.controls > limits.control) {
        socket.disconnect(true);
        return;
      }
      next();
    });
    socket.on('control', (input: unknown, ack: unknown) => {
      if (typeof ack !== 'function') return;
      if (peer.checking) {
        ack({ ok: false, code: 'busy' });
        return;
      }
      peer.checking = true;
      void observed('realtime.control', () => this.control(peer, input))
        .then(ack as (reply: unknown) => void, () =>
          ack({ ok: false, code: 'denied' }),
        )
        .finally(() => {
          peer.checking = false;
        });
    });
    socket.on('error', () => socket.disconnect(true));
  }

  handleDisconnect(socket: Socket) {
    this.peers.delete(socket.id);
    realtimeState('disconnected', this.peers.size);
  }

  private async fresh(peer: Peer) {
    try {
      if (this.closed || !peer.socket.connected || peer.expires <= Date.now())
        throw Error('denied');
      await this.auth.current(peer.actor.id, peer.actor.sessionId);
      if (peer.expires <= Date.now() || !peer.socket.connected)
        throw Error('denied');
      return true;
    } catch {
      peer.socket.disconnect(true);
      return false;
    }
  }

  private async accessScope(
    peer: Peer,
    scope: { resource: Resource; collectionId: string },
  ) {
    const permission = ['budget', 'evaluation'].includes(scope.resource)
      ? 'manage'
      : 'read';
    if (scope.resource === 'approval') {
      try {
        await this.access.collection(peer.actor, scope.collectionId, 'approve');
        return;
      } catch {
        await this.access.collection(peer.actor, scope.collectionId, 'propose');
        return;
      }
    }
    await this.access.collection(peer.actor, scope.collectionId, permission);
  }

  private async control(peer: Peer, input: unknown) {
    const parsed = command.safeParse(input);
    if (!parsed.success) return { ok: false, code: 'invalid_control' };
    if (!(await this.fresh(peer))) return { ok: false, code: 'denied' };
    const { action, scope } = parsed.data;
    const key = scope.resource + ':' + scope.collectionId;
    if (action === 'unsubscribe') {
      peer.scopes.delete(key);
      return { ok: true };
    }
    try {
      await this.accessScope(peer, scope);
    } catch {
      return { ok: false, code: 'denied' };
    }
    if (!peer.socket.connected) return { ok: false, code: 'denied' };
    if (action === 'sync')
      return peer.scopes.has(key)
        ? { ok: true, resync: true }
        : { ok: false, code: 'denied' };
    if (!peer.scopes.has(key) && peer.scopes.size >= limits.subscriptions)
      return { ok: false, code: 'subscription_limit' };
    peer.scopes.set(key, scope);
    return { ok: true, resync: true };
  }

  private enqueue(routed: RoutedEvent) {
    if (this.closed || !this.peers.size) return;
    if (this.queue.length >= 64) {
      this.queue.length = 0;
      realtimeState('overflow', this.peers.size);
      for (const peer of this.peers.values())
        this.deliver(peer, 'resync_required');
      return;
    }
    this.queue.push(routed);
    if (!this.draining) {
      this.draining = true;
      setImmediate(() => void this.drain());
    }
  }

  private deliver(
    peer: Peer,
    event: 'change' | 'resync_required',
    payload?: RoutedEvent['event'],
  ) {
    if (!peer.socket.connected) return;
    if (!peer.socket.conn.transport.writable) {
      if (++peer.slow >= 2) peer.socket.conn.close(true);
      else
        peer.socket.conn.once('drain', () => {
          if (peer.socket.connected)
            peer.socket.volatile.emit('resync_required');
        });
      return;
    }
    peer.slow = 0;
    peer.socket.volatile.emit(event, payload);
  }

  private async drain() {
    try {
      while (!this.closed && this.queue.length) {
        const routed = this.queue.shift()!;
        const key = routed.event.resource + ':' + routed.event.collectionId;
        for (const peer of this.peers.values()) {
          const scope = peer.scopes.get(key);
          if (
            !scope ||
            (routed.owner && peer.actor.id !== routed.owner) ||
            (routed.sessionId && peer.actor.sessionId !== routed.sessionId)
          )
            continue;
          await observed('realtime.delivery', async () => {
            if (!(await this.fresh(peer))) return;
            try {
              await this.accessScope(peer, scope);
              if (scope.resource === 'approval') {
                const row = await this.prisma.db.ticketApproval.findFirst({
                  where: {
                    id: routed.event.resourceId,
                    collectionId: scope.collectionId,
                  },
                  select: {
                    proposerUserId: true,
                    proposerAuthSessionId: true,
                    waiting: true,
                  },
                });
                if (!row) return;
                if (row.proposerUserId !== peer.actor.id) {
                  if (!row.waiting || !row.proposerUserId) return;
                  await this.access.collection(
                    peer.actor,
                    scope.collectionId,
                    'approve',
                  );
                } else if (row.proposerAuthSessionId !== peer.actor.sessionId)
                  return;
              }
            } catch {
              peer.scopes.delete(key);
              return;
            }
            if (peer.scopes.has(key) && peer.expires > Date.now())
              this.deliver(peer, 'change', routed.event);
          });
        }
      }
    } finally {
      this.draining = false;
    }
  }

  beforeApplicationShutdown() {
    this.closed = true;
    clearInterval(this.timer);
    this.unsubscribe?.();
    this.queue.length = 0;
    this.namespace?.disconnectSockets(true);
    this.namespace?.server.engine.close();
    this.peers.clear();
  }
}
