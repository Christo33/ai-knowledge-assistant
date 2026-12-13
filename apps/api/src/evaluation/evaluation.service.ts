import { invalidate } from '../realtime/events';
import { Observed } from '../observability/telemetry';
import { hasCredential } from '../security/content';
import { SecurityService } from '../security/security.service';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  HttpException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { Request } from 'express';
import { z } from 'zod';
import {
  AccessService,
  actorOf,
  evaluationProfile,
} from '../auth/access.service';
import { PrismaService } from '../prisma.service';
import {
  dataHash,
  datasetSchema,
  Manifest,
  runSchema,
} from './evaluation.schema';
import { buildReport, retrievalCoverage } from './report';
import { evaluate, Outcome, RetryLater } from './runner';
import { cutoffs } from './metrics';

const active = ['queued', 'running'];
const versionInclude = { dataset: true } as const;
const reportInclude = {
  version: { include: versionInclude },
  outcomes: { orderBy: { position: 'asc' as const }, take: 100 },
};
const collectionSchema = z.strictObject({
  name: z.string().trim().min(1).max(100),
});

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success)
    throw new BadRequestException({ code: 'invalid_evaluation_input' });
  return result.data;
}

@Injectable()
export class EvaluationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly security: SecurityService,
  ) {}
  private get db() {
    return this.prisma.db;
  }

  async createCollection(request: Request, body: unknown) {
    if (!evaluationProfile() || !actorOf(request).platformAdmin)
      throw new NotFoundException();
    const input = parse(collectionSchema, body);
    if (hasCredential(input.name)) throw new BadRequestException();
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(160080)`;
      if (
        (await tx.knowledgeCollection.count({
          where: { evaluationOnly: true },
        })) >= 10
      )
        throw new ConflictException({ code: 'evaluation_collection_quota' });
      return tx.knowledgeCollection.create({
        data: { ...input, evaluationOnly: true },
      });
    });
  }

  private async scope(
    request: Request,
    collectionId: string,
    tx: Prisma.TransactionClient = this.db,
  ) {
    if (!evaluationProfile()) throw new NotFoundException();
    const actor = actorOf(request);
    await this.access.collection(actor, collectionId, 'manage', tx);
    if (
      !(await tx.knowledgeCollection.count({
        where: { id: collectionId, evaluationOnly: true },
      }))
    )
      throw new NotFoundException();
    return actor;
  }

  private async verifySources(scope: string, manifest: Manifest) {
    if (
      new Set(manifest.map((x) => x.id)).size !== manifest.length ||
      new Set(manifest.map((x) => x.documentId)).size !== manifest.length
    )
      throw new BadRequestException({ code: 'duplicate_sources' });
    for (const source of manifest) {
      const url = new URL(source.url);
      const license = new URL(source.licenseUrl);
      if (
        url.origin !== 'https://raw.githubusercontent.com' ||
        license.origin !== url.origin ||
        url.search ||
        url.hash ||
        license.search ||
        license.hash ||
        url.username ||
        url.password ||
        license.username ||
        license.password ||
        url.pathname.split('/')[3] !== source.commit ||
        url.pathname.split('/').slice(0, 4).join('/') !==
          license.pathname.split('/').slice(0, 4).join('/')
      )
        throw new BadRequestException({ code: 'unpinned_source' });
    }
    const items = await this.db.document.findMany({
      where: {
        collectionId: scope,
        id: { in: manifest.map((x) => x.documentId) },
        job: { status: 'SUCCEEDED' },
        sizeBytes: { lte: 256 * 1024 },
      },
      select: { id: true, payload: true, sha256: true },
    });
    if (
      items.length !== manifest.length ||
      (await this.db.document.count({ where: { collectionId: scope } })) !==
        manifest.length
    )
      throw new ConflictException({ code: 'evaluation_sources_incomplete' });
    return new Map(
      manifest.map((source) => {
        const doc = items.find((x) => x.id === source.documentId)!;
        if (
          doc.sha256 !== source.sha256 ||
          createHash('sha256').update(doc.payload).digest('hex') !==
            source.sha256
        )
          throw new ConflictException({
            code: 'evaluation_source_hash_mismatch',
          });
        return [source.id, Buffer.from(doc.payload).toString('utf8')];
      }),
    );
  }

  async version(request: Request, collectionId: string, body: unknown) {
    const actor = await this.scope(request, collectionId);
    const serialized = JSON.stringify(body ?? null);
    if (Buffer.byteLength(serialized) > 96 * 1024 || hasCredential(serialized))
      throw new BadRequestException();
    const data = parse(datasetSchema, body);
    const sources = await this.verifySources(collectionId, data.manifest);
    if (new Set(data.cases.map((x) => x.id)).size !== data.cases.length)
      throw new BadRequestException();
    for (const test of data.cases) {
      if (
        test.kind === 'retrieval' &&
        (new Set(test.labels.map((x) => JSON.stringify([x.source, x.quote])))
          .size !== test.labels.length ||
          test.labels.some((x) => !sources.get(x.source)?.includes(x.quote)))
      )
        throw new BadRequestException({ code: 'unverified_evidence_span' });
      if (
        test.kind === 'workflow' &&
        test.operation === 'keyword' &&
        !sources.has(test.source ?? '')
      )
        throw new BadRequestException();
      if (
        test.kind === 'security' &&
        test.assertion === 'cross_collection' &&
        (!test.collectionId || test.collectionId === collectionId)
      )
        throw new BadRequestException();
    }
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(160080)`;
      await this.scope(request, collectionId, tx);
      const dataset = await tx.evaluationDataset.upsert({
        where: { collectionId_name: { collectionId, name: data.name } },
        update: {},
        create: { collectionId, name: data.name, createdBy: actor.id },
      });
      const existing = await tx.evaluationVersion.findFirst({
        where: { datasetId: dataset.id },
        orderBy: { version: 'desc' },
      });
      const digest = dataHash(data);
      if (existing?.digest === digest) return existing;
      if (
        (existing?.version ?? 0) >= 20 ||
        (await tx.evaluationDataset.count({ where: { collectionId } })) > 10
      )
        throw new ConflictException({ code: 'evaluation_dataset_quota' });
      return tx.evaluationVersion.create({
        data: {
          datasetId: dataset.id,
          version: (existing?.version ?? 0) + 1,
          schemaVersion: data.schemaVersion,
          digest,
          manifest: data.manifest,
          cases: data.cases,
        },
      });
    });
  }

  async datasets(request: Request, collectionId: string, offset: number) {
    await this.scope(request, collectionId);
    return this.db.evaluationDataset.findMany({
      where: { collectionId },
      skip: offset,
      take: 10,
      orderBy: { id: 'asc' },
      include: {
        versions: {
          orderBy: { version: 'desc' },
          take: 20,
          select: {
            id: true,
            version: true,
            schemaVersion: true,
            digest: true,
            createdAt: true,
          },
        },
      },
    });
  }

  async createRun(request: Request, collectionId: string, body: unknown) {
    const actor = await this.scope(request, collectionId);
    const input = parse(runSchema, body);
    const configuredMaximum = Number(process.env.EVALUATION_MAX_CASES ?? 100);
    if (
      !Number.isInteger(configuredMaximum) ||
      configuredMaximum < 1 ||
      configuredMaximum > 100 ||
      input.maxCases > configuredMaximum
    )
      throw new BadRequestException({ code: 'evaluation_case_limit' });
    const actualCommit = process.env.EVALUATION_APP_COMMIT;
    if (actualCommit !== input.commit)
      throw new BadRequestException({ code: 'application_commit_mismatch' });
    const version = await this.db.evaluationVersion.findFirst({
      where: { id: input.versionId, dataset: { collectionId } },
      include: versionInclude,
    });
    if (!version) throw new NotFoundException();
    const data = parse(datasetSchema, {
      schemaVersion: version.schemaVersion,
      manifest: version.manifest,
      cases: version.cases,
      name: version.dataset.name,
      labelReview: 'authored_unreviewed',
    });
    if (dataHash(data) !== version.digest)
      throw new ConflictException({ code: 'evaluation_version_hash_mismatch' });
    await this.verifySources(collectionId, data.manifest);
    const total = this.cases(data.cases, input.split).slice(
      0,
      input.maxCases,
    ).length;
    if (!total)
      throw new BadRequestException({ code: 'empty_evaluation_split' });
    const run = await this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(160080)`;
      await this.scope(request, collectionId, tx);
      const [{ now }] = await tx.$queryRaw<
        { now: Date }[]
      >`SELECT clock_timestamp() AS now`;
      const day = new Date(now.toISOString().slice(0, 10));
      await tx.evaluationRun.updateMany({
        where: {
          status: { in: active },
          updatedAt: { lt: new Date(now.getTime() - 24 * 3600_000) },
        },
        data: {
          status: 'cancelled',
          fence: null,
          leaseUntil: null,
          finishedAt: now,
        },
      });
      if (await tx.evaluationRun.count({ where: { status: { in: active } } }))
        throw new ConflictException({ code: 'evaluation_active' });
      if (
        (await tx.evaluationRun.count({
          where: { actorId: actor.id, createdAt: { gte: day } },
        })) >= 5 ||
        (await tx.evaluationRun.count({
          where: {
            version: { dataset: { collectionId } },
            createdAt: { gte: day },
          },
        })) >= 10 ||
        (await tx.evaluationRun.count({
          where: { version: { dataset: { collectionId } } },
        })) >= 100
      )
        throw new HttpException({ code: 'evaluation_run_quota' }, 429);
      return tx.evaluationRun.create({
        data: {
          versionId: version.id,
          actorId: actor.id,
          commit: input.commit,
          mode: input.mode,
          split: input.split,
          status: 'queued',
          total,
          config: {
            maxCases: input.maxCases,
            thresholds: input.thresholds,
            cutoffs,
          },
        },
      });
    });
    invalidate({
      resource: 'evaluation',
      resourceId: run.id,
      collectionId,
      owner: actor.id,
      stateVersion: run.cursor,
    });
    return run;
  }

  private cases<T extends { split: string }>(cases: T[], split: string) {
    return cases.filter((item) => split === 'all' || item.split === split);
  }

  async runs(request: Request, collectionId: string, offset: number) {
    const actor = await this.scope(request, collectionId);
    return this.db.evaluationRun.findMany({
      where: { actorId: actor.id, version: { dataset: { collectionId } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: offset,
      take: 20,
    });
  }

  async cancel(request: Request, collectionId: string, id: string) {
    const actor = await this.scope(request, collectionId);
    const updated = await this.db.evaluationRun.updateMany({
      where: {
        id,
        actorId: actor.id,
        status: { in: active },
        version: { dataset: { collectionId } },
      },
      data: {
        status: 'cancelled',
        finishedAt: new Date(),
        fence: null,
        leaseUntil: null,
      },
    });
    if (!updated.count) {
      const row = await this.db.evaluationRun.findFirst({
        where: {
          id,
          actorId: actor.id,
          version: { dataset: { collectionId } },
        },
      });
      if (!row) throw new NotFoundException();
      if (row.status !== 'cancelled') throw new ConflictException();
    }
    if (updated.count)
      invalidate({
        resource: 'evaluation',
        resourceId: id,
        collectionId,
        owner: actor.id,
      });
    return { status: 'cancelled' };
  }

  @Observed('evaluation')
  async advance(
    request: Request,
    collectionId: string,
    id: string,
    disconnect: AbortSignal,
  ) {
    const authorization = request.headers.authorization;
    if (!authorization) throw new NotFoundException();
    const actor = await this.scope(request, collectionId);
    const claimed = await this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(160080)`;
      await this.scope(request, collectionId, tx);
      const [{ now }] = await tx.$queryRaw<
        { now: Date }[]
      >`SELECT clock_timestamp() AS now`;
      const run = await tx.evaluationRun.findFirst({
        where: {
          id,
          actorId: actor.id,
          version: { dataset: { collectionId } },
        },
        include: { version: { include: versionInclude } },
      });
      if (!run) throw new NotFoundException();
      if (!active.includes(run.status)) return { status: run.status };
      if (run.retryAt && run.retryAt > now)
        return { status: run.status, retryAt: run.retryAt };
      if (run.leaseUntil && run.leaseUntil > now)
        throw new ConflictException({ code: 'evaluation_case_leased' });
      if (run.fence && run.recoveries >= 1) {
        await tx.evaluationRun.update({
          where: { id },
          data: {
            status: 'partial',
            finishedAt: now,
            fence: null,
            leaseUntil: null,
          },
        });
        return { status: 'partial' };
      }
      const fence = randomUUID();
      await tx.evaluationRun.update({
        where: { id },
        data: {
          status: 'running',
          fence,
          recoveries: { increment: run.fence ? 1 : 0 },
          leaseUntil: new Date(now.getTime() + 35_000),
          retryAt: null,
        },
      });
      return { status: 'running', run, fence };
    });
    if (!claimed.run) return claimed;
    const { run, fence } = claimed;
    const manifest = parse(datasetSchema, {
      schemaVersion: run.version.schemaVersion,
      manifest: run.version.manifest,
      cases: run.version.cases,
      name: run.version.dataset.name,
      labelReview: 'authored_unreviewed',
    });
    const test = this.cases(manifest.cases, run.split)[run.cursor];
    const begin = performance.now();
    let result: Outcome;
    try {
      if (dataHash(manifest) !== run.version.digest)
        throw new Error('Invalid version digest');
      await this.verifySources(collectionId, manifest.manifest);
      result = await evaluate(test, {
        scope: collectionId,
        manifest: manifest.manifest,
        mode: run.mode,
        authorization,
        db: this.prisma,
        securityScope: this.security.scoped(actor, collectionId, false),
        signal: AbortSignal.any([disconnect, AbortSignal.timeout(20_000)]),
      });
    } catch (error) {
      if (error instanceof RetryLater) {
        const retryAt = new Date(
          Math.ceil((Date.now() + 1000) / 60_000) * 60_000,
        );
        await this.db.evaluationRun.updateMany({
          where: { id, fence },
          data: { fence: null, leaseUntil: null, retryAt },
        });
        return { status: 'running', retryAt };
      }
      result = {
        status: 'failed',
        detail: {
          reason: disconnect.aborted ? 'case_cancelled' : 'case_boundary_error',
        },
      };
    }
    const latencyMs = Math.round(performance.now() - begin);
    if (Buffer.byteLength(JSON.stringify(result.detail)) > 8192)
      result = { status: 'failed', detail: { reason: 'outcome_size_limit' } };
    await this.scope(request, collectionId);
    const saved = await this.db.$transaction(async (tx) => {
      const next = run.cursor + 1;
      const updated = await tx.evaluationRun.updateMany({
        where: { id, fence, status: 'running' },
        data: { cursor: next, fence: null, leaseUntil: null },
      });
      if (!updated.count) return { status: 'cancelled' };
      await tx.evaluationOutcome.create({
        data: {
          runId: id,
          position: run.cursor,
          caseId: test.id,
          latencyMs,
          ...result,
        },
      });
      if (next < run.total)
        return { status: 'running', cursor: next, total: run.total };
      const issues = await tx.evaluationOutcome.groupBy({
        by: ['status'],
        where: { runId: id },
        _count: true,
      });
      const status = issues.every((x) => x.status === 'blocked')
        ? 'blocked'
        : issues.some((x) => x.status === 'blocked' || x.status === 'skipped')
          ? 'partial'
          : issues.some((x) => x.status === 'failed')
            ? 'failed'
            : 'completed';
      await tx.evaluationRun.update({
        where: { id },
        data: { status, finishedAt: new Date() },
      });
      return { status, cursor: next, total: run.total };
    });
    if (saved.cursor !== undefined)
      invalidate({
        resource: 'evaluation',
        resourceId: id,
        collectionId,
        owner: actor.id,
        stateVersion: saved.cursor,
      });
    return saved;
  }

  private async reportRun(request: Request, collectionId: string, id: string) {
    const actor = await this.scope(request, collectionId);
    const row = await this.db.evaluationRun.findFirst({
      where: { id, actorId: actor.id, version: { dataset: { collectionId } } },
      include: reportInclude,
    });
    if (!row) throw new NotFoundException();
    return row;
  }

  async report(request: Request, collectionId: string, id: string) {
    const row = await this.reportRun(request, collectionId, id);
    const { outcomes, version, actorId: _actor, fence: _fence, ...run } = row;
    void _actor;
    void _fence;
    return {
      run,
      version: {
        id: version.id,
        digest: version.digest,
        version: version.version,
        schemaVersion: version.schemaVersion,
        labelReview: 'authored_unreviewed',
        manifest: version.manifest,
      },
      ...buildReport(row, outcomes),
      outcomes,
    };
  }

  async compare(
    request: Request,
    collectionId: string,
    id: string,
    baseline: string,
  ) {
    const [a, b] = await Promise.all([
      this.reportRun(request, collectionId, id),
      this.reportRun(request, collectionId, baseline),
    ]);
    if (
      a.id === b.id ||
      a.versionId !== b.versionId ||
      a.mode !== b.mode ||
      a.split !== b.split ||
      dataHash(a.config) !== dataHash(b.config) ||
      dataHash(retrievalCoverage(a.outcomes)) !==
        dataHash(retrievalCoverage(b.outcomes)) ||
      a.cursor !== a.total ||
      b.cursor !== b.total ||
      !a.finishedAt ||
      !b.finishedAt
    )
      throw new ConflictException({ code: 'incompatible_evaluation_baseline' });
    const ra = buildReport(a, a.outcomes),
      rb = buildReport(b, b.outcomes);
    function delta(x: number | null | undefined, y: number | null | undefined) {
      return x == null || y == null ? null : x - y;
    }
    return {
      run: a.id,
      baseline: b.id,
      metrics: Object.fromEntries(
        cutoffs.map((k) => {
          const current = ra.metrics.document?.scores[k],
            previous = rb.metrics.document?.scores[k];
          return [
            k,
            {
              recall: delta(current?.recall, previous?.recall),
              precision: delta(current?.precision, previous?.precision),
              mrr: delta(current?.reciprocalRank, previous?.reciprocalRank),
              ndcg: delta(current?.ndcg, previous?.ndcg),
            },
          ];
        }),
      ),
      meanRetrievalLatencyDeltaMs: delta(
        ra.retrievalLatency.meanMs,
        rb.retrievalLatency.meanMs,
      ),
    };
  }
}
