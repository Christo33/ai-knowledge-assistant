import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { PrismaService } from '../prisma.service';
import { AuthService, Identity, identities } from './auth.service';
import { digest, opaque, validOpaque } from './credentials';

export function evaluationProfile() {
  return (
    process.env.NODE_ENV === 'evaluation' &&
    process.env.EVALUATION_ENABLED === 'true'
  );
}

export const roles = z.enum(['viewer', 'editor', 'approver', 'admin']);
type Role = z.infer<typeof roles>;
type Permission = 'read' | 'documents' | 'manage' | 'propose' | 'approve';
const grants: Record<Role, readonly Permission[]> = {
  viewer: ['read'],
  editor: ['read', 'documents', 'propose'],
  approver: ['read', 'propose', 'approve'],
  admin: ['read', 'documents', 'manage', 'propose'],
};
type Policy =
  | { kind: 'user' | 'platform' }
  | {
      kind: 'collection';
      permission: Permission;
      source: 'params' | 'body';
      key: string;
    };
export const accessKey = Symbol('authenticated_policy');
export const UserAccess = () =>
  SetMetadata(accessKey, { kind: 'user' } satisfies Policy);
export const PlatformAccess = () =>
  SetMetadata(accessKey, { kind: 'platform' } satisfies Policy);
export const CollectionAccess = (
  permission: Permission = 'read',
  source: 'params' | 'body' = 'params',
  key = 'collectionId',
) =>
  SetMetadata(accessKey, {
    kind: 'collection',
    permission,
    source,
    key,
  } satisfies Policy);

const bound = new WeakMap<object, AccessService>();
export function actorOf(request: object) {
  const actor = identities.get(request);
  if (!actor) throw new UnauthorizedException();
  return actor;
}

export async function recheckCollection(
  request: object,
  collectionId: string,
  permission: Permission = 'read',
) {
  const service = bound.get(request);
  if (identities.has(request)) {
    if (!service) throw new UnauthorizedException();
    await service.collection(actorOf(request), collectionId, permission);
  }
}

@Injectable()
export class AccessService {
  private get db() {
    return this.prisma.db;
  }
  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
  ) {}

  async bind(
    request: {
      headers: Record<string, string | string[] | undefined>;
      params?: Record<string, unknown>;
      body?: Record<string, unknown>;
    },
    policy?: Policy,
  ) {
    if (!policy) throw new ForbiddenException();
    const actor = await this.auth.identify(request.headers.authorization);
    if (policy.kind === 'platform' && !actor.platformAdmin)
      throw new ForbiddenException();
    if (policy.kind === 'collection') {
      const scope = z.uuid().safeParse(request[policy.source]?.[policy.key]);
      if (!scope.success) throw new NotFoundException();
      await this.collection(actor, scope.data, policy.permission);
    }
    identities.set(request, actor);
    bound.set(request, this);
    return actor;
  }

  async collection(
    actor: Identity,
    collectionId: string,
    permission: Permission,
    db: Prisma.TransactionClient = this.db,
  ) {
    await this.auth.current(actor.id, actor.sessionId, db);
    const row = await db.collectionMembership.findUnique({
      include: { collection: { select: { evaluationOnly: true } } },
      where: { collectionId_userId: { collectionId, userId: actor.id } },
    });
    if (row?.collection.evaluationOnly && !evaluationProfile())
      throw new NotFoundException();
    const role = roles.safeParse(row?.role);
    if (!role.success || !grants[role.data].includes(permission))
      throw new NotFoundException();
  }

  async setMember(
    actor: Identity,
    collectionId: string,
    targetId: string,
    role: Role | null,
    initial = false,
  ) {
    if (actor.id === targetId) throw new ForbiddenException();
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(140068)`;
      if (initial) {
        await this.auth.platform(actor, tx);
        if (
          role !== 'admin' ||
          (await tx.collectionMembership.count({ where: { collectionId } }))
        )
          throw new ConflictException({ code: 'collection_already_managed' });
      } else await this.collection(actor, collectionId, 'manage', tx);
      const previous = await tx.collectionMembership.findUnique({
        where: { collectionId_userId: { collectionId, userId: targetId } },
      });
      if (
        previous?.role === 'admin' &&
        role !== 'admin' &&
        (await tx.collectionMembership.count({
          where: {
            collectionId,
            role: 'admin',
            userId: { not: targetId },
            user: { disabledAt: null },
          },
        })) === 0
      )
        throw new ConflictException({ code: 'last_collection_admin' });
      if (role) {
        const visible = await tx.authUser.findFirst({
          where: { id: targetId, disabledAt: null },
          select: { id: true },
        });
        if (!visible) throw new NotFoundException();
        await tx.collectionMembership.upsert({
          where: { collectionId_userId: { collectionId, userId: targetId } },
          create: { collectionId, userId: targetId, role },
          update: { role },
        });
      } else
        await tx.collectionMembership.deleteMany({
          where: { collectionId, userId: targetId },
        });
      await tx.authEvent.create({
        data: {
          actorId: actor.id,
          targetId,
          collectionId,
          event: role ? 'membership_' + role : 'membership_removed',
        },
      });
      return { userId: targetId, collectionId, role };
    });
  }

  async members(actor: Identity, collectionId: string, offset: number) {
    await this.collection(actor, collectionId, 'manage');
    return this.db.collectionMembership.findMany({
      where: { collectionId },
      skip: offset,
      take: 20,
      orderBy: { userId: 'asc' },
      select: {
        userId: true,
        role: true,
        user: { select: { email: true, disabledAt: true } },
      },
    });
  }

  async issueMcp(actor: Identity, collectionId: string) {
    const token = opaque();
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(140068)`;
      await this.collection(actor, collectionId, 'manage', tx);
      if (
        (await tx.mcpCredential.count({
          where: {
            collectionId,
            revokedAt: null,
            expiresAt: { gt: new Date() },
          },
        })) >= 5
      )
        throw new ConflictException({ code: 'mcp_credential_limit' });
      const row = await tx.mcpCredential.create({
        data: {
          collectionId,
          digest: digest(token),
          expiresAt: new Date(Date.now() + 86_400_000),
        },
        select: { id: true, expiresAt: true },
      });
      await tx.authEvent.create({
        data: {
          actorId: actor.id,
          collectionId,
          event: 'mcp_credential_issued',
        },
      });
      return { ...row, token };
    });
  }

  async revokeMcp(actor: Identity, collectionId: string, id: string) {
    await this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(140068)`;
      await this.collection(actor, collectionId, 'manage', tx);
      await tx.mcpCredential.updateMany({
        where: { id, collectionId },
        data: { revokedAt: new Date() },
      });
      await tx.authEvent.create({
        data: {
          actorId: actor.id,
          collectionId,
          event: 'mcp_credential_revoked',
        },
      });
    });
  }

  async mcp(token: string | string[] | undefined, collectionId: string) {
    if (typeof token !== 'string' || !validOpaque(token))
      throw new UnauthorizedException();
    if (
      !(await this.db.mcpCredential.findFirst({
        where: {
          digest: digest(token),
          collection: evaluationProfile()
            ? undefined
            : { evaluationOnly: false },
          collectionId,
          revokedAt: null,
          expiresAt: { gt: new Date() },
        },
        select: { id: true },
      }))
    )
      throw new UnauthorizedException();
  }
}
