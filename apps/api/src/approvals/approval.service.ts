import { invalidate } from '../realtime/events';
import { Observed } from '../observability/telemetry';
import { AccessService, actorOf } from '../auth/access.service';
import { AuthService, Identity } from '../auth/auth.service';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  OnModuleDestroy,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { AsyncLocalStorageProviderSingleton } from '@langchain/core/singletons';
import {
  Command,
  END,
  interrupt,
  START,
  StateGraph,
  StateSchema,
} from '@langchain/langgraph';
import { MemorySession, Prisma, TicketApproval } from '@prisma/client';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { CheckpointStore, checkpointScope } from '../memory/checkpoint.store';
import { MemoryService } from '../memory/memory.service';
import { PrismaService } from '../prisma.service';
import { WorkflowService } from '../workflows/workflow.service';
import {
  binding,
  legalTransition,
  proposal,
  ticketWrites,
} from './ticket-proposal';

const ttl = 600_000;
const live = ['pending', 'approved'];
const conflict = (code: string) => new ConflictException({ code });
const submission = z.strictObject({ idempotencyKey: z.uuid(), proposal });
const state = new StateSchema({
  approvalId: z.uuid(),
  status: z.string().optional(),
});
interface Principal {
  id: string;
  collectionId: string;
  sessionHash: string;
}
export const localPrincipals = new WeakMap<object, Principal>();
interface Scope {
  principal: Principal;
  session: MemorySession;
  conversationId: string;
  request: object;
  token: string;
  actor?: Identity;
}

type Decision = 'approve' | 'reject' | 'revoke';
const decisions = {
  approve: 'approved',
  reject: 'rejected',
  revoke: 'revoked',
} as const;

function audit(row: TicketApproval, event: string, outcome: string) {
  return {
    approvalId: row.id,
    executionId: row.executionId,
    collectionId: row.collectionId,
    sessionId: row.sessionId,
    principalId: row.principalId,
    tool: row.tool,
    event,
    outcome,
  };
}

function response(row: TicketApproval) {
  return {
    id: row.id,
    executionId: row.executionId,
    tool: row.tool,
    schemaVersion: row.schemaVersion,
    arguments: row.arguments,
    argumentsHash: row.argumentsHash,
    targetVersion: row.targetVersion,
    status: row.status,
    workflowStatus: row.graphDone
      ? 'finished'
      : !row.waiting
        ? 'preparing'
        : row.status === 'pending'
          ? 'waiting_for_approval'
          : row.proposerUserId
            ? 'decision_recorded_execution_disabled'
            : row.status === 'executed'
              ? 'reconciliation_required'
              : 'ready_to_resume',
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    receipt: row.receipt,
  };
}

@Injectable()
export class ApprovalService implements OnModuleDestroy {
  private readonly trusted = new AsyncLocalStorage<{
    scope: Scope;
    row: TicketApproval;
    resume: boolean;
  }>();
  private readonly graph: ReturnType<ApprovalService['compile']>;
  private closing = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly memory: MemoryService,
    private readonly checkpoints: CheckpointStore,
    private readonly workflows: WorkflowService,
    private readonly access: AccessService,
    private readonly auth: AuthService,
  ) {
    this.graph = this.compile();
  }

  onModuleDestroy() {
    this.closing = true;
  }

  private get db() {
    return this.prisma.db;
  }

  private async scope(
    request: object,
    token: string,
    conversationId: string,
    authenticated = false,
  ): Promise<Scope> {
    const actor = authenticated ? actorOf(request) : undefined;
    const principal = localPrincipals.get(request);
    if ((!actor && !principal) || this.closing)
      throw new UnauthorizedException();
    const session = await this.memory.session(request, token);
    if (actor) {
      if (session.userId !== actor.id) throw new UnauthorizedException();
      await this.access.collection(actor, session.collectionId, 'propose');
    } else if (
      !principal ||
      session.userId ||
      session.collectionId !== principal.collectionId ||
      session.tokenHash !== principal.sessionHash
    )
      throw new UnauthorizedException();
    await this.memory.requireConversation(session, conversationId);
    return {
      principal: actor
        ? {
            id: actor.id,
            collectionId: session.collectionId,
            sessionHash: session.tokenHash,
          }
        : principal!,
      session,
      conversationId,
      request,
      token,
      actor,
    };
  }

  private owner(scope: Scope) {
    return {
      conversationId: scope.conversationId,
      collectionId: scope.session.collectionId,
      sessionId: scope.session.id,
      principalId: scope.principal.id,
      proposerUserId: scope.actor?.id ?? null,
    };
  }

  private async row(scope: Scope, id: string) {
    const row = await this.db.ticketApproval.findFirst({
      where: { id, ...this.owner(scope) },
    });
    if (!row) throw new NotFoundException();
    return row;
  }

  async list(
    request: object,
    token: string,
    conversationId: string,
    offset: number,
    authenticated = false,
  ) {
    const scope = await this.scope(
      request,
      token,
      conversationId,
      authenticated,
    );
    const rows = await this.db.ticketApproval.findMany({
      where: {
        ...this.owner(scope),
        waiting: true,
        proposerAuthSessionId: scope.actor?.sessionId,
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: offset,
      take: 20,
    });
    return rows.map((row) => response(this.visibleStatus(row)));
  }

  async get(
    request: object,
    token: string,
    conversationId: string,
    id: string,
  ) {
    const scope = await this.scope(request, token, conversationId);
    const row = await this.row(scope, id);
    if (!row.waiting) throw new NotFoundException();
    return response(this.visibleStatus(row));
  }

  async ticket(
    request: object,
    token: string,
    conversationId: string,
    id: string,
  ) {
    const scope = await this.scope(request, token, conversationId);
    const ticket = await this.db.supportTicket.findFirst({
      where: { id, collectionId: scope.session.collectionId },
      select: {
        id: true,
        number: true,
        version: true,
        status: true,
        priority: true,
        title: true,
      },
    });
    if (!ticket) throw new NotFoundException();
    return ticket;
  }

  private visibleStatus(row: TicketApproval) {
    return live.includes(row.status) && row.expiresAt <= new Date()
      ? { ...row, status: 'expired' }
      : row;
  }

  async propose(
    request: object,
    token: string,
    conversationId: string,
    body: unknown,
    authenticated = false,
  ) {
    const parsed = submission.safeParse(body);
    if (!parsed.success)
      throw new BadRequestException({ code: 'invalid_proposal' });
    const { idempotencyKey, proposal: input } = parsed.data;
    const argumentsHash = binding(input);
    if (Buffer.byteLength(JSON.stringify(input)) > 7600)
      throw new BadRequestException({ code: 'proposal_too_large' });
    await this.scope(request, token, conversationId, authenticated);
    return this.memory.withConversationLock(conversationId, async () => {
      const scope = await this.scope(
        request,
        token,
        conversationId,
        authenticated,
      );
      const existing = await this.db.ticketApproval.findFirst({
        where: { ...this.owner(scope), idempotencyKey },
      });
      if (existing) {
        if (existing.argumentsHash !== argumentsHash)
          throw conflict('idempotency_mismatch');
        if (existing.waiting || !live.includes(existing.status))
          return response(this.visibleStatus(existing));
        return this.runGraph(scope, existing, false);
      }
      const row = await this.db.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(130062)`;
          if (scope.actor) {
            await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(140068)`;
            await this.access.collection(
              scope.actor,
              scope.session.collectionId,
              'propose',
              tx,
            );
          }
          const now = new Date();
          if (
            (await tx.ticketApproval.count()) >= 128 ||
            (await tx.ticketApprovalAudit.count()) >= 4096
          )
            throw conflict('approval_storage_quota');
          if (
            (await tx.ticketApproval.count({
              where: {
                sessionId: scope.session.id,
                status: { in: live },
                expiresAt: { gt: now },
              },
            })) >= 5
          )
            throw conflict('pending_approval_quota');
          let targetId: string | undefined;
          let targetVersion: number | undefined;
          if (input.tool === 'update_ticket') {
            const { ticketId, version, ...changes } = input.arguments;
            if (!Object.keys(changes).length)
              throw new BadRequestException({ code: 'empty_ticket_update' });
            const target = await tx.supportTicket.findFirst({
              where: { id: ticketId, collectionId: scope.session.collectionId },
            });
            if (!target) throw new NotFoundException();
            if (
              target.version !== version ||
              !legalTransition(target.status, changes.status)
            )
              throw conflict('stale_or_invalid_ticket_transition');
            targetId = target.id;
            targetVersion = version;
          }
          const created = await tx.ticketApproval.create({
            data: {
              ...this.owner(scope),
              proposerAuthSessionId: scope.actor?.sessionId,
              idempotencyKey,
              threadId: randomUUID(),
              executionId: randomUUID(),
              tool: input.tool,
              arguments: input.arguments,
              argumentsHash,
              schemaVersion: ticketWrites[input.tool].version,
              expiresAt: new Date(now.getTime() + ttl),
              targetId,
              targetVersion,
            },
          });
          await tx.ticketApprovalAudit.create({
            data: audit(created, 'proposed', 'validated'),
          });
          return created;
        },
        { timeout: 5000 },
      );
      invalidate({
        resource: 'approval',
        resourceId: row.id,
        collectionId: row.collectionId,
      });
      const outcome = await this.runGraph(scope, row, false);
      if (outcome.workflowStatus === 'waiting_for_approval')
        invalidate({
          resource: 'approval',
          resourceId: row.id,
          collectionId: row.collectionId,
        });
      return outcome;
    });
  }

  async decide(
    request: object,
    token: string,
    conversationId: string,
    id: string,
    decision: Decision,
  ) {
    await this.scope(request, token, conversationId);
    return this.memory.withConversationLock(conversationId, async () => {
      const scope = await this.scope(request, token, conversationId);
      const row = await this.row(scope, id);
      if (!row.waiting) throw conflict('interrupt_not_ready');
      const prior = await this.expire(row);
      const intended = decisions[decision];
      if (
        prior.status === intended ||
        (decision === 'approve' && prior.status === 'executed')
      )
        return response(prior);
      if (
        prior.status !== 'pending' &&
        !(prior.status === 'approved' && decision === 'revoke')
      )
        throw conflict('approval_transition_denied');
      return response(
        await this.transition(
          prior,
          intended,
          intended,
          'verified_local_principal',
        ),
      );
    });
  }

  async resume(
    request: object,
    token: string,
    conversationId: string,
    id: string,
  ) {
    await this.scope(request, token, conversationId);
    return this.memory.withConversationLock(conversationId, async () => {
      const scope = await this.scope(request, token, conversationId);
      const row = await this.expire(await this.row(scope, id));
      if (!row.waiting || row.status === 'pending')
        throw conflict('approval_required');
      if (row.graphDone) return response(row);
      return this.runGraph(scope, row, true);
    });
  }

  async reviewList(actor: Identity, collectionId: string, offset: number) {
    await this.access.collection(actor, collectionId, 'approve');
    const rows = await this.db.ticketApproval.findMany({
      where: {
        collectionId,
        waiting: true,
        proposerUserId: { not: null },
        conversation: { deleting: false },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: offset,
      take: 20,
    });
    return rows.map((row) => ({
      ...response(this.visibleStatus(row)),
      proposerUserId: row.proposerUserId,
      decidedByUserId: row.decidedByUserId,
    }));
  }

  async review(
    actor: Identity,
    collectionId: string,
    id: string,
    decision: Decision,
  ) {
    await this.access.collection(actor, collectionId, 'approve');
    const found = await this.db.ticketApproval.findFirst({
      where: { id, collectionId, proposerUserId: { not: null }, waiting: true },
      select: { conversationId: true },
    });
    if (!found) throw new NotFoundException();
    return this.memory.withConversationLock(found.conversationId, async () => {
      const { result, changed } = await this.db.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(140068)`;
          await this.access.collection(actor, collectionId, 'approve', tx);
          const row = await tx.ticketApproval.findFirst({
            where: {
              id,
              collectionId,
              waiting: true,
              proposerUserId: { not: null },
              conversation: { deleting: false, expiresAt: { gt: new Date() } },
            },
          });
          if (!row || !row.proposerUserId || !row.proposerAuthSessionId)
            throw new NotFoundException();
          if (row.proposerUserId === actor.id)
            throw new ConflictException({ code: 'separate_approver_required' });
          const intended = decisions[decision];
          if (row.status === intended && row.decidedByUserId === actor.id)
            return { result: response(row), changed: false };
          if (
            row.expiresAt <= new Date() ||
            (row.status !== 'pending' &&
              !(row.status === 'approved' && decision === 'revoke'))
          )
            throw conflict('approval_transition_denied');
          if (decision === 'approve') {
            const owner = await this.auth.current(
              row.proposerUserId,
              row.proposerAuthSessionId,
              tx,
            );
            await this.access.collection(owner, collectionId, 'propose', tx);
          }
          const saved = await tx.ticketApproval.update({
            where: { id },
            data: { status: intended, decidedByUserId: actor.id },
          });
          await tx.ticketApprovalAudit.create({
            data: {
              ...audit(row, intended, 'authenticated_review_no_execution'),
              principalId: actor.id,
            },
          });
          return { result: response(saved), changed: true };
        },
        { timeout: 5000 },
      );
      if (changed)
        invalidate({ resource: 'approval', resourceId: id, collectionId });
      return result;
    });
  }

  private expire(row: TicketApproval) {
    if (live.includes(row.status) && row.expiresAt <= new Date())
      return this.transition(row, 'expired', 'expired', 'deadline_elapsed');
    return row;
  }

  private async transition(
    row: TicketApproval,
    status: string,
    event: string,
    outcome: string,
  ) {
    const transitioned = await this.db.$transaction(
      async (tx) => {
        const updated = await tx.ticketApproval.updateMany({
          where: { id: row.id, status: row.status },
          data: { status },
        });
        if (!updated.count) throw conflict('approval_transition_denied');
        await tx.ticketApprovalAudit.create({
          data: audit(row, event, outcome),
        });
        return { ...row, status };
      },
      { timeout: 5000 },
    );
    invalidate({
      resource: 'approval',
      resourceId: row.id,
      collectionId: row.collectionId,
    });
    return transitioned;
  }

  private compile() {
    return new StateGraph(state)
      .addNode('approval', async ({ approvalId }) => {
        const context = this.trusted.getStore();
        if (!context || context.row.id !== approvalId)
          throw new UnauthorizedException();
        const continuation = interrupt({
          approvalId,
          reason: 'human_approval_required',
        });
        if (!context.resume || continuation !== approvalId)
          throw new UnauthorizedException();
        return { status: await this.execute(context.scope, context.row.id) };
      })
      .addEdge(START, 'approval')
      .addEdge('approval', END)
      .compile({ checkpointer: this.checkpoints.saver });
  }

  @Observed('approval')
  private async runGraph(scope: Scope, row: TicketApproval, resume: boolean) {
    const config = {
      configurable: { thread_id: row.threadId },
      recursionLimit: 5,
    };
    const invoke = () =>
      this.workflows.withWorkflowSlot(async () => {
        const attempt = await this.db.ticketApproval.updateMany({
          where: { id: row.id, graphAttempts: { lt: 6 }, ...this.owner(scope) },
          data: { graphAttempts: { increment: 1 } },
        });
        if (!attempt.count) throw conflict('approval_execution_budget');
        const before = await this.graph.getState(config);
        const prior = before.values as { approvalId?: string; status?: string };
        if (prior.approvalId && prior.approvalId !== row.id)
          throw conflict('checkpoint_scope_invalid');
        if (resume && !prior.approvalId)
          throw conflict('approval_checkpoint_missing');
        if ((resume && !prior.status) || (!resume && !prior.approvalId)) {
          await this.graph.invoke(
            resume ? new Command({ resume: row.id }) : { approvalId: row.id },
            {
              ...config,
              durability: 'sync',
              signal: AbortSignal.timeout(12_000),
            },
          );
        }
        const after = await this.graph.getState(config);
        const current = after.values as {
          approvalId?: string;
          status?: string;
        };
        const pending = after.tasks.some((task) => task.interrupts.length > 0);
        if (
          current.approvalId !== row.id ||
          (resume ? !current.status || pending : !pending)
        )
          throw conflict('approval_checkpoint_incomplete');
        return this.db.$transaction(async (tx) => {
          const saved = await tx.ticketApproval.update({
            where: { id: row.id },
            data: resume ? { graphDone: true } : { waiting: true },
          });
          if (row.status === 'executed' && resume)
            await tx.ticketApprovalAudit.create({
              data: audit(saved, 'recovered', 'committed_receipt'),
            });
          return response(saved);
        });
      });
    try {
      return await this.trusted.run({ scope, row, resume }, () =>
        checkpointScope.run(
          {
            threadId: row.threadId,
            reserve: async (bytes, checkpoint) => {
              const saved = await this.db.ticketApproval.updateMany({
                where: {
                  id: row.id,
                  ...this.owner(scope),
                  checkpoints: { lt: 12 },
                  checkpointBytes: { lte: 128 * 1024 - bytes },
                  conversation: { deleting: false },
                },
                data: {
                  checkpoints: { increment: checkpoint ? 1 : 0 },
                  checkpointBytes: { increment: bytes },
                },
              });
              if (!saved.count) throw conflict('approval_checkpoint_quota');
            },
          },
          () =>
            AsyncLocalStorageProviderSingleton.runWithConfig(
              { callbacks: [] },
              invoke,
            ),
        ),
      );
    } catch (error) {
      if (error instanceof ConflictException) throw error;
      if (error instanceof Error && error.message === 'concurrency_limit')
        throw conflict('workflow_busy');
      await this.db.ticketApprovalAudit.create({
        data: audit(row, 'failure', 'workflow_interrupted'),
      });
      throw new ServiceUnavailableException({
        code: 'approval_workflow_interrupted',
      });
    }
  }

  private async execute(scope: Scope, id: string) {
    if (scope.actor) throw new UnauthorizedException();
    await this.scope(scope.request, scope.token, scope.conversationId);
    return this.db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 AS locked FROM memory_sessions WHERE id = ${scope.session.id}::uuid FOR UPDATE`;
        const now = new Date();
        const session = await tx.memorySession.findFirst({
          where: {
            id: scope.session.id,
            collectionId: scope.principal.collectionId,
            tokenHash: scope.principal.sessionHash,
            keyHash: scope.session.keyHash,
            revokedAt: null,
            expiresAt: { gt: now },
          },
        });
        if (!session) throw new UnauthorizedException();
        await tx.$queryRaw`SELECT 1 AS locked FROM ticket_approvals WHERE id = ${id}::uuid FOR UPDATE`;
        const row = await tx.ticketApproval.findFirst({
          where: {
            id,
            ...this.owner(scope),
            waiting: true,
            conversation: { deleting: false, expiresAt: { gt: now } },
          },
        });
        if (
          !row ||
          row.threadId !== this.trusted.getStore()?.row.threadId ||
          row.executionId !== this.trusted.getStore()?.row.executionId
        )
          throw new UnauthorizedException();
        if (row.status === 'executed') return row.status;
        if (row.status !== 'approved') return row.status;

        const finish = async (
          status: string,
          outcome: string,
          receipt?: Prisma.InputJsonValue,
        ) => {
          await tx.ticketApproval.update({
            where: { id },
            data: { status, receipt },
          });
          await tx.ticketApprovalAudit.create({
            data: audit(row, status, outcome),
          });
          return status;
        };
        if (row.expiresAt <= now) return finish('expired', 'deadline_elapsed');
        const parsed = proposal.safeParse({
          tool: row.tool,
          arguments: row.arguments,
        });
        if (
          !parsed.success ||
          row.schemaVersion !== ticketWrites[parsed.data.tool].version ||
          row.argumentsHash !== binding(parsed.data)
        )
          return finish('failed', 'binding_invalid');
        await tx.ticketApproval.update({
          where: { id },
          data: { status: 'executing' },
        });
        const input = parsed.data;
        if (input.tool === 'create_ticket') {
          if (row.targetId || row.targetVersion !== null)
            return finish('failed', 'binding_invalid');
          const ticket = await tx.supportTicket.create({
            data: {
              ...input.arguments,
              collectionId: row.collectionId,
              number:
                'T-' +
                randomUUID().replaceAll('-', '').slice(0, 30).toUpperCase(),
            },
            select: { id: true, number: true, version: true },
          });
          return finish('executed', 'ticket_created', ticket);
        }
        const { ticketId, version, ...changes } = input.arguments;
        if (
          row.targetId !== ticketId ||
          row.targetVersion !== version ||
          !Object.keys(changes).length
        )
          return finish('failed', 'binding_invalid');
        const target = await tx.supportTicket.findFirst({
          where: { id: ticketId, collectionId: row.collectionId, version },
        });
        if (!target || !legalTransition(target.status, changes.status))
          return finish('failed', 'stale_ticket');
        const updated = await tx.supportTicket.updateMany({
          where: { id: ticketId, collectionId: row.collectionId, version },
          data: { ...changes, version: { increment: 1 } },
        });
        if (!updated.count) return finish('failed', 'stale_ticket');
        return finish('executed', 'ticket_updated', {
          id: ticketId,
          number: target.number,
          version: version + 1,
        });
      },
      { timeout: 5000, maxWait: 2000 },
    );
  }

  async cleanup() {
    const now = new Date();
    const expired = await this.db.ticketApproval.findMany({
      where: { status: { in: live }, expiresAt: { lte: now } },
      take: 12,
      orderBy: { expiresAt: 'asc' },
    });
    for (const row of expired) {
      if (this.closing) return;
      await this.memory
        .withConversationLock(row.conversationId, async () => {
          const current = await this.db.ticketApproval.findUnique({
            where: { id: row.id },
          });
          if (current) await this.expire(current);
        })
        .catch(() => undefined);
    }
    const old = await this.db.ticketApprovalAudit.findMany({
      where: { createdAt: { lt: new Date(now.getTime() - 30 * 86_400_000) } },
      orderBy: { createdAt: 'asc' },
      take: 128,
      select: { id: true },
    });
    await this.db.ticketApprovalAudit.deleteMany({
      where: { id: { in: old.map(({ id }) => id) } },
    });
  }
}
