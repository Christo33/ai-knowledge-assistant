import { invalidate } from '../realtime/events';
import {
  budgetReservation,
  estimate,
  providerModel,
  reportedUsage,
} from '../observability/finance';
import { correlationId, Observed, observed } from '../observability/telemetry';
import {
  HttpException,
  Injectable,
  OnModuleInit,
  OnModuleDestroy,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { AccessService } from '../auth/access.service';
import { AuthService, Identity } from '../auth/auth.service';
import { PrismaService } from '../prisma.service';
import { hasCredential } from './content';

type Kind = 'inference' | 'embedding' | 'research' | 'mcp';
type Provider = 'gemini' | 'groq' | 'tavily' | 'mcp';
type State = 'attempted' | 'completed' | 'released' | 'uncertain';
export interface SecurityScope {
  id: string;
  actor: Identity | { id: string };
  collectionId?: string;
  allowCollection: boolean;
  publicQuery?: string;
  service: SecurityService;
}
export const securityContext = new AsyncLocalStorage<SecurityScope>();

export class SecurityFault extends HttpException {
  constructor(
    readonly code:
      | 'monetary_budget'
      | 'security_quota'
      | 'outbound_policy'
      | 'security_storage'
      | 'credential_payload',
  ) {
    super(
      { code },
      ['security_quota', 'monetary_budget'].includes(code)
        ? 429
        : code === 'security_storage'
          ? 503
          : 403,
    );
  }
}

const day = 86_400_000;
const minute = 60_000;
type Counter = [key: string, limit: number, windowMs: number];

function destination(kind: Kind, raw: string) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SecurityFault('outbound_policy');
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    (url.search &&
      !(
        kind === 'inference' &&
        url.origin === 'https://generativelanguage.googleapis.com' &&
        url.pathname.endsWith(':streamGenerateContent') &&
        url.search === '?alt=sse'
      )) ||
    url.hash ||
    url.href !== raw ||
    url.href.length > 512
  )
    throw new SecurityFault('outbound_policy');
  if (kind === 'mcp') return { provider: 'mcp' as const, key: url.href };
  if (kind === 'research' && url.href === 'https://api.tavily.com/search')
    return { provider: 'tavily' as const, key: url.origin };
  if (
    kind === 'inference' &&
    url.href === 'https://api.groq.com/openai/v1/chat/completions'
  )
    return { provider: 'groq' as const, key: url.origin };
  if (
    url.origin === 'https://generativelanguage.googleapis.com' &&
    /^\/v1beta\/models\/[a-z0-9_.-]{1,128}:[A-Za-z]+$/i.test(url.pathname)
  ) {
    const method = url.pathname.split(':').at(-1);
    if (
      (kind === 'embedding' &&
        ['embedContent', 'batchEmbedContents'].includes(method ?? '')) ||
      (kind === 'inference' &&
        (['generateContent', 'countTokens'].includes(method ?? '') ||
          (method === 'streamGenerateContent' && url.search === '?alt=sse')))
    )
      return { provider: 'gemini' as const, key: url.origin };
  }
  throw new SecurityFault('outbound_policy');
}

const receipts = new WeakMap<
  Response,
  { service: SecurityService; id: string }
>();
export async function reconcileProviderUsage(
  response: Response,
  value: unknown,
) {
  const receipt = receipts.get(response);
  if (receipt) await receipt.service.usage(receipt.id, value);
}

export async function settleProviderStream(
  response: Response,
  completed: boolean,
  usage?: unknown,
) {
  const receipt = receipts.get(response);
  if (!receipt) return;
  receipts.delete(response);
  const changed = await receipt.service.transition(
    receipt.id,
    completed ? 'completed' : 'uncertain',
  );
  if (changed && completed && usage !== undefined)
    await receipt.service.usage(receipt.id, usage);
}

@Injectable()
export class SecurityService implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private maintenance?: Promise<void>;

  onModuleInit() {
    if (!process.env.DATABASE_URL) return;
    this.timer = setInterval(() => {
      this.maintenance ??= this.cleanup()
        .catch(() => undefined)
        .finally(() => {
          this.maintenance = undefined;
        });
    }, 3_600_000).unref();
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    await this.maintenance;
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly auth: AuthService,
  ) {}
  private get db() {
    return this.prisma.db;
  }

  scoped(
    actor: Identity,
    collectionId?: string,
    allowCollection = false,
    publicQuery?: string,
  ): SecurityScope {
    return {
      id: correlationId() ?? randomUUID(),
      actor,
      collectionId,
      allowCollection,
      publicQuery,
      service: this,
    };
  }

  async embeddingJob<T>(collectionId: string, work: () => Promise<T>) {
    const policy = await this.db.securityPolicy.findUnique({
      where: {
        scope_kind_destination: {
          scope: collectionId,
          kind: 'embedding',
          destination: 'https://generativelanguage.googleapis.com',
        },
      },
    });
    if (
      !policy?.enabled ||
      !policy.ownerId ||
      policy.classification !== 'collection'
    )
      throw new SecurityFault('outbound_policy');
    return securityContext.run(
      {
        id: randomUUID(),
        actor: { id: policy.ownerId },
        collectionId,
        allowCollection: true,
        service: this,
      },
      work,
    );
  }

  async audit(
    code:
      | 'suspicious_input'
      | 'suspicious_evidence'
      | 'outbound_denied'
      | 'credential_blocked',
    scope = securityContext.getStore(),
  ) {
    if (!scope) return;
    await this.charge(
      [
        ['audit:user:' + scope.actor.id, 50, day],
        ['audit:global', 1000, day],
      ],
      (tx) =>
        tx.securityAudit.create({
          data: {
            code,
            requestId: scope.id,
            userId: scope.actor.id,
            collectionId: scope.collectionId,
          },
        }),
    ).catch(() => undefined);
  }

  @Observed('security')
  private async charge<T>(
    counters: Counter[],
    callback: (tx: Prisma.TransactionClient, now: Date) => Promise<T>,
  ) {
    try {
      return await this.db.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(150074)`;
          const [clock] = await tx.$queryRaw<
            { now: Date }[]
          >`SELECT clock_timestamp() AS now`;
          const now = clock.now.getTime();
          for (const [prefix, limit, interval] of counters) {
            const window = Math.floor(now / interval);
            const key = prefix + ':' + window;
            const updated = await tx.$executeRaw`
            INSERT INTO security_counters ("key","count","expiresAt") VALUES (${key},1,${new Date((window + 1) * interval)})
            ON CONFLICT ("key") DO UPDATE SET "count"=security_counters."count"+1
            WHERE security_counters."count"<${limit}`;
            if (!updated) throw new SecurityFault('security_quota');
          }
          return callback(tx, clock.now);
        },
        { timeout: 5000, maxWait: 2000 },
      );
    } catch (error) {
      if (error instanceof SecurityFault) throw error;
      throw new SecurityFault('security_storage');
    }
  }

  async admit(scope: SecurityScope) {
    const counters: Counter[] = [
      ['admit:user:min:' + scope.actor.id, 5, minute],
      ['admit:user:day:' + scope.actor.id, 50, day],
      ['admit:global', 1000, day],
    ];
    if (scope.collectionId)
      counters.push(['admit:collection:' + scope.collectionId, 100, day]);
    await this.charge(counters, async () => undefined);
  }

  @Observed('budget')
  async reserve(
    scope: SecurityScope,
    provider: Provider,
    kind: Kind,
    model?: string,
    outputLimit?: number,
  ) {
    const counters: Counter[] = [
      ['send:global', 400, day],
      ['send:provider:' + provider, 100, day],
      ['send:user:min:' + scope.actor.id, 5, minute],
      ['send:user:day:' + scope.actor.id, 50, day],
    ];
    if (scope.collectionId)
      counters.push(['send:collection:' + scope.collectionId, 100, day]);
    if (kind === 'research')
      counters.push(['send:research:' + scope.actor.id, 25, day]);
    try {
      const { row, collectionWarning } = await this.charge(
        counters,
        async (tx, now) => {
          const budget = await budgetReservation(
            tx,
            {
              collectionId: scope.collectionId,
              provider,
              kind,
              model,
              outputLimit,
            },
            now,
          );
          if (!budget) throw new SecurityFault('monetary_budget');
          const { collectionWarning, ...cost } = budget;
          const row = await tx.securityReservation.create({
            data: {
              ...cost,
              status: 'reserved',
              provider,
              model,
              requestId: scope.id,
              userId: scope.actor.id,
              collectionId: scope.collectionId,
            },
          });
          return { row, collectionWarning };
        },
      );
      if (scope.collectionId) {
        if (collectionWarning)
          invalidate({
            resource: 'budget',
            resourceId: scope.collectionId,
            collectionId: scope.collectionId,
          });
        if ('sessionId' in scope.actor)
          invalidate({
            resource: 'usage',
            committed: true,
            resourceId: row.id,
            collectionId: scope.collectionId,
            owner: scope.actor.id,
            sessionId: scope.actor.sessionId,
          });
      }
      return row;
    } catch (error) {
      if (
        error instanceof SecurityFault &&
        error.code === 'monetary_budget' &&
        scope.collectionId &&
        'sessionId' in scope.actor
      )
        invalidate({
          resource: 'usage',
          outcome: 'denied',
          resourceId: scope.id,
          collectionId: scope.collectionId,
          owner: scope.actor.id,
          sessionId: scope.actor.sessionId,
        });
      throw error;
    }
  }

  async transition(id: string, to: State) {
    const from = ['attempted', 'released'].includes(to)
      ? 'reserved'
      : 'attempted';
    const row = await this.db.securityReservation.updateMany({
      where: { id, status: from },
      data: { status: to },
    });
    return row.count === 1;
  }

  @Observed('budget')
  async usage(id: string, value: unknown) {
    const row = await this.db.securityReservation.findUnique({ where: { id } });
    if (!row || row.status !== 'completed' || row.usageSource) return;
    const data = reportedUsage(row.provider, value);
    if (!Object.values(data).some((metric) => metric !== undefined)) return;
    const price = row.priceId
      ? await this.db.providerPrice.findUnique({ where: { id: row.priceId } })
      : null;
    const estimatedCost =
      price &&
      data.inputTokens !== undefined &&
      data.outputTokens !== undefined &&
      (data.totalTokens === undefined ||
        data.totalTokens === data.inputTokens + data.outputTokens) &&
      (data.reasoningTokens === undefined ||
        data.reasoningTokens <= data.outputTokens) &&
      (data.cachedTokens === undefined || data.cachedTokens <= data.inputTokens)
        ? estimate(price, data.inputTokens, data.outputTokens)
        : undefined;
    await this.db.securityReservation.updateMany({
      where: { id, status: 'completed', usageSource: null },
      data: {
        ...data,
        estimatedCost,
        usageSource:
          row.provider === 'groq' ? 'groq_usage' : 'gemini_usage_metadata',
      },
    });
  }

  async authorize(
    scope: SecurityScope | undefined,
    kind: Kind,
    url: string,
    body?: string,
  ) {
    const target = destination(kind, url);
    if (!scope || process.env.AI_EXTERNAL_FREE_VERIFIED !== 'true')
      throw new SecurityFault('outbound_policy');
    if (!body || Buffer.byteLength(body) > 256 * 1024 || hasCredential(body))
      throw new SecurityFault('credential_payload');
    if (scope.collectionId && 'sessionId' in scope.actor)
      await this.access.collection(scope.actor, scope.collectionId, 'read');
    else if ('sessionId' in scope.actor)
      await this.auth.current(scope.actor.id, scope.actor.sessionId);
    else if (!('sessionId' in scope.actor)) {
      if (
        kind !== 'embedding' ||
        !scope.collectionId ||
        !(await this.db.collectionMembership.findFirst({
          where: {
            collectionId: scope.collectionId,
            userId: scope.actor.id,
            role: 'admin',
            user: { disabledAt: null },
          },
          select: { userId: true },
        }))
      )
        throw new SecurityFault('outbound_policy');
    }
    const policy = await this.db.securityPolicy
      .findUnique({
        where: {
          scope_kind_destination: {
            scope: scope.collectionId ?? 'global',
            kind,
            destination: target.key,
          },
        },
      })
      .catch(() => {
        throw new SecurityFault('security_storage');
      });
    if (!('sessionId' in scope.actor) && policy?.ownerId !== scope.actor.id)
      throw new SecurityFault('outbound_policy');
    const privateContent =
      scope.collectionId && (kind === 'inference' || kind === 'embedding');
    if (
      !policy?.enabled ||
      (privateContent
        ? policy.classification !== 'collection' || !scope.allowCollection
        : policy.classification !== 'public')
    )
      throw new SecurityFault('outbound_policy');
    if (kind === 'research') {
      const packet = JSON.parse(body) as { query?: string };
      if (
        !scope.publicQuery ||
        packet.query !== scope.publicQuery ||
        /\b[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\b/i.test(
          packet.query,
        )
      )
        throw new SecurityFault('outbound_policy');
    }
    if (
      kind === 'mcp' &&
      /\b[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\b/i.test(body)
    )
      throw new SecurityFault('outbound_policy');
    return target.provider;
  }

  fetch(
    kind: Kind,
    send: typeof fetch = fetch,
    deferCompletion = false,
  ): typeof fetch {
    return (input, init) =>
      observed('provider', async () => {
        const scope = securityContext.getStore();
        if (init?.method !== 'POST') throw new SecurityFault('outbound_policy');
        let provider: Provider;
        try {
          provider = await this.authorize(
            scope,
            kind,
            String(input),
            typeof init?.body === 'string' ? init.body : undefined,
          );
        } catch (error) {
          await this.audit(
            error instanceof SecurityFault &&
              error.code === 'credential_payload'
              ? 'credential_blocked'
              : 'outbound_denied',
            scope,
          );
          throw error;
        }
        if (!scope) throw new SecurityFault('outbound_policy');
        let model: string | undefined;
        let outputLimit: number | undefined;
        try {
          model = providerModel(provider, String(input), String(init?.body));
          if (provider === 'groq')
            outputLimit = (
              JSON.parse(String(init?.body)) as {
                max_completion_tokens?: number;
              }
            ).max_completion_tokens;
        } catch {
          throw new SecurityFault('outbound_policy');
        }
        const row = await this.reserve(
          scope,
          provider,
          kind,
          model,
          outputLimit,
        );
        if (init?.signal?.aborted) {
          await this.transition(row.id, 'released');
          init.signal.throwIfAborted();
        }
        if (!(await this.transition(row.id, 'attempted')))
          throw new SecurityFault('security_storage');
        try {
          const result = await send(input, { ...init, redirect: 'error' });
          if (!deferCompletion) await this.transition(row.id, 'completed');
          receipts.set(result, { service: this, id: row.id });
          return result;
        } catch (error) {
          await this.transition(row.id, 'uncertain').catch(() => undefined);
          throw error;
        }
      });
  }

  async cleanup() {
    const db = this.db;
    const [clock] = await db.$queryRaw<
      { now: Date }[]
    >`SELECT clock_timestamp() AS now`;
    const now = clock.now;
    const cutoff = new Date(now.getTime() - 30 * day);
    const abandoned = new Date(now.getTime() - 15 * minute);
    await db.$executeRaw`DELETE FROM security_counters WHERE key IN (
      SELECT key FROM security_counters WHERE "expiresAt"<${now} ORDER BY "expiresAt" LIMIT 128)`;
    await db.$executeRaw`UPDATE security_reservations SET status=CASE status WHEN 'attempted' THEN 'uncertain' ELSE 'released' END,
      "updatedAt"=${now} WHERE id IN (SELECT id FROM security_reservations WHERE status IN ('attempted','reserved')
      AND "updatedAt"<${abandoned} ORDER BY "updatedAt" LIMIT 128) AND status IN ('attempted','reserved')`;
    await db.$executeRaw`DELETE FROM security_reservations WHERE id IN (SELECT id FROM security_reservations
      WHERE status IN ('completed','released') AND "updatedAt"<${cutoff}
      AND (status='released' OR (("priceId" IS NULL OR "estimatedCost" IS NOT NULL) AND "updatedAt"<${new Date(now.getTime() - 90 * day)})) ORDER BY "updatedAt" LIMIT 128)`;
    await db.$executeRaw`DELETE FROM monetary_warnings WHERE (scope,period,"startsAt",threshold) IN (
      SELECT scope,period,"startsAt",threshold FROM monetary_warnings WHERE "createdAt"<${new Date(now.getTime() - 90 * day)}
      ORDER BY "createdAt" LIMIT 128)`;
    await db.$executeRaw`DELETE FROM security_audit WHERE id IN (SELECT id FROM security_audit
      WHERE "createdAt"<${cutoff} ORDER BY "createdAt" LIMIT 128)`;
  }
}
