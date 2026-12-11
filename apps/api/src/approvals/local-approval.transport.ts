import {
  HttpException,
  Injectable,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';
import { chmod, lstat, readFile, realpath, unlink } from 'node:fs/promises';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { z } from 'zod';
import {
  authenticateCollectionRequest,
  legacyVerificationEnabled,
} from '../collections/collections-api-key.guard';
import { ApprovalService, localPrincipals } from './approval.service';

const hex = /^[0-9a-f]{64}$/;
const uuid = z.uuid();
const configSchema = z.strictObject({
  principalId: uuid,
  collectionId: uuid,
  sessionHash: z.string().regex(hex),
  secret: z.string().regex(hex),
  directory: z.string().min(1).refine(isAbsolute),
});

function send(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    Connection: 'close',
  });
  response.end(JSON.stringify(body));
}

async function json(request: IncomingMessage) {
  if (request.headers['content-type'] !== 'application/json')
    throw new HttpException({ code: 'json_required' }, 415);
  if (Number(request.headers['content-length'] ?? 0) > 8192)
    throw new HttpException({ code: 'proposal_too_large' }, 413);
  const buffers: Buffer[] = [];
  let bytes = 0;
  for await (const part of request.iterator({ destroyOnReturn: false })) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part as string);
    bytes += chunk.length;
    if (bytes > 8192)
      throw new HttpException({ code: 'proposal_too_large' }, 413);
    buffers.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(buffers).toString('utf8')) as unknown;
  } catch {
    throw new HttpException({ code: 'invalid_json' }, 400);
  }
}

@Injectable()
export class LocalApprovalTransport implements OnModuleInit, OnModuleDestroy {
  private server?: ReturnType<typeof createServer>;
  private path?: string;
  private monitor?: NodeJS.Timeout;
  private maintenance?: Promise<void>;

  constructor(private readonly approvals: ApprovalService) {}

  async onModuleInit() {
    if (process.env.P13_LOCAL_WRITES_ENABLED !== 'true') return;
    if (
      process.env.MEMORY_ENABLED !== 'true' ||
      !legacyVerificationEnabled() ||
      process.env.NODE_ENV !== 'verification' ||
      process.env.LANGCHAIN_TRACING ||
      typeof process.getuid !== 'function'
    )
      throw new Error(
        'Verification write transport requires the local verification profile',
      );
    const settings = configSchema.safeParse({
      principalId: process.env.P13_PRINCIPAL_ID,
      collectionId: process.env.P13_COLLECTION_ID,
      sessionHash: process.env.P13_SESSION_SHA256,
      secret: process.env.P13_WRITE_KEY,
      directory: process.env.P13_SOCKET_DIR,
    });
    if (
      !settings.success ||
      settings.data.secret === process.env.COLLECTIONS_API_KEY
    )
      throw new Error('Invalid local write configuration');
    const { directory, principalId, collectionId, sessionHash, secret } =
      settings.data;
    const stat = await lstat(directory);
    if (
      !stat.isDirectory() ||
      stat.uid !== process.getuid() ||
      (stat.mode & 0o777) !== 0o700 ||
      (await realpath(directory)) !== normalize(directory)
    )
      throw new Error(
        'Approval socket directory must be an owned 0700 directory',
      );
    let parent = dirname(directory);
    for (;;) {
      const ancestor = await lstat(parent);
      const readOnlyRoot =
        parent === '/' &&
        ancestor.uid !== 0 &&
        (await readFile('/proc/self/mountinfo', 'utf8').catch(() => ''))
          .split('\n')
          .some((line) => {
            const fields = line.split(' ');
            return fields[4] === '/' && fields[5]?.split(',').includes('ro');
          });
      if (
        !ancestor.isDirectory() ||
        (ancestor.uid !== 0 &&
          ancestor.uid !== process.getuid() &&
          !readOnlyRoot) ||
        ((ancestor.mode & 0o022) !== 0 && (ancestor.mode & 0o1000) === 0)
      )
        throw new Error('Approval socket directory has an untrusted ancestor');
      const next = dirname(parent);
      if (next === parent) break;
      parent = next;
    }
    const path = join(directory, 'p13.sock');
    if (Buffer.byteLength(path) > 100)
      throw new Error('Approval socket path is too long');
    const server = createServer(
      {
        requestTimeout: 8000,
        headersTimeout: 4000,
        maxHeaderSize: 4096,
        connectionsCheckingInterval: 1000,
      },
      (request, response) => {
        void (async () => {
          try {
            const supplied = request.headers['x-verification-write-key'];
            if (
              request.socket.remoteAddress !== undefined ||
              request.socket.localAddress !== undefined ||
              request.headers.origin !== undefined ||
              request.headers.forwarded !== undefined ||
              request.headers['x-forwarded-for'] !== undefined ||
              typeof supplied !== 'string' ||
              !hex.test(supplied) ||
              !timingSafeEqual(
                Buffer.from(supplied, 'hex'),
                Buffer.from(secret, 'hex'),
              )
            )
              throw new HttpException(
                { code: 'local_principal_required' },
                401,
              );
            authenticateCollectionRequest(request);
            const token = request.headers['x-memory-session'];
            if (typeof token !== 'string')
              throw new HttpException({ code: 'memory_session_required' }, 401);
            localPrincipals.set(request, {
              id: principalId,
              collectionId,
              sessionHash,
            });
            const result = await this.route(request, token);
            send(response, 200, result);
          } catch (error) {
            if (error instanceof HttpException)
              send(response, error.getStatus(), error.getResponse());
            else send(response, 503, { code: 'local_approval_unavailable' });
          } finally {
            localPrincipals.delete(request);
          }
        })();
      },
    );
    server.maxConnections = 8;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, () => {
        server.off('error', reject);
        resolve();
      });
    });
    this.server = server;
    this.path = path;
    await chmod(path, 0o600);
    this.monitor = setInterval(() => {
      this.maintenance ??= this.approvals
        .cleanup()
        .catch(() => undefined)
        .finally(() => {
          this.maintenance = undefined;
        });
    }, 60 * 60_000).unref();
  }

  async onModuleDestroy() {
    clearInterval(this.monitor);
    this.server?.closeIdleConnections();
    if (this.server)
      await new Promise<void>((resolve) => this.server?.close(() => resolve()));
    if (this.path) await unlink(this.path).catch(() => undefined);
    await this.maintenance;
  }

  private async route(request: IncomingMessage, token: string) {
    const match =
      /^\/conversations\/([\da-f-]+)\/(approvals|tickets)(?:\/([\da-f-]+))?(?:\/(approve|reject|revoke|resume))?(?:\?offset=(\d{1,3}))?$/i.exec(
        request.url ?? '',
      );
    if (
      !match ||
      !uuid.safeParse(match[1]).success ||
      (match[3] && !uuid.safeParse(match[3]).success)
    )
      throw new HttpException({ code: 'not_found' }, 404);
    const [, conversationId, category, id, decision, offset] = match;
    if (
      request.method === 'GET' &&
      category === 'tickets' &&
      id &&
      !decision &&
      !offset
    )
      return this.approvals.ticket(request, token, conversationId, id);
    if (category !== 'approvals')
      throw new HttpException({ code: 'not_found' }, 404);
    if (request.method === 'GET' && !decision)
      return id && !offset
        ? this.approvals.get(request, token, conversationId, id)
        : this.approvals.list(
            request,
            token,
            conversationId,
            Number(offset ?? 0),
          );
    if (request.method !== 'POST' || offset)
      throw new HttpException({ code: 'not_found' }, 404);
    const body = await json(request);
    if (!id && !decision)
      return this.approvals.propose(request, token, conversationId, body);
    if (!id || !decision || !z.strictObject({}).safeParse(body).success)
      throw new HttpException({ code: 'empty_decision_body_required' }, 400);
    if (decision === 'resume')
      return this.approvals.resume(request, token, conversationId, id);
    if (
      decision === 'approve' ||
      decision === 'reject' ||
      decision === 'revoke'
    )
      return this.approvals.decide(
        request,
        token,
        conversationId,
        id,
        decision,
      );
    throw new HttpException({ code: 'not_found' }, 404);
  }
}
