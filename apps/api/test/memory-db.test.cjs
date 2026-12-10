const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { test } = require('node:test');
const { setTimeout: wait } = require('node:timers/promises');
const { execFileSync } = require('node:child_process');
const { Pool } = require('pg');
const { recentContext } = require('../dist/memory/memory.service');

const url = process.env.P12_TEST_DATABASE_URL;
assert.ok(url, 'Use a dedicated migrated PostgreSQL database');
const key = randomUUID().replaceAll('-', '').repeat(2);
const origin = 'http://127.0.0.1:4450/api';
const root = origin + '/memory';
const measured = {};

async function until(fn) {
  for (let i = 0; i < 90; i++) {
    const value = await fn();
    if (value) return value;
    await wait(75);
  }
  throw Error('Condition did not become true');
}

const rss = (pid) =>
  (
    Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)])) / 1024
  ).toFixed(1);

async function boot(t) {
  const code = `
    require('reflect-metadata');
    const { MemoryService } = require('./dist/memory/memory.service');
    const init = MemoryService.prototype.onModuleInit;
    MemoryService.prototype.onModuleInit = async function () {
      const rss = () => (process.memoryUsage.rss() / 1024 ** 2).toFixed(1);
      const before = rss();
      await init.call(this);
      console.log('P12_INIT', before, rss());
    };
    require('./dist/main');
  `;
  const child = spawn(process.execPath, ['-e', code], {
    env: {
      ...process.env,
      DATABASE_URL: url,
      API_PORT: '4450',
      COLLECTIONS_API_KEY: key,
      MEMORY_ENABLED: 'true',
      MCP_HTTP_ENABLED: 'false',
      MCP_CLIENT_ENABLED: 'false',
      WORKFLOW_EXTERNAL_AI_ENABLED: 'false',
      WEB_RESEARCH_PROVIDER: '',
      GEMINI_API_KEY: '',
      GEMINI_EMBEDDING_API_KEY: '',
      GROQ_API_KEY: '',
      TAVILY_API_KEY: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk) => {
      output = (output + chunk).slice(-8000);
      child.memoryInit ??= /P12_INIT ([\d.]+) ([\d.]+)/.exec(output)?.slice(1);
    });
  t.after(() => close(child));
  try {
    await until(async () => {
      if (child.exitCode !== null) throw Error(output);
      try {
        return (await fetch(origin + '/health')).ok;
      } catch {
        return false;
      }
    });
  } catch (error) {
    throw Error('API startup failed: ' + output, { cause: error });
  }
  return child;
}

async function close(child, signal = 'SIGTERM') {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill(signal);
  await exited;
}

async function call(
  path,
  { body, token, status = 200, method, base = root } = {},
) {
  const response = await fetch(base + path, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    signal: AbortSignal.timeout(20000),
    headers: {
      'X-API-Key': key,
      ...(token ? { 'X-Memory-Session': token } : {}),
      ...(body === undefined || body instanceof FormData
        ? {}
        : { 'Content-Type': 'application/json' }),
    },
    body:
      body === undefined || body instanceof FormData
        ? body
        : JSON.stringify(body),
  });
  const result = response.status === 204 ? undefined : await response.json();
  assert.equal(response.status, status, path + ' ' + JSON.stringify(result));
  return result;
}

test('conservative history context excludes results and bounds bytes and message count', () => {
  const rows = Array.from({ length: 15 }, (_, i) => ({
    role: 'user',
    content: String(i),
  }));
  const context = recentContext([
    { role: 'result', content: 'not user context' },
    ...rows,
  ]);
  assert.equal(context.messages.length, 10);
  assert.deepEqual(context.messages.slice(0, 2), ['9', '8']);
  assert.equal(
    recentContext([{ role: 'user', content: '😀'.repeat(600) }]).bytes,
    0,
  );
});

test('real PostgreSQL checkpoints recover from a killed API process and delete across interrupted cleanup', async (t) => {
  const pg = new Pool({ connectionString: url, max: 2 });
  t.after(() => pg.end());
  let child = await boot(t);
  measured.initialization = child.memoryInit;
  const collectionId = (
    await call('/collections', {
      base: origin,
      body: { name: randomUUID() },
      status: 201,
    })
  ).id;
  const otherId = (
    await call('/collections', {
      base: origin,
      body: { name: randomUUID() },
      status: 201,
    })
  ).id;
  const session = (id) =>
    call('/sessions', { body: { collectionId: id }, status: 201 });
  const first = await session(collectionId);
  const unrelated = await session(collectionId);
  const foreign = await session(otherId);
  const token = first.token;
  const conversation = await call('/conversations', {
    body: {},
    token,
    status: 201,
  });
  const path = '/conversations/' + conversation.id;
  await call(path + '/messages', { token: unrelated.token, status: 404 });
  await call(path + '/messages', { token: foreign.token, status: 404 });
  await call(path + '/messages', { status: 401 });
  const input = {
    idempotencyKey: randomUUID(),
    workflow: {
      question: 'What is six times seven?',
      workflow: 'action',
      action: {
        name: 'calculate',
        arguments: { operation: 'multiply', left: 6, right: 7 },
      },
    },
  };
  let started = performance.now();
  const result = await call(path + '/executions', { body: input, token });
  measured.persist = performance.now() - started;
  assert.equal(result.status, 'completed');
  assert.equal(result.result.evidence[0].citation.result, 42);
  assert.equal(
    (await call(path + '/executions', { body: input, token })).id,
    result.id,
  );
  await call(path + '/executions', {
    body: { ...input, workflow: { question: 'different' } },
    token,
    status: 409,
  });
  await call(path + '/executions', {
    body: {
      idempotencyKey: randomUUID(),
      workflow: {
        question: 'query',
        workflow: 'auto',
        provider: 'gemini',
      },
    },
    token,
    status: 400,
  });
  const good = (
    await pg.query(
      'SELECT "threadId", checkpoints FROM memory_executions WHERE id=$1',
      [result.id],
    )
  ).rows[0];
  assert.ok(good.checkpoints > 0);
  assert.ok(
    (
      await pg.query(
        'SELECT count(*) FROM workflow_checkpoints.checkpoints WHERE thread_id=$1',
        [good.threadId],
      )
    ).rows[0].count > 0,
  );

  const upload = new FormData();
  upload.append(
    'file',
    new Blob(['RecoveryAnchor documents local recovery behavior.'], {
      type: 'text/plain',
    }),
    'fixture.txt',
  );
  const docs = '/collections/' + collectionId + '/documents';
  const pending = await call(docs, { base: origin, body: upload, status: 202 });
  await until(async () => {
    const doc = await call(docs + '/' + pending.id, { base: origin });
    if (doc.job.status === 'FAILED') throw Error('Upload fixture failed');
    return doc.job.status === 'SUCCEEDED';
  });

  const locker = await pg.connect();
  let hanging;
  let interrupted;
  try {
    await locker.query('BEGIN');
    await locker.query('LOCK TABLE document_chunks IN ACCESS EXCLUSIVE MODE');
    const crashKey = randomUUID();
    hanging = call(path + '/executions', {
      body: {
        idempotencyKey: crashKey,
        workflow: {
          question: 'RecoveryAnchor',
        },
      },
      token,
    }).catch(() => undefined);
    interrupted = await until(async () => {
      const row = (
        await pg.query(
          'SELECT id, "threadId", "toolCalls" FROM memory_executions WHERE "idempotencyKey"=$1 AND "toolCalls"=1 AND checkpoints>=2',
          [crashKey],
        )
      ).rows[0];
      return row;
    });
    const status = path + '/executions/' + interrupted.id;
    await call(status + '/resume', { method: 'POST', token, status: 409 });
    await call(path, { method: 'DELETE', token, status: 409 });
    await close(child, 'SIGKILL');
  } finally {
    await locker.query('ROLLBACK');
    locker.release();
  }
  await hanging;
  child = await boot(t);
  assert.equal(
    (await call(path + '/executions/' + interrupted.id, { token })).status,
    'interrupted',
  );
  started = performance.now();
  const resumed = await call(
    path + '/executions/' + interrupted.id + '/resume',
    { method: 'POST', token },
  );
  measured.recover = performance.now() - started;
  assert.equal(resumed.status, 'completed');
  assert.equal(resumed.result.results[0].retrievalMode, 'keyword');
  assert.equal(resumed.result.evidence[0].citation.documentId, pending.id);
  assert.equal(resumed.result.budgets.toolCalls, 2);
  started = performance.now();
  const history = await call(path + '/messages', { token });
  measured.history = performance.now() - started;
  assert.deepEqual(
    history.messages.map((row) => row.role),
    ['result', 'user', 'result', 'user'],
  );
  assert.equal(history.context.messages.length, 2);
  measured.after = rss(child.pid);

  await call('/sessions/current', {
    method: 'DELETE',
    token: unrelated.token,
    status: 204,
  });
  await call('/conversations', { token: unrelated.token, status: 401 });
  await pg.query(
    'UPDATE memory_sessions SET "expiresAt"=now()-interval \'1 second\' WHERE "collectionId"=$1',
    [otherId],
  );
  await call('/conversations', { token: foreign.token, status: 401 });

  const deletionLock = await pg.connect();
  let deleting;
  try {
    await deletionLock.query('BEGIN');
    await deletionLock.query(
      'LOCK TABLE workflow_checkpoints.checkpoints IN ACCESS EXCLUSIVE MODE',
    );
    deleting = call(path, { method: 'DELETE', token, status: 204 }).catch(
      () => undefined,
    );
    await until(
      async () =>
        (
          await pg.query('SELECT deleting FROM conversations WHERE id=$1', [
            conversation.id,
          ])
        ).rows[0]?.deleting,
    );
    await call(path + '/messages', { token, status: 404 });
    await close(child, 'SIGKILL');
  } finally {
    await deletionLock.query('ROLLBACK');
    deletionLock.release();
  }
  await deleting;
  child = await boot(t);
  await call(path, { method: 'DELETE', token, status: 204 });
  await call(path, { method: 'DELETE', token, status: 204 });
  assert.equal(
    (
      await pg.query(
        'SELECT count(*) FROM conversation_messages WHERE "conversationId"=$1',
        [conversation.id],
      )
    ).rows[0].count,
    '0',
  );
  for (const table of [
    'checkpoints',
    'checkpoint_blobs',
    'checkpoint_writes',
  ]) {
    const rows = await pg.query(
      'SELECT count(*) FROM workflow_checkpoints.' +
        table +
        ' WHERE thread_id=ANY($1)',
      [[good.threadId, interrupted.threadId]],
    );
    assert.equal(rows.rows[0].count, '0');
  }
  const expiring = await call('/conversations', {
    body: {},
    token,
    status: 201,
  });
  const expiredPath = '/conversations/' + expiring.id;
  const retained = await call(expiredPath + '/executions', {
    body: { ...input, idempotencyKey: randomUUID() },
    token,
  });
  await pg.query(
    'UPDATE memory_executions SET "checkpointExpiresAt"=now()-interval \'1 second\' WHERE id=$1',
    [retained.id],
  );

  require('reflect-metadata');
  Object.assign(process.env, { DATABASE_URL: url, MEMORY_ENABLED: 'true' });
  const { NestFactory } = require('@nestjs/core');
  const { MemoryModule } = require('../dist/memory/memory.module');
  const { MemoryService } = require('../dist/memory/memory.service');
  const {
    CheckpointStore,
    checkpointScope,
  } = require('../dist/memory/checkpoint.store');
  const maintenance = await NestFactory.createApplicationContext(MemoryModule, {
    logger: false,
  });
  try {
    const service = maintenance.get(MemoryService);
    const saver = maintenance.get(CheckpointStore).saver;
    const thread = (
      await pg.query('SELECT "threadId" FROM memory_executions WHERE id=$1', [
        retained.id,
      ])
    ).rows[0].threadId;
    await assert.rejects(
      checkpointScope.run(
        {
          threadId: thread,
          reserve: async () => {
            assert.fail('oversized write attempted persistence');
          },
        },
        () =>
          saver.putWrites(
            { configurable: { thread_id: thread } },
            [['payload', 'x'.repeat(130 * 1024)]],
            randomUUID(),
          ),
      ),
      /payload limit/,
    );
    await service.cleanup();
    assert.equal(
      await saver.getTuple({ configurable: { thread_id: thread } }),
      undefined,
    );
    assert.equal(
      (await call(expiredPath + '/messages', { token })).messages.length,
      2,
    );
    await pg.query(
      'UPDATE conversations SET "expiresAt"=now()-interval \'1 second\' WHERE id=$1',
      [expiring.id],
    );
    await service.cleanup();
    await call(expiredPath + '/messages', { token, status: 404 });
  } finally {
    await maintenance.close();
  }
  for (let i = 0; i < 20; i++)
    await call('/conversations', { body: {}, token, status: 201 });
  await call('/conversations', { body: {}, token, status: 409 });
  console.log(
    'Memory API RSS before/after checkpoint initialization and after work:',
    ...measured.initialization,
    measured.after,
  );
  console.log(
    'Latency ms persistence/history/recovery (each n=1):',
    measured.persist.toFixed(1),
    measured.history.toFixed(1),
    measured.recover.toFixed(1),
  );
});
