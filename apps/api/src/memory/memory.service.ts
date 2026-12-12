import { hasCredential } from '../security/content';
import { securityContext, SecurityFault } from '../security/security.service';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma, MemoryExecution, MemorySession } from '@prisma/client';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isCollectionApiAuthenticated } from '../collections/collections-api-key.guard';
import { identities } from '../auth/auth.service';
import { recheckCollection } from '../auth/access.service';
import { PrismaService } from '../prisma.service';
import { safeFilename } from '../rag/rag-context';
import {
  WorkflowInput,
  workflowInput,
  workflowLimits,
} from '../workflows/workflow.schema';
import { WorkflowService } from '../workflows/workflow.service';
import { CheckpointStore, checkpointScope } from './checkpoint.store';

const hour = 3_600_000;
const day = 24 * hour;
const active = ['created', 'running', 'interrupted'];
const dateAfter = (ms: number) => new Date(Date.now() + ms);
const digest = (value: string) =>
  createHash('sha256').update(value).digest('hex');
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, canonical(item)]),
    );
  return value;
}
const quota = (code: string) => new ConflictException({ code });
type Response = Awaited<ReturnType<WorkflowService['run']>>;

function permittedInput(raw: unknown, collectionId: string): WorkflowInput {
  if (
    !raw ||
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    'collectionId' in raw
  )
    throw new BadRequestException({ code: 'invalid_workflow_request' });
  const parsed = workflowInput.safeParse({ ...raw, collectionId });
  if (!parsed.success)
    throw new BadRequestException({ code: 'invalid_workflow_request' });
  const input = parsed.data;
  if (
    !['knowledge', 'action', 'combined'].includes(input.workflow) ||
    input.webResearchQuery ||
    input.remoteTool ||
    input.provider ||
    input.knowledge.answer ||
    input.knowledge.mode !== 'keyword' ||
    (input.workflow === 'combined' &&
      input.action?.name === 'search_knowledge') ||
    (input.action?.name === 'search_knowledge' &&
      input.action.arguments.mode !== 'keyword')
  )
    throw new BadRequestException({
      code: 'persistent_local_workflow_required',
    });
  return input;
}

export function recentContext(
  rows: { role: string; content: Prisma.JsonValue }[],
) {
  const messages: string[] = [];
  let bytes = 0;
  for (const row of rows) {
    if (row.role !== 'user' || typeof row.content !== 'string') continue;
    const size = Buffer.byteLength(row.content) + 32;
    if (bytes + size > 2000) break;
    bytes += size;
    messages.push(row.content);
    if (messages.length === 10) break;
  }
  return { messages: messages.reverse(), bytes, estimated: true };
}

@Injectable()
export class MemoryService implements OnModuleInit, OnModuleDestroy {
  private cleanupTimer?: NodeJS.Timeout;
  private maintenance?: Promise<void>;
  private readonly operations = new Set<Promise<unknown>>();
  private readonly stop = new AbortController();

  constructor(
    private readonly prisma: PrismaService,
    private readonly checkpoints: CheckpointStore,
    private readonly workflows: WorkflowService,
  ) {}

  private get db() {
    return this.prisma.db;
  }

  async onModuleInit() {
    if (process.env.MEMORY_ENABLED !== 'true') return;
    const interval = Number(process.env.MEMORY_CLEANUP_MINUTES ?? 60);
    if (!Number.isInteger(interval) || interval < 1 || interval > 1440)
      throw new Error('Invalid MEMORY_CLEANUP_MINUTES');
    await this.db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(120056)`;
        await this.checkpoints.setup();
      },
      { timeout: 15000 },
    );
    this.workflows.attachCheckpointer(this.checkpoints.saver);
    this.cleanupTimer = setInterval(() => {
      this.maintenance ??= this.cleanup()
        .catch(() => undefined)
        .finally(() => {
          this.maintenance = undefined;
        });
    }, interval * 60_000).unref();
  }

  async onModuleDestroy() {
    clearInterval(this.cleanupTimer);
    this.stop.abort();
    await Promise.allSettled([...this.operations, this.maintenance]);
  }

  private key(request: object) {
    if (process.env.MEMORY_ENABLED !== 'true')
      throw new ServiceUnavailableException({ code: 'memory_not_activated' });
    if (
      !isCollectionApiAuthenticated(request) ||
      !process.env.COLLECTIONS_API_KEY
    )
      throw new UnauthorizedException();
    return digest(process.env.COLLECTIONS_API_KEY);
  }

  async session(request: object, token: string | undefined) {
    const actor = identities.get(request);
    if (actor && process.env.MEMORY_ENABLED !== 'true')
      throw new ServiceUnavailableException({ code: 'memory_not_activated' });
    const keyHash = actor ? digest(actor.id) : this.key(request);
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token))
      throw new UnauthorizedException();
    const session = await this.db.memorySession.findFirst({
      where: {
        tokenHash: digest(token),
        userId: actor?.id ?? null,
        keyHash,
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
    });
    if (!session) throw new UnauthorizedException();
    await recheckCollection(request, session.collectionId);
    return session;
  }

  async createSession(request: object, collectionId: string) {
    const actor = identities.get(request);
    if (actor && process.env.MEMORY_ENABLED !== 'true')
      throw new ServiceUnavailableException({ code: 'memory_not_activated' });
    await recheckCollection(request, collectionId);
    const keyHash = actor ? digest(actor.id) : this.key(request);
    if (
      !(await this.db.knowledgeCollection.findUnique({
        where: { id: collectionId },
        select: { id: true },
      }))
    )
      throw new NotFoundException();
    const token = randomBytes(32).toString('base64url');
    const { expiresAt } = await this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(120057)`;
      if ((await tx.memorySession.count()) >= 128)
        throw quota('memory_session_quota');
      return tx.memorySession.create({
        data: {
          collectionId,
          userId: actor?.id ?? null,
          keyHash,
          tokenHash: digest(token),
          expiresAt: dateAfter(day),
        },
        select: { expiresAt: true },
      });
    });
    return { token, expiresAt, collectionId };
  }

  async revoke(session: MemorySession) {
    await this.db.memorySession.updateMany({
      where: { id: session.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  private scope(session: MemorySession) {
    return {
      sessionId: session.id,
      collectionId: session.collectionId,
      deleting: false,
      expiresAt: { gt: new Date() },
      session: {
        revokedAt: null,
        expiresAt: { gt: new Date() },
        keyHash: session.keyHash,
      },
    };
  }

  async createConversation(session: MemorySession) {
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(120057)`;
      if (
        !(await tx.memorySession.findFirst({
          where: {
            id: session.id,
            expiresAt: { gt: new Date() },
            revokedAt: null,
          },
        }))
      )
        throw new UnauthorizedException();
      if (
        (await tx.conversation.count({ where: { sessionId: session.id } })) >=
        20
      )
        throw quota('conversation_quota');
      return tx.conversation.create({
        data: {
          sessionId: session.id,
          collectionId: session.collectionId,
          expiresAt: dateAfter(30 * day),
        },
        select: { id: true, createdAt: true, expiresAt: true },
      });
    });
  }

  list(session: MemorySession, offset: number) {
    return this.db.conversation.findMany({
      where: this.scope(session),
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: offset,
      take: 20,
      select: { id: true, createdAt: true, expiresAt: true },
    });
  }

  async requireConversation(session: MemorySession, id: string) {
    const row = await this.db.conversation.findFirst({
      where: { id, ...this.scope(session) },
    });
    if (!row) throw new NotFoundException();
    return row;
  }

  async history(session: MemorySession, id: string, before?: bigint) {
    const where = { id, ...this.scope(session) };
    const row = await this.db.conversation.findFirst({
      where,
      select: { id: true },
    });
    if (!row) throw new NotFoundException();
    const messages = await this.db.conversationMessage.findMany({
      where: {
        execution: { conversation: where },
        seq: before === undefined ? undefined : { lt: before },
      },
      orderBy: { seq: 'desc' },
      take: 20,
      select: {
        seq: true,
        role: true,
        content: true,
        createdAt: true,
        executionId: true,
      },
    });
    const recent = await this.db.conversationMessage.findMany({
      where: { execution: { conversation: where }, role: 'user' },
      orderBy: { seq: 'desc' },
      take: 10,
      select: { role: true, content: true },
    });
    return {
      messages: messages.map((message) => ({
        ...message,
        seq: String(message.seq),
      })),
      nextBefore: messages.length === 20 ? String(messages[19].seq) : null,
      context: recentContext(recent),
    };
  }

  async inspect(session: MemorySession, conversationId: string, id: string) {
    const execution = await this.db.memoryExecution.findFirst({
      where: { id, conversationId, conversation: this.scope(session) },
      select: {
        id: true,
        status: true,
        leaseUntil: true,
        nodes: true,
        toolCalls: true,
        checkpoints: true,
        recoveries: true,
      },
    });
    if (!execution) throw new NotFoundException();
    const { leaseUntil, ...result } = execution;
    if (execution.status !== 'running') return result;
    const unlocked = await this.db.$transaction((tx) =>
      this.claimLock(tx, conversationId),
    );
    return {
      ...result,
      status:
        unlocked || (leaseUntil && leaseUntil < new Date())
          ? 'interrupted'
          : 'running',
    };
  }

  private async claimLock(tx: Prisma.TransactionClient, id: string) {
    const [row] = await tx.$queryRaw<{ locked: boolean }[]>`
      SELECT pg_try_advisory_xact_lock(hashtextextended(${id}, 120059)) AS locked`;
    return !!row?.locked;
  }

  withConversationLock<T>(id: string, work: () => Promise<T>) {
    if (this.stop.signal.aborted) throw new ServiceUnavailableException();
    const operation = this.db.$transaction(
      async (tx) => {
        if (!(await this.claimLock(tx, id))) throw quota('conversation_busy');
        return work();
      },
      { timeout: 75_000, maxWait: 2000 },
    );
    this.operations.add(operation);
    const forget = () => {
      this.operations.delete(operation);
    };
    void operation.then(forget, forget);
    return operation;
  }

  async start(
    request: object,
    session: MemorySession,
    conversationId: string,
    idempotencyKey: string,
    raw: unknown,
    signal: AbortSignal,
  ) {
    await this.requireConversation(session, conversationId);
    const input = permittedInput(raw, session.collectionId);
    if (hasCredential(JSON.stringify(input)))
      throw new SecurityFault('credential_payload');
    const security = securityContext.getStore();
    const inputHash = digest(JSON.stringify(canonical(input)));
    return this.withConversationLock(conversationId, async () => {
      await this.requireConversation(session, conversationId);
      const existing = await this.db.memoryExecution.findUnique({
        where: {
          conversationId_idempotencyKey: { conversationId, idempotencyKey },
        },
      });
      if (existing) {
        if (existing.inputHash !== inputHash)
          throw quota('idempotency_mismatch');
        return this.executionResponse(existing);
      }
      if (security)
        await security.service.admit({
          ...security,
          collectionId: session.collectionId,
        });
      const execution = await this.db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(120057)`;
        if ((await tx.memoryExecution.count()) >= 128)
          throw quota('execution_storage_quota');
        if (
          await tx.memoryExecution.count({
            where: { conversationId, status: { in: active } },
          })
        )
          throw quota('active_execution_exists');
        if (
          (await tx.conversationMessage.count({ where: { conversationId } })) >=
          199
        )
          throw quota('message_quota');
        return tx.memoryExecution.create({
          data: {
            conversationId,
            idempotencyKey,
            inputHash,
            threadId: randomUUID(),
            input: JSON.parse(JSON.stringify(input)) as Prisma.InputJsonValue,
            deadline: dateAfter(workflowLimits.durationMs),
            checkpointExpiresAt: dateAfter(7 * day),
            messages: { create: { role: 'user', content: input.question } },
          },
        });
      });
      return this.invoke(request, session, execution, input, signal, false);
    });
  }

  async resume(
    request: object,
    session: MemorySession,
    conversationId: string,
    id: string,
    signal: AbortSignal,
  ) {
    await this.requireConversation(session, conversationId);
    return this.withConversationLock(conversationId, async () => {
      await this.requireConversation(session, conversationId);
      const execution = await this.db.memoryExecution.findFirst({
        where: { id, conversationId },
      });
      if (!execution) throw new NotFoundException();
      if (!active.includes(execution.status))
        return this.executionResponse(execution);
      if (
        execution.graphVersion !== 1 ||
        execution.checkpointDeleted ||
        execution.recoveries >= 1
      )
        throw quota('recovery_unavailable');
      if (execution.deadline <= new Date()) {
        await this.finalize(execution, 'failed', {
          status: 'failed',
          errors: ['workflow_timeout'],
        });
        return { id, status: 'failed' };
      }
      const parsed = workflowInput.safeParse(execution.input);
      if (!parsed.success || parsed.data.collectionId !== session.collectionId)
        throw quota('checkpoint_input_invalid');
      const raw: Partial<WorkflowInput> = { ...parsed.data };
      delete raw.collectionId;
      const input = permittedInput(raw, session.collectionId);
      if (hasCredential(JSON.stringify(input)))
        throw new SecurityFault('credential_payload');
      // Resumes keep the P12 durable operation counters and original deadline.
      await this.db.memoryExecution.update({
        where: { id },
        data: { status: 'interrupted' },
      });
      return this.invoke(request, session, execution, input, signal, true);
    });
  }

  private async executionResponse(execution: MemoryExecution) {
    const receipt = await this.db.conversationMessage.findUnique({
      where: {
        executionId_role: { executionId: execution.id, role: 'result' },
      },
      select: { content: true },
    });
    return {
      id: execution.id,
      status: execution.status,
      result: receipt?.content ?? null,
    };
  }

  private async invoke(
    request: object,
    session: MemorySession,
    execution: MemoryExecution,
    input: WorkflowInput,
    disconnect: AbortSignal,
    recovering: boolean,
  ) {
    const signal = AbortSignal.any([this.stop.signal, disconnect]);
    const fence = randomUUID();
    await this.db.memoryExecution.update({
      where: { id: execution.id },
      data: {
        fence,
        status: 'running',
        leaseUntil: execution.deadline,
        recoveries: { increment: recovering ? 1 : 0 },
      },
    });
    const where = {
      id: execution.id,
      fence,
      status: 'running',
      leaseUntil: { gt: new Date() },
    };
    const reserve = async (
      data: Prisma.MemoryExecutionUpdateManyMutationInput,
      limits: Prisma.MemoryExecutionWhereInput = {},
    ) => {
      signal.throwIfAborted();
      await recheckCollection(request, session.collectionId);
      const updated = await this.db.memoryExecution.updateMany({
        where: {
          ...where,
          ...limits,
          leaseUntil: { gt: new Date() },
          conversation: this.scope(session),
        },
        data,
      });
      if (updated.count !== 1) throw quota('checkpoint_lease_or_quota');
    };
    try {
      const tuple = recovering
        ? await this.checkpoints.saver.getTuple({
            configurable: { thread_id: execution.threadId },
          })
        : undefined;
      if (recovering && !tuple && (execution.checkpoints || execution.nodes))
        throw quota('checkpoint_missing');
      const counts = {
        nodes: execution.nodes,
        toolCalls: execution.toolCalls,
        llmCalls: 0,
      };
      let result = await checkpointScope.run(
        {
          threadId: execution.threadId,
          reserve: (bytes, checkpoint) =>
            reserve(
              {
                checkpoints: { increment: checkpoint ? 1 : 0 },
                checkpointBytes: { increment: bytes },
              },
              {
                checkpoints: { lt: 50 },
                checkpointBytes: { lte: 512 * 1024 - bytes },
              },
            ),
        },
        () =>
          this.workflows.run(request, input, signal, {
            threadId: execution.threadId,
            resume: Boolean(tuple),
            remainingMs: Math.max(1, execution.deadline.getTime() - Date.now()),
            counts,
            reserve: (counter) =>
              reserve(
                { [counter]: { increment: 1 } },
                {
                  [counter]: { lt: workflowLimits[counter] },
                },
              ),
          }),
      );
      if (this.stop.signal.aborted) {
        await this.db.memoryExecution.updateMany({
          where: { id: execution.id, fence },
          data: {
            status: 'interrupted',
            fence: null,
          },
        });
        return { id: execution.id, status: 'interrupted' };
      }
      if (
        recovering &&
        !(await this.evidenceIsCurrent(session.collectionId, result.evidence))
      ) {
        result = {
          ...result,
          status: 'failed',
          results: [],
          evidence: [],
          citations: [],
          errors: ['stale_context'],
        };
      }
      await recheckCollection(request, session.collectionId);
      if (!result.status) throw quota('workflow_status_missing');
      const receipt = this.receipt(result);
      await this.finalize(execution, result.status, receipt, fence);
      return { id: execution.id, status: result.status, result };
    } catch (error) {
      await this.db.memoryExecution.updateMany({
        where: { id: execution.id, fence, status: 'running' },
        data: { status: 'interrupted', fence: null },
      });
      if (error instanceof ConflictException) throw error;
      throw new ServiceUnavailableException({ code: 'workflow_interrupted' });
    }
  }

  private async evidenceIsCurrent(
    collectionId: string,
    evidence: Response['evidence'],
  ) {
    for (const { citation, excerpt } of evidence) {
      if (citation.kind === 'calculation') continue;
      if (
        !('collectionId' in citation) ||
        citation.collectionId !== collectionId
      )
        return false;
      if (citation.kind === 'ticket') {
        const row = await this.db.supportTicket.findFirst({
          where: { collectionId, id: citation.ticketId },
          select: { updatedAt: true },
        });
        if (row?.updatedAt.toISOString() !== citation.updatedAt) return false;
        continue;
      }
      const row = await this.db.document.findFirst({
        where: { id: citation.documentId, collectionId },
        select: {
          filename: true,
          sizeBytes: true,
          format: true,
          job: { select: { status: true } },
          chunks: {
            where: {
              position: citation.kind === 'chunk' ? citation.chunkIndex : -1,
            },
            select: { content: true, start: true },
          },
        },
      });
      if (
        !row ||
        row.format !== citation.format ||
        safeFilename(row.filename) !== citation.filename
      )
        return false;
      const job = row.job?.status ?? null;
      if (citation.kind === 'document') {
        if (job !== citation.status || row.sizeBytes !== citation.sizeBytes)
          return false;
      } else {
        const chunk = row.chunks[0];
        if (
          !chunk ||
          job !== 'SUCCEEDED' ||
          citation.start < chunk.start ||
          Array.from(chunk.content)
            .slice(citation.start - chunk.start, citation.end - chunk.start)
            .join('') !== excerpt
        )
          return false;
      }
    }
    return true;
  }

  private receipt(result: Response): Prisma.InputJsonValue {
    const serialized = JSON.stringify(result);
    if (Buffer.byteLength(serialized) <= 4500)
      return JSON.parse(serialized) as Prisma.InputJsonValue;
    return {
      status: result.status,
      errors: result.errors,
      budgets: result.budgets,
      presentation: 'bounded_receipt',
      results: result.results.map(
        ({ phase, operation, status, code, sources }) => ({
          phase,
          operation,
          status,
          ...(code ? { code } : {}),
          sourceCount: sources.length,
        }),
      ),
    };
  }

  private async finalize(
    execution: MemoryExecution,
    status: string,
    receipt: Prisma.InputJsonValue,
    fence?: string,
  ) {
    await this.db.$transaction(async (tx) => {
      const updated = await tx.memoryExecution.updateMany({
        where: { id: execution.id, ...(fence ? { fence } : {}) },
        data: { status, fence: null, leaseUntil: null, input: Prisma.JsonNull },
      });
      if (updated.count !== 1) throw quota('workflow_fence_lost');
      await tx.conversationMessage.create({
        data: {
          conversationId: execution.conversationId,
          executionId: execution.id,
          role: 'result',
          content: receipt,
        },
      });
    });
  }

  async remove(session: MemorySession, id: string) {
    const row = await this.db.conversation.findFirst({
      where: { id, sessionId: session.id, collectionId: session.collectionId },
    });
    if (!row) return;
    await this.removeConversation(id);
  }

  private async removeConversation(id: string) {
    await this.withConversationLock(id, async () => {
      if (
        !(await this.db.conversation.findUnique({
          where: { id },
          select: { id: true },
        }))
      )
        return;
      const approvalThreads = await this.db.$transaction(async (tx) => {
        await tx.conversation.update({
          where: { id },
          data: { deleting: true },
        });
        const approvals = await tx.ticketApproval.findMany({
          where: { conversationId: id },
        });
        for (const row of approvals) {
          if (!['pending', 'approved'].includes(row.status)) continue;
          await tx.ticketApproval.update({
            where: { id: row.id },
            data: { status: 'revoked' },
          });
          await tx.ticketApprovalAudit.create({
            data: {
              approvalId: row.id,
              executionId: row.executionId,
              principalId: row.principalId,
              sessionId: row.sessionId,
              collectionId: row.collectionId,
              tool: row.tool,
              event: 'revoked',
              outcome: 'conversation_deleted',
            },
          });
        }
        return approvals;
      });
      const threads = await this.db.memoryExecution.findMany({
        where: { conversationId: id },
        select: { threadId: true },
      });
      for (const { threadId } of [...threads, ...approvalThreads])
        await this.checkpoints.saver.deleteThread(threadId);
      await this.db.conversation.delete({ where: { id } });
    });
  }

  async cleanup() {
    const now = new Date();
    const expired = await this.db.conversation.findMany({
      where: { OR: [{ expiresAt: { lte: now } }, { deleting: true }] },
      take: 8,
      orderBy: { expiresAt: 'asc' },
      select: { id: true },
    });
    for (const { id } of expired) {
      if (this.stop.signal.aborted) return;
      await this.removeConversation(id).catch(() => undefined);
    }
    const stale = await this.db.memoryExecution.findMany({
      where: { status: { in: active }, deadline: { lte: now } },
      take: 12,
      orderBy: { deadline: 'asc' },
      select: { id: true, conversationId: true },
    });
    for (const row of stale) {
      if (this.stop.signal.aborted) return;
      await this.withConversationLock(row.conversationId, async () => {
        const current = await this.db.memoryExecution.findUnique({
          where: { id: row.id },
        });
        if (current && active.includes(current.status))
          await this.finalize(current, 'failed', {
            status: 'failed',
            errors: ['workflow_timeout'],
          });
      }).catch(() => undefined);
    }
    const checkpoints = await this.db.memoryExecution.findMany({
      where: { checkpointDeleted: false, checkpointExpiresAt: { lte: now } },
      take: 12,
      orderBy: { checkpointExpiresAt: 'asc' },
    });
    for (const row of checkpoints) {
      if (this.stop.signal.aborted) return;
      await this.withConversationLock(row.conversationId, async () => {
        const current = await this.db.memoryExecution.findUnique({
          where: { id: row.id },
        });
        if (
          !current ||
          current.checkpointDeleted ||
          (active.includes(current.status) && current.deadline > now)
        )
          return;
        if (active.includes(current.status))
          await this.finalize(current, 'failed', {
            status: 'failed',
            errors: ['workflow_timeout'],
          });
        await this.checkpoints.saver.deleteThread(row.threadId);
        await this.db.memoryExecution.update({
          where: { id: row.id },
          data: { checkpointDeleted: true },
        });
      }).catch(() => undefined);
    }
    const sessions = await this.db.memorySession.findMany({
      where: { expiresAt: { lte: now }, conversations: { none: {} } },
      take: 16,
      select: { id: true },
    });
    await this.db.memorySession.deleteMany({
      where: {
        id: { in: sessions.map(({ id }) => id) },
        conversations: { none: {} },
      },
    });
  }
}
