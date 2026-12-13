const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { Prisma } = require('@prisma/client');
const { PrismaService } = require('../dist/prisma.service');
const { SecurityService } = require('../dist/security/security.service');
const {
  estimate,
  reportedUsage,
  utcWindow,
} = require('../dist/observability/finance');

test('decimal rounding, UTC windows and overlapping usage categories', () => {
  const D = (n) => new Prisma.Decimal(n);
  assert.equal(
    estimate(
      {
        inputPerMillion: D('0.0000001'),
        outputPerMillion: D(0),
        requestFee: D(0),
      },
      1,
      0,
    ).toFixed(12),
    '0.000000000001',
  );
  assert.equal(
    utcWindow(new Date('2026-12-31T23:59:59Z'), 'month').toISOString(),
    '2026-12-01T00:00:00.000Z',
  );
  const usage = reportedUsage('groq', {
    usage: {
      prompt_tokens: 8,
      completion_tokens: 4,
      total_tokens: 12,
      prompt_tokens_details: { cached_tokens: 3 },
      completion_tokens_details: { reasoning_tokens: 2 },
    },
  });
  assert.deepEqual(usage, {
    inputTokens: 8,
    outputTokens: 4,
    totalTokens: 12,
    cachedTokens: 3,
    reasoningTokens: 2,
  });
  assert.equal(reportedUsage('gemini', {}).inputTokens, undefined);
});

test(
  'isolated database budget arithmetic fixtures, no provider requests',
  { skip: !process.env.P17_TEST_DATABASE_URL },
  async (t) => {
    assert.match(
      new URL(process.env.P17_TEST_DATABASE_URL).pathname,
      /^\/p17_fin_[a-z0-9_]+$/,
    );
    process.env.DATABASE_URL = process.env.P17_TEST_DATABASE_URL;
    process.env.AI_EXTERNAL_FREE_VERIFIED = 'false';
    const prisma = new PrismaService();
    const db = prisma.db;
    t.after(() => prisma.onApplicationShutdown());
    const security = new SecurityService(prisma, undefined, undefined);
    const collectionId = randomUUID();
    const model = 'math-' + randomUUID();
    const scope = {
      id: randomUUID(),
      actor: { id: randomUUID() },
      collectionId,
      service: security,
      allowCollection: false,
    };
    await db.monetaryPolicy.createMany({
      data: [
        { scope: collectionId, period: 'day', limit: '0.015' },
        { scope: collectionId, period: 'month', limit: '0.02' },
      ],
    });
    await assert.rejects(
      security.reserve(scope, 'groq', 'inference', model, 100),
      { code: 'monetary_budget' },
    );
    const endpoint = 'https://api.groq.com/openai/v1/chat/completions';
    await assert.rejects(
      security.authorize(scope, 'inference', endpoint, '{}'),
      { code: 'outbound_policy' },
    );
    const price = {
      provider: 'groq',
      model: model,
      inputPerMillion: '10',
      outputPerMillion: '20',
      requestFee: '0',
      inputLimit: 800,
      outputLimit: 100,
      verifiedBy: 'isolated-arithmetic-fixture',
      sourceUrl: 'https://example.test/fixture',
    };
    const current = await db.providerPrice.create({
      data: {
        ...price,
        effectiveAt: new Date('2020-01-01'),
        verifiedAt: new Date('2020-01-01'),
      },
    });
    await db.providerPrice.create({
      data: {
        ...price,
        inputPerMillion: '20',
        effectiveAt: new Date('2099-01-01'),
        verifiedAt: new Date('2020-01-01'),
      },
    });
    await assert.rejects(
      db.providerPrice.update({
        where: { id: current.id },
        data: { inputPerMillion: '2' },
      }),
    );
    await assert.rejects(
      security.reserve(scope, 'groq', 'inference', model, 101),
      { code: 'monetary_budget' },
    );
    const started = performance.now();
    const concurrent = await Promise.allSettled(
      [1, 2].map(() =>
        security.reserve(scope, 'groq', 'inference', model, 100),
      ),
    );
    const reserveMs = performance.now() - started;
    const successful = concurrent.filter(
      (result) => result.status === 'fulfilled',
    );
    assert.equal(successful.length, 1);
    assert.equal(
      concurrent.find((result) => result.status === 'rejected').reason.code,
      'monetary_budget',
    );
    const first = successful[0].value;
    assert.equal(first.priceId, current.id);
    assert.equal(first.reservedCost.toFixed(3), '0.010');
    assert.equal(await security.transition(first.id, 'attempted'), true);
    assert.equal(await security.transition(first.id, 'completed'), true);
    await security.usage(first.id, {});
    assert.equal(
      (
        await db.securityReservation.findUniqueOrThrow({
          where: { id: first.id },
        })
      ).estimatedCost,
      null,
    );
    const reconciliation = performance.now();
    await security.usage(first.id, {
      usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
    });
    await security.usage(first.id, {
      usage: { prompt_tokens: 200, completion_tokens: 50, total_tokens: 250 },
    });
    const reconcileMs = performance.now() - reconciliation;
    const settled = await db.securityReservation.findUniqueOrThrow({
      where: { id: first.id },
    });
    assert.equal(settled.inputTokens, 100);
    assert.equal(settled.estimatedCost.toFixed(3), '0.002');
    const second = await security.reserve(
      scope,
      'groq',
      'inference',
      model,
      100,
    );
    assert.equal(await security.transition(second.id, 'attempted'), true);
    assert.equal(await security.transition(second.id, 'uncertain'), true);
    await prisma.onApplicationShutdown();
    const restarted = new PrismaService();
    t.after(() => restarted.onApplicationShutdown());
    const fresh = new SecurityService(restarted, undefined, undefined);
    await fresh.cleanup();
    assert.equal(
      (
        await restarted.db.securityReservation.findUniqueOrThrow({
          where: { id: second.id },
        })
      ).status,
      'uncertain',
    );
    await assert.rejects(
      fresh.reserve(scope, 'groq', 'inference', model, 100),
      { code: 'monetary_budget' },
    );
    assert.equal(
      await restarted.db.monetaryWarning.count({
        where: { scope: collectionId },
      }),
      3,
    );
    const {
      MonitoringController,
    } = require('../dist/observability/monitoring.controller');
    const monitor = await new MonitoringController(restarted).readBudgets(
      collectionId,
    );
    const window = monitor.policies.find((item) => item.period === 'day');
    assert.equal(window.estimatedConsumed.toFixed(3), '0.002');
    assert.equal(window.uncertain.toFixed(3), '0.010');
    assert.equal(window.reserved, null);
    assert.equal(window.unknownCount, 0);
    assert.equal(monitor.verifiedBilled, null);
    console.log(
      'Budget fixtures only. Two concurrent reservations wall ms:',
      reserveMs.toFixed(1),
      'Two reconciliation calls wall ms:',
      reconcileMs.toFixed(1),
    );
  },
);

test(
  'unreachable local OTLP endpoint does not block the API or graceful shutdown',
  { timeout: 12000 },
  async (t) => {
    const { spawn } = require('node:child_process');
    const { resolve } = require('node:path');
    const { once } = require('node:events');
    const { setTimeout: wait } = require('node:timers/promises');
    const child = spawn(
      process.execPath,
      [resolve(__dirname, '../dist/main.js')],
      {
        env: {
          PATH: process.env.PATH,
          API_PORT: '4503',
          NODE_ENV: 'verification',
          AKA_TRACE_EXPORTER: 'otlp',
          AKA_OTLP_TRACES_URL: 'https://127.0.0.1:1/v1/traces',
          AKA_TRACE_SAMPLE_RATE: '1',
        },
        stdio: 'ignore',
      },
    );
    t.after(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
    });
    const health = 'http://127.0.0.1:4503/api/health';
    let ready = false;
    for (let i = 0; i < 100; i++) {
      if (
        await fetch(health, { signal: AbortSignal.timeout(300) })
          .then((r) => r.ok)
          .catch(() => false)
      ) {
        ready = true;
        break;
      }
      if (child.exitCode !== null) break;
      await wait(30);
    }
    assert.ok(ready);
    await wait(350);
    assert.equal(
      (await fetch(health, { signal: AbortSignal.timeout(600) })).status,
      200,
    );
    const exit = once(child, 'exit');
    const start = performance.now();
    child.kill('SIGTERM');
    await exit;
    assert.ok(performance.now() - start < 3500);
  },
);

test('actual SDK burst drops spans beyond the batch queue bound', () => {
  const { execFileSync } = require('node:child_process');
  const { resolve } = require('node:path');
  const file = resolve(__dirname, '../dist/observability/telemetry.js');
  const script = `
    const {initializeTelemetry,observed,shutdownTelemetry}=require(process.argv[1]);
    initializeTelemetry();
    Promise.all(Array.from({length:2000},()=>observed('provider',async()=>true))).then(shutdownTelemetry);
  `;
  const raw = execFileSync(process.execPath, ['-e', script, file], {
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'test',
      AKA_TRACE_EXPORTER: 'local',
      AKA_TRACE_SAMPLE_RATE: '1',
    },
    encoding: 'utf8',
    timeout: 6000,
  });
  const records = raw
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.ok(
    records.length >= 32 && records.length <= 288,
    String(records.length),
  );
  assert.ok(
    records.every(
      (row) => row.event === 'trace.span' && row.operation === 'provider',
    ),
  );
});
