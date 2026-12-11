import { z } from 'zod';
import { PrismaService } from '../prisma.service';
import {
  digest,
  email,
  hashPassword,
  password,
  validOpaque,
} from './credentials';

async function input() {
  if (process.stdin.isTTY) throw new Error('Use protected JSON on stdin');
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > 4096) throw new Error('Input limit');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

async function main() {
  const mode = process.argv[2];
  if (mode !== 'bootstrap' && mode !== 'claim-memory')
    throw new Error('Unknown command');
  const prisma = new PrismaService();
  try {
    if (mode === 'bootstrap') {
      const credentials = z
        .strictObject({ email, password })
        .parse(await input());
      const passwordHash = await hashPassword(credentials.password);
      const user = await prisma.db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(140066)`;
        if (await tx.authUser.count())
          throw new Error('Bootstrap has already finished');
        const created = await tx.authUser.create({
          data: { email: credentials.email, passwordHash, platformAdmin: true },
          select: { id: true },
        });
        await tx.authEvent.create({
          data: { event: 'platform_bootstrap', targetId: created.id },
        });
        return created;
      });
      process.stdout.write(JSON.stringify(user) + '\n');
      return;
    }
    if (process.env.AUTH_LEGACY_LOCAL_VERIFICATION === 'true')
      throw new Error(
        'Disable the legacy verification profile before claiming',
      );
    const proof = z
      .strictObject({
        userId: z.uuid(),
        collectionId: z.uuid(),
        legacyToken: z.string().refine(validOpaque),
        replacementToken: z.string().refine(validOpaque),
        independentlyVerified: z.literal(true),
      })
      .parse(await input());
    if (proof.legacyToken === proof.replacementToken)
      throw new Error('Replacement required');
    await prisma.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(140068)`;
      const current = await tx.collectionMembership.findFirst({
        where: {
          collectionId: proof.collectionId,
          userId: proof.userId,
          user: { disabledAt: null },
        },
      });
      if (!current) throw new Error('Membership required');
      const row = await tx.memorySession.findFirst({
        where: {
          collectionId: proof.collectionId,
          tokenHash: digest(proof.legacyToken),
          userId: null,
          revokedAt: null,
        },
      });
      if (!row) throw new Error('Ownership proof unavailable');
      const conversations = await tx.conversation.findMany({
        where: { sessionId: row.id },
        select: { id: true },
        orderBy: { id: 'asc' },
      });
      for (const { id } of conversations) {
        const [lock] = await tx.$queryRaw<{ locked: boolean }[]>`
          SELECT pg_try_advisory_xact_lock(hashtextextended(${id}, 120059)) AS locked`;
        if (!lock?.locked) throw new Error('Conversation busy');
      }
      const changed = await tx.memorySession.updateMany({
        where: {
          id: row.id,
          userId: null,
          tokenHash: digest(proof.legacyToken),
        },
        data: {
          userId: proof.userId,
          keyHash: digest(proof.userId),
          tokenHash: digest(proof.replacementToken),
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      });
      if (!changed.count) throw new Error('Ownership changed');
      await tx.authEvent.create({
        data: {
          event: 'legacy_memory_attested_claim',
          targetId: proof.userId,
          collectionId: proof.collectionId,
        },
      });
    });
    process.stdout.write('Ownership recorded\n');
  } finally {
    await prisma.onApplicationShutdown();
  }
}
main().catch(() => {
  process.stderr.write('Protected administrator operation failed\n');
  process.exitCode = 1;
});
