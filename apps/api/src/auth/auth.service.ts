import {
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { sign, verify } from 'jsonwebtoken';
import { z } from 'zod';
import { PrismaService } from '../prisma.service';
import {
  digest,
  hashPassword,
  opaque,
  validOpaque,
  verifyPassword,
} from './credentials';

const day = 86_400_000;
const accessSeconds = 600;
const uuid = z.uuid();
const claimsSchema = z.object({
  sub: uuid,
  sid: uuid,
  exp: z.number().int(),
  iat: z.number().int(),
});
export const userView = {
  id: true,
  email: true,
  platformAdmin: true,
  disabledAt: true,
} as const;
export interface Identity {
  id: string;
  email: string;
  sessionId: string;
  platformAdmin: boolean;
}
export const identities = new WeakMap<object, Identity>();

function config() {
  const key = process.env.AUTH_JWT_KEY;
  const issuer = process.env.AUTH_JWT_ISSUER;
  const audience = process.env.AUTH_JWT_AUDIENCE;
  if (
    !key ||
    !/^[a-f0-9]{64}$/.test(key) ||
    key === process.env.COLLECTIONS_API_KEY ||
    !issuer ||
    !audience ||
    issuer.length > 256 ||
    audience.length > 256
  )
    throw new ServiceUnavailableException({
      code: 'authentication_not_configured',
    });
  return { key: Buffer.from(key, 'hex'), issuer, audience };
}

function denied(): never {
  throw new UnauthorizedException('Authentication failed');
}

@Injectable()
export class AuthService {
  private readonly limit = new Map<string, { count: number; until: number }>();
  private get db() {
    return this.prisma.db;
  }
  constructor(private readonly prisma: PrismaService) {}

  private rate(account: string, peer: string) {
    const now = Date.now();
    for (const [key, value] of this.limit)
      if (value.until <= now) this.limit.delete(key);
    for (const [key, max] of [
      ['peer:' + peer, 30],
      ['account:' + digest(account), 5],
    ] as const) {
      const record = this.limit.get(key);
      if (
        (!record && this.limit.size >= 4096) ||
        (record && record.count >= max)
      )
        throw new HttpException({ code: 'login_rate_limited' }, 429);
      this.limit.set(key, {
        count: (record?.count ?? 0) + 1,
        until: record?.until ?? now + 900_000,
      });
    }
  }

  async current(
    id: string,
    sid: string,
    db: Prisma.TransactionClient = this.db,
  ): Promise<Identity> {
    const now = new Date();
    const session = await db.authSession.findFirst({
      where: {
        id: sid,
        userId: id,
        revokedAt: null,
        expiresAt: { gt: now },
        inactiveAt: { gt: now },
        user: { disabledAt: null },
      },
      select: { user: { select: userView } },
    });
    if (!session) return denied();
    return {
      id,
      email: session.user.email,
      sessionId: sid,
      platformAdmin: session.user.platformAdmin,
    };
  }

  async identify(header: string | string[] | undefined) {
    return (await this.identifyAccess(header)).actor;
  }

  async identifyAccess(header: string | string[] | undefined) {
    if (
      typeof header !== 'string' ||
      !/^Bearer [A-Za-z0-9_.-]{20,2048}$/.test(header)
    )
      return denied();
    const { key, issuer, audience } = config();
    let packet: unknown;
    try {
      packet = verify(header.slice(7), key, {
        algorithms: ['HS256'],
        issuer,
        audience,
        maxAge: accessSeconds,
      });
    } catch {
      return denied();
    }
    const claims = claimsSchema.safeParse(packet);
    const now = Math.floor(Date.now() / 1000);
    if (
      !claims.success ||
      claims.data.iat > now ||
      claims.data.exp - claims.data.iat > accessSeconds
    )
      return denied();
    return {
      actor: await this.current(claims.data.sub, claims.data.sid),
      expires: claims.data.exp * 1000,
    };
  }

  private issue(
    id: string,
    sessionId: string,
    refresh: string,
    refreshExpires: Date,
  ) {
    const { key, issuer, audience } = config();
    const accessToken = sign({ sid: sessionId }, key, {
      algorithm: 'HS256',
      issuer,
      audience,
      subject: id,
      expiresIn: accessSeconds,
    });
    return {
      accessToken,
      sessionId,
      expiresIn: accessSeconds,
      refresh,
      refreshExpires,
    };
  }

  private async lockUser(tx: Prisma.TransactionClient, id: string) {
    await tx.$queryRaw`SELECT id FROM auth_users WHERE id=${id}::uuid FOR UPDATE`;
  }
  private async lockSession(tx: Prisma.TransactionClient, id: string) {
    await tx.$queryRaw`SELECT id FROM auth_sessions WHERE id=${id}::uuid FOR UPDATE`;
  }

  async login(address: string, plaintext: string, peer: string) {
    config();
    this.rate(address, peer);
    const candidate = await this.db.authUser.findUnique({
      where: { email: address },
    });
    const verified = await verifyPassword(candidate?.passwordHash, plaintext);
    if (!candidate || !verified || candidate.disabledAt) {
      await this.db.authEvent.create({
        data: { event: 'login_denied', targetId: candidate?.id },
      });
      return denied();
    }
    const refresh = opaque();
    const session = await this.db.$transaction(async (tx) => {
      await this.lockUser(tx, candidate.id);
      const now = new Date();
      const user = await tx.authUser.findUnique({
        where: { id: candidate.id },
      });
      if (
        !user ||
        user.disabledAt ||
        user.passwordHash !== candidate.passwordHash
      )
        return denied();
      const count = await tx.authSession.count({
        where: {
          userId: user.id,
          revokedAt: null,
          expiresAt: { gt: now },
          inactiveAt: { gt: now },
        },
      });
      if (count >= 5)
        throw new ConflictException({ code: 'active_session_limit' });
      const inactiveAt = new Date(now.getTime() + 7 * day);
      const session = await tx.authSession.create({
        data: {
          userId: user.id,
          inactiveAt,
          expiresAt: new Date(now.getTime() + 30 * day),
          tokens: {
            create: { digest: digest(refresh), expiresAt: inactiveAt },
          },
        },
      });
      await tx.authEvent.create({
        data: {
          event: 'login_success',
          actorId: user.id,
          sessionId: session.id,
        },
      });
      return session;
    });
    return this.issue(candidate.id, session.id, refresh, session.inactiveAt);
  }

  async refresh(token: string) {
    config();
    if (!validOpaque(token)) return denied();
    const hash = digest(token);
    const next = opaque();
    const result = await this.db.$transaction(async (tx) => {
      const found = await tx.refreshCredential.findUnique({
        where: { digest: hash },
        select: { sessionId: true },
      });
      if (!found) return null;
      await this.lockSession(tx, found.sessionId);
      const credential = await tx.refreshCredential.findUnique({
        where: { digest: hash },
        include: {
          session: { include: { user: { select: { disabledAt: true } } } },
        },
      });
      if (!credential) return null;
      const { session } = credential;
      const now = new Date();
      if (credential.consumedAt && !session.revokedAt) {
        await this.revoke(tx, session.userId, session.id, 'refresh_reuse', now);
        return null;
      }
      if (
        session.revokedAt ||
        session.user.disabledAt ||
        session.expiresAt <= now ||
        session.inactiveAt <= now ||
        credential.revokedAt ||
        credential.expiresAt <= now
      )
        return null;
      if (
        (await tx.refreshCredential.count({
          where: { sessionId: session.id },
        })) >= 10000
      ) {
        await this.revoke(
          tx,
          session.userId,
          session.id,
          'refresh_family_limit',
          now,
        );
        return null;
      }
      const expiresAt = new Date(
        Math.min(session.expiresAt.getTime(), now.getTime() + 7 * day),
      );
      await tx.refreshCredential.update({
        where: { id: credential.id },
        data: { consumedAt: now },
      });
      await tx.refreshCredential.create({
        data: {
          sessionId: session.id,
          parentId: credential.id,
          digest: digest(next),
          expiresAt,
        },
      });
      await tx.authSession.update({
        where: { id: session.id },
        data: { inactiveAt: expiresAt },
      });
      return { id: session.userId, sid: session.id, expiresAt };
    });
    if (!result) return denied();
    return this.issue(result.id, result.sid, next, result.expiresAt);
  }

  private async revoke(
    tx: Prisma.TransactionClient,
    userId: string,
    sid: string | undefined,
    event: string,
    now: Date,
  ) {
    const sessions = await tx.authSession.findMany({
      where: { userId, id: sid, revokedAt: null },
      select: { id: true },
    });
    const ids = sessions.map(({ id }) => id);
    await tx.authSession.updateMany({
      where: { id: { in: ids } },
      data: { revokedAt: now },
    });
    await tx.refreshCredential.updateMany({
      where: { sessionId: { in: ids }, revokedAt: null },
      data: { revokedAt: now },
    });
    await tx.authEvent.create({
      data: { event, targetId: userId, sessionId: sid },
    });
  }

  logout(
    actor: Identity,
    id: string | undefined,
    event: 'logout' | 'logout_all' | 'session_revoked',
  ) {
    return this.db.$transaction(async (tx) => {
      await this.lockUser(tx, actor.id);
      await this.current(actor.id, actor.sessionId, tx);
      await this.revoke(tx, actor.id, id, event, new Date());
    });
  }

  async changePassword(actor: Identity, old: string, replacement: string) {
    const user = await this.db.authUser.findUnique({ where: { id: actor.id } });
    if (!user || !(await verifyPassword(user.passwordHash, old)))
      return denied();
    const passwordHash = await hashPassword(replacement);
    await this.db.$transaction(async (tx) => {
      await this.lockUser(tx, actor.id);
      await this.current(actor.id, actor.sessionId, tx);
      const changed = await tx.authUser.updateMany({
        where: {
          id: actor.id,
          passwordHash: user.passwordHash,
          disabledAt: null,
        },
        data: { passwordHash, passwordChangedAt: new Date() },
      });
      if (!changed.count) return denied();
      await this.revoke(
        tx,
        actor.id,
        undefined,
        'password_changed',
        new Date(),
      );
    });
  }

  async provision(actor: Identity, address: string, plaintext: string) {
    await this.platform(actor);
    const passwordHash = await hashPassword(plaintext);
    try {
      return await this.db.$transaction(async (tx) => {
        await this.platform(actor, tx);
        const user = await tx.authUser.create({
          data: { email: address, passwordHash },
          select: userView,
        });
        await tx.authEvent.create({
          data: {
            event: 'user_provisioned',
            actorId: actor.id,
            targetId: user.id,
          },
        });
        return user;
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      )
        throw new ConflictException({ code: 'account_unavailable' });
      throw error;
    }
  }

  async platform(actor: Identity, tx?: Prisma.TransactionClient) {
    const current = await this.current(actor.id, actor.sessionId, tx);
    if (!current.platformAdmin) throw new ForbiddenException();
  }

  async disable(actor: Identity, target: string) {
    if (actor.id === target) throw new ForbiddenException();
    await this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(140068)`;
      await this.platform(actor, tx);
      await this.lockUser(tx, target);
      const orphan = await tx.$queryRaw<{ orphan: boolean }[]>`
        SELECT EXISTS(SELECT 1 FROM auth_collection_memberships m WHERE m."userId"=${target}::uuid
        AND m.role='admin' AND NOT EXISTS (SELECT 1 FROM auth_collection_memberships n
        JOIN auth_users u ON u.id=n."userId" AND u."disabledAt" IS NULL WHERE n."collectionId"=m."collectionId"
        AND n.role='admin' AND n."userId"<>m."userId")) AS orphan`;
      if (orphan[0]?.orphan)
        throw new ConflictException({ code: 'last_collection_admin' });
      await tx.authUser.update({
        where: { id: target },
        data: { disabledAt: new Date() },
      });
      await this.revoke(
        tx,
        target,
        undefined,
        'account_sessions_revoked',
        new Date(),
      );
      await tx.authEvent.create({
        data: { event: 'user_disabled', actorId: actor.id, targetId: target },
      });
    });
  }
}
