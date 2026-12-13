const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { Pool } = require('pg');

const database = process.env.P19_LEDGER_DATABASE_URL;
test(
  'controlled streaming abort and completion use the real P15/P17 ledger',
  { skip: !database },
  async (t) => {
    assert.match(new URL(database).pathname, /^\/p19_ledger_[a-z0-9_]+$/u);
    process.env.DATABASE_URL = database;
    // This fixture injects a local Response into the approved fetch boundary.
    // It does not contact the provider or configure provider credentials.
    process.env.AI_EXTERNAL_FREE_VERIFIED = 'true';
    const { PrismaService } = require('../dist/prisma.service');
    const {
      SecurityService,
      securityContext,
    } = require('../dist/security/security.service');
    const { nativeResponse } = require('../dist/llm/native-stream');
    const prisma = new PrismaService();
    const sql = new Pool({ connectionString: database, max: 1 });
    t.after(async () => {
      await prisma.onApplicationShutdown();
      await sql.end();
    });
    const identity = { id: randomUUID(), sessionId: randomUUID() };
    const collectionId = randomUUID(),
      model = 'math-fixture-' + randomUUID();
    const security = new SecurityService(
      prisma,
      { collection: async () => {} },
      undefined,
    );
    const scope = security.scoped(identity, collectionId, true);
    const target = 'https://api.groq.com';
    const url = target + '/openai/v1/chat/completions';
    await prisma.db.securityPolicy.create({
      data: {
        scope: collectionId,
        kind: 'inference',
        destination: target,
        classification: 'collection',
        enabled: true,
      },
    });
    await prisma.db.monetaryPolicy.create({
      data: { scope: collectionId, period: 'day', limit: '1' },
    });
    const body = { model, max_completion_tokens: 100, stream: true };
    const debit = () =>
      prisma.db.securityReservation.findMany({
        where: { collectionId },
        orderBy: { createdAt: 'asc' },
      });
    let attempts = 0,
      cancelled = 0;
    const intercept = security.fetch(
      'inference',
      async () => {
        attempts++;
        return new Response(
          new ReadableStream({
            cancel() {
              cancelled++;
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' } },
        );
      },
      true,
    );
    const plan = { url, headers: {}, body, fetcher: intercept };
    await assert.rejects(
      securityContext.run(scope, () =>
        nativeResponse('groq', plan, new AbortController().signal),
      ),
    );
    assert.equal(attempts, 0);
    assert.equal((await debit()).length, 0);
    await prisma.db.providerPrice.create({
      data: {
        provider: 'groq',
        model,
        inputPerMillion: '10',
        outputPerMillion: '20',
        requestFee: '0',
        inputLimit: 800,
        outputLimit: 100,
        effectiveAt: new Date('2020-01-01'),
        verifiedAt: new Date('2020-01-01'),
        verifiedBy: 'arithmetic fixture',
        sourceUrl: 'https://example.test/p19-fixture',
      },
    });
    const abort = new AbortController();
    const pending = securityContext.run(scope, () =>
      nativeResponse('groq', plan, abort.signal),
    );
    for (let i = 0; i < 40 && !attempts; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(attempts, 1);
    abort.abort();
    await assert.rejects(pending, { code: 'timeout' });
    assert.equal(cancelled, 1);
    const [unsettled] = await debit();
    assert.equal(unsettled.status, 'uncertain');
    assert.equal(unsettled.estimatedCost, null);
    const completed = security.fetch(
      'inference',
      async () => {
        const packets = [
          {
            choices: [
              {
                index: 0,
                delta: { content: '{"answer":"fixture","limitations":[]}' },
                finish_reason: 'stop',
              },
            ],
            usage: {
              prompt_tokens: 20,
              completion_tokens: 10,
              total_tokens: 30,
            },
          },
        ];
        return new Response(
          packets
            .map((packet) => 'data: ' + JSON.stringify(packet) + '\n\n')
            .join('') + 'data: [DONE]\n\n',
          { headers: { 'Content-Type': 'text/event-stream' } },
        );
      },
      true,
    );
    const usage = await securityContext.run(scope, () =>
      nativeResponse(
        'groq',
        { ...plan, fetcher: completed },
        new AbortController().signal,
      ),
    );
    assert.equal(usage.usage.totalTokens, 30);
    const [, settled] = await debit();
    assert.equal(settled.status, 'completed');
    assert.equal(settled.totalTokens, 30);
    assert.equal(settled.estimatedCost.toFixed(4), '0.0004');
    await security.usage(settled.id, {
      usage: { prompt_tokens: 1, total_tokens: 1 },
    });
    assert.equal((await debit())[1].totalTokens, 30);
    await prisma.onApplicationShutdown();
    const {
      rows: [after],
    } = await sql.query(
      'SELECT status,"reservedCost" FROM security_reservations WHERE id=$1',
      [unsettled.id],
    );
    assert.equal(after.status, 'uncertain');
    assert.equal(Number(after.reservedCost), 0.01);
  },
);
