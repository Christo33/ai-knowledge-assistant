const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { randomUUID, randomBytes, createHash } = require('node:crypto');
const { once } = require('node:events');
const { mkdtemp, unlink, rm } = require('node:fs/promises');
const { request } = require('node:http');
const { join } = require('node:path');
const { test } = require('node:test');
const { setTimeout: wait } = require('node:timers/promises');
const { Pool } = require('pg');

const database = process.env.P13_TEST_DATABASE_URL;
assert.ok(database, 'Use a migrated disposable PostgreSQL database');
const key = randomBytes(32).toString('hex');
const writeKey = randomBytes(32).toString('hex');
const principalId = randomUUID();
const base = 'http://127.0.0.1:4460/api';

function rss(pid) {
  return (
    Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)])) / 1024
  ).toFixed(1);
}
async function until(fn) {
  for (let i = 0; i < 100; i++) {
    const result = await fn();
    if (result) return result;
    await wait(40);
  }
  throw Error('Wait condition failed');
}
async function stop(child, signal = 'SIGTERM') {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill(signal);
  await exited;
}
async function web(path, { token, body, method, status = 200 } = {}) {
  const res = await fetch(base + path, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    signal: AbortSignal.timeout(5000),
    headers: {
      'X-API-Key': key,
      ...(token ? { 'X-Memory-Session': token } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const value = res.status === 204 ? undefined : await res.json();
  assert.equal(res.status, status, path + ' ' + JSON.stringify(value));
  return value;
}

test('actual Unix socket approval, PostgreSQL ticket writes and interrupted checkpoint recovery', async (t) => {
  const pool = new Pool({ connectionString: database, max: 2 });
  t.after(() => pool.end());
  const directory = await mkdtemp(join(process.cwd(), '.p13-local.'));
  const socketPath = join(directory, 'p13.sock');
  let child;
  t.after(async () => {
    if (child) await stop(child, 'SIGKILL');
    await rm(directory, { recursive: true });
  });
  async function boot(config = {}, pauseAfterCommit = false) {
    await unlink(socketPath).catch(() => undefined);
    const code = pauseAfterCommit
      ? `
      require('reflect-metadata');
      const { ApprovalService } = require('./dist/approvals/approval.service');
      const execute = ApprovalService.prototype.execute;
      ApprovalService.prototype.execute = async function (...args) {
        const result = await execute.apply(this, args);
        if (result === 'executed') process.kill(process.pid, 'SIGSTOP');
        return result;
      };
      require('./dist/main');
    `
      : "require('./dist/main')";
    child = spawn(process.execPath, ['-e', code], {
      env: {
        ...process.env,
        DATABASE_URL: database,
        API_PORT: '4460',
        NODE_ENV: 'verification',
        MEMORY_ENABLED: 'true',
        COLLECTIONS_API_KEY: key,
        MCP_HTTP_ENABLED: 'false',
        MCP_CLIENT_ENABLED: 'false',
        WORKFLOW_EXTERNAL_AI_ENABLED: 'false',
        WEB_RESEARCH_PROVIDER: '',
        LANGCHAIN_TRACING: '',
        P13_LOCAL_WRITES_ENABLED: 'false',
        ...config,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let logs = '';
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (data) => {
        logs = (logs + data).slice(-3000);
      });
    try {
      await until(async () => {
        if (child.exitCode !== null) throw Error('API exited');
        try {
          return (await fetch(base + '/health')).ok;
        } catch {
          return false;
        }
      });
    } catch (error) {
      throw Error(logs, { cause: error });
    }
  }

  const local = (
    path,
    { token, body, status = 200, secret = writeKey, extra = {} } = {},
  ) =>
    new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = request(
        {
          socketPath,
          path,
          method: body === undefined ? 'GET' : 'POST',
          headers: {
            'X-API-Key': key,
            'X-Verification-Write-Key': secret,
            ...(token ? { 'X-Memory-Session': token } : {}),
            ...(payload
              ? {
                  'Content-Type': 'application/json',
                  'Content-Length': Buffer.byteLength(payload),
                }
              : {}),
            ...extra,
          },
        },
        (res) => {
          let chunks = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            chunks += chunk;
          });
          res.on('end', () => {
            try {
              const value = JSON.parse(chunks);
              assert.equal(res.statusCode, status, path + ' ' + chunks);
              resolve(value);
            } catch (error) {
              reject(error);
            }
          });
        },
      );
      req.on('error', reject);
      req.setTimeout(18000, () => req.destroy(Error('Unix request timed out')));
      req.end(payload);
    });

  await boot();
  await assert.rejects(local('/bad'), { code: 'ENOENT' });
  const collectionId = (
    await web('/collections', {
      body: { name: 'P13 isolated ' + randomUUID() },
      status: 201,
    })
  ).id;
  const otherCollection = (
    await web('/collections', {
      body: { name: 'P13 isolated ' + randomUUID() },
      status: 201,
    })
  ).id;
  const session = async (id) =>
    (await web('/memory/sessions', { body: { collectionId: id }, status: 201 }))
      .token;
  const token = await session(collectionId);
  const otherToken = await session(collectionId);
  const foreignToken = await session(otherCollection);
  const conversation = (
    await web('/memory/conversations', { body: {}, token, status: 201 })
  ).id;
  const otherConversation = (
    await web('/memory/conversations', {
      body: {},
      token: otherToken,
      status: 201,
    })
  ).id;
  const foreignConversation = (
    await web('/memory/conversations', {
      body: {},
      token: foreignToken,
      status: 201,
    })
  ).id;
  const path = '/conversations/' + conversation + '/approvals';
  const config = {
    P13_LOCAL_WRITES_ENABLED: 'true',
    P13_SOCKET_DIR: directory,
    P13_PRINCIPAL_ID: principalId,
    P13_COLLECTION_ID: collectionId,
    P13_SESSION_SHA256: createHash('sha256').update(token).digest('hex'),
    P13_WRITE_KEY: writeKey,
  };
  await web('/workflows/run', {
    body: {
      collectionId,
      question: 'write bypass',
      workflow: 'action',
      action: { name: 'create_ticket', arguments: {} },
    },
    status: 400,
  });
  await web(path, { token, body: {}, status: 404 });
  await stop(child);
  await boot(config);
  const before = rss(child.pid);
  await local(path, { token, secret: key, status: 401 });
  await local(path, {
    token,
    extra: { 'X-Forwarded-For': '127.0.0.1' },
    status: 401,
  });
  await local(path, { token: otherToken, status: 401 });
  await local(path, { token: foreignToken, status: 401 });
  await local('/conversations/' + otherConversation + '/approvals', {
    token,
    status: 404,
  });
  await local('/conversations/' + foreignConversation + '/approvals', {
    token,
    status: 404,
  });

  const start = (title) => ({
    idempotencyKey: randomUUID(),
    proposal: {
      tool: 'create_ticket',
      arguments: {
        title: 'P13 verification ' + title,
        description: 'Disposable integration fixture',
      },
    },
  });
  const propose = (input, status = 200) =>
    local(path, { token, body: input, status });
  const command = (id, operation, status = 200, body = {}) =>
    local(path + '/' + id + '/' + operation, { token, body, status });
  const count = async () =>
    Number(
      (
        await pool.query(
          'SELECT count(*) FROM support_tickets WHERE collection_id=$1',
          [collectionId],
        )
      ).rows[0].count,
    );
  const read = async (id) =>
    (
      await pool.query(
        'SELECT status, "threadId", "graphDone" FROM ticket_approvals WHERE id=$1',
        [id],
      )
    ).rows[0];

  const input = start('create');
  const proposalStart = performance.now();
  const created = await propose(input);
  const proposalMs = performance.now() - proposalStart;
  assert.equal(created.workflowStatus, 'waiting_for_approval');
  assert.equal((await propose(input)).id, created.id);
  assert.equal(await count(), 0);
  await command(created.id, 'resume', 409);
  await command(created.id, 'approve', 400, { arguments: {} });
  const pending = await read(created.id);
  assert.ok(
    Number(
      (
        await pool.query(
          'SELECT count(*) FROM workflow_checkpoints.checkpoints WHERE thread_id=$1',
          [pending.threadId],
        )
      ).rows[0].count,
    ),
  );
  await stop(child, 'SIGKILL');
  await boot(config);
  const approvalStart = performance.now();
  assert.equal((await command(created.id, 'approve')).status, 'approved');
  const approvalMs = performance.now() - approvalStart;
  assert.equal((await command(created.id, 'approve')).status, 'approved');
  const transactionStart = performance.now();
  const result = await command(created.id, 'resume');
  const transactionMs = performance.now() - transactionStart;
  assert.equal(result.status, 'executed');
  assert.equal(result.workflowStatus, 'finished');
  assert.equal(await count(), 1);
  assert.equal(
    (await command(created.id, 'resume')).receipt.id,
    result.receipt.id,
  );

  const ticket = await local(
    '/conversations/' + conversation + '/tickets/' + result.receipt.id,
    { token },
  );
  const updateInput = {
    idempotencyKey: randomUUID(),
    proposal: {
      tool: 'update_ticket',
      arguments: {
        ticketId: ticket.id,
        version: ticket.version,
        status: 'IN_PROGRESS',
        title: 'P13 verification updated',
      },
    },
  };
  const update = await propose(updateInput);
  const stale = await propose({ ...updateInput, idempotencyKey: randomUUID() });
  await command(update.id, 'approve');
  assert.equal((await command(update.id, 'resume')).receipt.version, 1);
  await command(stale.id, 'approve');
  assert.equal((await command(stale.id, 'resume')).status, 'failed');
  assert.equal(
    (
      await pool.query('SELECT status FROM support_tickets WHERE id=$1', [
        ticket.id,
      ])
    ).rows[0].status,
    'IN_PROGRESS',
  );

  for (const [decision, outcome] of [
    ['reject', 'rejected'],
    ['revoke', 'revoked'],
    ['expire', 'expired'],
    ['tamper', 'failed'],
  ]) {
    const row = await propose(start(decision));
    if (decision === 'revoke' || decision === 'tamper')
      await command(row.id, 'approve');
    if (decision === 'expire') {
      await pool.query(
        'UPDATE ticket_approvals SET "expiresAt"=now()-interval \'1 second\' WHERE id=$1',
        [row.id],
      );
      await command(row.id, 'approve', 409);
    } else if (decision === 'tamper') {
      const change =
        "UPDATE ticket_approvals SET arguments=jsonb_set(arguments,'{title}',to_jsonb('edited'::text)) WHERE id=$1";
      await assert.rejects(
        pool.query(change, [row.id]),
        /binding is immutable/,
      );
      // A disposable database owner bypasses the trigger to exercise defense in depth.
      await pool.query(
        'ALTER TABLE ticket_approvals DISABLE TRIGGER ticket_approval_binding_immutable',
      );
      try {
        await pool.query(change, [row.id]);
      } finally {
        await pool.query(
          'ALTER TABLE ticket_approvals ENABLE TRIGGER ticket_approval_binding_immutable',
        );
      }
    } else await command(row.id, decision);
    assert.equal((await command(row.id, 'resume')).status, outcome);
    assert.equal(await count(), 1);
  }

  const crash = await propose(start('pre-commit'));
  await command(crash.id, 'approve');
  await pool.query(`CREATE OR REPLACE FUNCTION p13_test_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.event='executed' THEN
        PERFORM pg_advisory_xact_lock(130099);
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER p13_test_audit BEFORE INSERT ON ticket_approval_audit FOR EACH ROW EXECUTE FUNCTION p13_test_audit();`);
  const blocker = await pool.connect();
  await blocker.query('SELECT pg_advisory_lock(130099)');
  let hung;
  try {
    hung = command(crash.id, 'resume').catch(() => undefined);
    await until(
      async () =>
        (
          await pool.query(
            "SELECT 1 FROM pg_locks WHERE locktype='advisory' AND objid=130099 AND NOT granted",
          )
        ).rowCount,
    );
    assert.equal(await count(), 1);
    await command(crash.id, 'resume', 409);
    await command(crash.id, 'revoke', 409);
    await web('/memory/conversations/' + conversation, {
      token,
      method: 'DELETE',
      status: 409,
    });
    await stop(child, 'SIGKILL');
  } finally {
    await blocker.query('SELECT pg_advisory_unlock(130099)');
    blocker.release();
  }
  await hung;
  assert.equal(await count(), 1);
  assert.equal((await read(crash.id)).status, 'approved');
  await pool.query('DROP TRIGGER p13_test_audit ON ticket_approval_audit');
  await boot(config);
  const recoveryStart = performance.now();
  assert.equal((await command(crash.id, 'resume')).status, 'executed');
  const recoveryMs = performance.now() - recoveryStart;
  assert.equal(await count(), 2);

  const rollback = await propose(start('rollback'));
  await command(rollback.id, 'approve');
  await pool.query(`CREATE OR REPLACE FUNCTION p13_test_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.event='executed' THEN RAISE EXCEPTION 'controlled test failure'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER p13_test_audit BEFORE INSERT ON ticket_approval_audit FOR EACH ROW EXECUTE FUNCTION p13_test_audit();`);
  await command(rollback.id, 'resume', 503);
  assert.equal(await count(), 2);
  assert.equal((await read(rollback.id)).status, 'approved');
  await pool.query('DROP TRIGGER p13_test_audit ON ticket_approval_audit');
  await command(rollback.id, 'revoke');

  const committed = await propose(start('post-commit'));
  await command(committed.id, 'approve');
  await stop(child);
  await boot(config, true);
  const frozen = command(committed.id, 'resume').catch(() => undefined);
  await until(async () => (await read(committed.id)).status === 'executed');
  assert.equal((await read(committed.id)).graphDone, false);
  assert.equal(await count(), 3);
  await stop(child, 'SIGKILL');
  await frozen;
  await boot(config);
  const retryStart = performance.now();
  const recovered = await command(committed.id, 'resume');
  const reconcileMs = performance.now() - retryStart;
  assert.equal(recovered.workflowStatus, 'finished');
  assert.equal(await count(), 3);
  assert.equal(
    (
      await pool.query(
        'SELECT count(*) FROM ticket_approval_audit WHERE "approvalId"=$1 AND event=\'recovered\'',
        [committed.id],
      )
    ).rows[0].count,
    '1',
  );
  const after = rss(child.pid);

  const pendingDeletion = await propose(start('deletion'));
  await web('/memory/conversations/' + conversation, {
    token,
    method: 'DELETE',
    status: 204,
  });
  await local(path + '/' + pendingDeletion.id, { token, status: 404 });
  assert.equal(
    (
      await pool.query(
        'SELECT outcome FROM ticket_approval_audit WHERE "approvalId"=$1 AND event=\'revoked\'',
        [pendingDeletion.id],
      )
    ).rows[0].outcome,
    'conversation_deleted',
  );
  assert.equal(await count(), 3);
  console.log('Approval API RSS before/after mixed runs MiB:', before, after);
  console.log(
    'Latency ms n=1 per operation proposal/decision/execution/pre-commit recovery/post-commit reconciliation:',
    ...[proposalMs, approvalMs, transactionMs, recoveryMs, reconcileMs].map(
      (time) => time.toFixed(1),
    ),
  );
});
