const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { randomUUID, randomBytes, createHash } = require('node:crypto');
const { once } = require('node:events');
const { resolve } = require('node:path');
const {
  StdioClientTransport,
} = require('@modelcontextprotocol/sdk/client/stdio.js');
const { test } = require('node:test');
const { setTimeout: wait } = require('node:timers/promises');
const { Pool } = require('pg');
const { sign } = require('jsonwebtoken');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const {
  StreamableHTTPClientTransport,
} = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { hashPassword } = require('../dist/auth/credentials');

const DB = process.env.P14_TEST_DATABASE_URL;
assert.ok(DB, 'Use a dedicated migrated PostgreSQL database');
const base = 'http://127.0.0.1:4470/api';
const origin = 'http://127.0.0.1:4471';
const issuer = 'fixture-issuer';
const audience = 'fixture-audience';
const jwtKey = randomBytes(32).toString('hex');
const oldKey = randomBytes(32).toString('hex');
const password = 'Test passphrase – ' + randomUUID();
const replacement = 'Replacement – ' + randomUUID();
const timings = {};
const rss = (pid) =>
  Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)])) / 1024;
const hash = (value) => createHash('sha256').update(value).digest('hex');

async function measured(label, callback) {
  const start = performance.now();
  const result = await callback();
  (timings[label] ??= []).push(performance.now() - start);
  return result;
}

test('Argon2id hashing is capped to two native operations', async () => {
  const baseline = process.memoryUsage.rss();
  let peak = baseline;
  const timer = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage.rss());
  }, 2);
  try {
    const first = measured('argon2id', () => hashPassword(password));
    const second = measured('argon2id', () => hashPassword(password));
    await assert.rejects(hashPassword(password), { status: 429 });
    for (const hash of await Promise.all([first, second]))
      assert.match(hash, /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    console.log(
      'Two concurrent Argon2 operations RSS before/peak MiB:',
      (baseline / 1024 ** 2).toFixed(1),
      (peak / 1024 ** 2).toFixed(1),
    );
  } finally {
    clearInterval(timer);
  }
});

test('persistent auth, scoped ownership, approval identity and actual read-only MCP', async (t) => {
  const pg = new Pool({ connectionString: DB, max: 2 });
  t.after(() => pg.end());
  let child;
  async function close() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const done = once(child, 'exit');
    child.kill('SIGTERM');
    await done;
  }
  t.after(close);
  const config = {
    ...process.env,
    DATABASE_URL: DB,
    API_PORT: '4470',
    NODE_ENV: 'verification',
    COLLECTIONS_API_KEY: oldKey,
    AUTH_JWT_KEY: jwtKey,
    AUTH_JWT_ISSUER: issuer,
    AUTH_JWT_AUDIENCE: audience,
    AUTH_BROWSER_ORIGIN: origin,
    AUTH_LOOPBACK_INSECURE: 'true',
    AUTH_LEGACY_LOCAL_VERIFICATION: 'false',
    MEMORY_ENABLED: 'true',
    P13_LOCAL_WRITES_ENABLED: 'false',
    MCP_HTTP_ENABLED: 'false',
    MCP_CLIENT_ENABLED: 'false',
    WEB_RESEARCH_PROVIDER: '',
    WORKFLOW_EXTERNAL_AI_ENABLED: 'false',
    GEMINI_API_KEY: '',
    GROQ_API_KEY: '',
    GEMINI_EMBEDDING_API_KEY: '',
    TAVILY_API_KEY: '',
  };
  async function boot(extra = {}) {
    let logs = '';
    child = spawn(process.execPath, ['dist/main.js'], {
      env: { ...config, ...extra },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (chunk) => {
        logs = (logs + chunk).slice(-1600);
      });
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null) throw Error(logs);
      try {
        if ((await fetch(base + '/health')).ok) return;
      } catch {}
      await wait(60);
    }
    throw Error('API startup timed out ' + logs);
  }
  async function call(
    path,
    { method, token, refresh, memory, body, expected = 200, headers = {} } = {},
  ) {
    const form = body instanceof FormData;
    const res = await fetch(base + path, {
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      signal: AbortSignal.timeout(10_000),
      headers: {
        Origin: origin,
        'X-Auth-CSRF': '1',
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(refresh ? { Cookie: refresh } : {}),
        ...(memory ? { 'X-Memory-Session': memory } : {}),
        ...(body !== undefined && !form
          ? { 'Content-Type': 'application/json' }
          : {}),
        ...headers,
      },
      body: form ? body : body === undefined ? undefined : JSON.stringify(body),
    });
    const result = res.status === 204 ? undefined : await res.json();
    assert.equal(
      res.status,
      expected,
      path +
        ' HTTP ' +
        res.status +
        ' code ' +
        (result?.code ?? result?.message ?? '-'),
    );
    return {
      result,
      cookie: res.headers.get('set-cookie')?.split(';')[0],
      flags: res.headers.get('set-cookie'),
    };
  }
  const administratorEmail = 'bootstrap-' + randomUUID() + '@example.test';
  const bootstrap = execFileSync(
    process.execPath,
    ['dist/auth/admin.cli.js', 'bootstrap'],
    {
      env: config,
      input: JSON.stringify({ email: administratorEmail, password }),
    },
  );
  const platformId = JSON.parse(bootstrap).id;
  const login = (email, credential = password, expected = 200) =>
    measured('login', () =>
      call('/auth/login', { body: { email, password: credential }, expected }),
    );
  await boot();
  const before = rss(child.pid);
  await call('/collections', {
    expected: 401,
    headers: { 'X-API-Key': oldKey },
  });
  await call('/auth/login', {
    body: { email: administratorEmail, password },
    expected: 403,
    headers: { Origin: 'https://untrusted.example' },
  });
  await login(administratorEmail, 'incorrect passphrase fixture', 401);
  const platform = await login(administratorEmail.toUpperCase());
  assert.match(platform.flags, /HttpOnly/i);
  assert.match(platform.flags, /SameSite=Strict/i);
  assert.equal(platform.result.refresh, undefined);
  const platformToken = platform.result.accessToken;
  const normalized = (
    await pg.query('SELECT email,"passwordHash" FROM auth_users WHERE id=$1', [
      platformId,
    ])
  ).rows[0];
  assert.equal(normalized.email, administratorEmail);
  assert.match(normalized.passwordHash, /^\$argon2id/);
  assert.doesNotMatch(normalized.passwordHash, /Test passphrase/);
  const auth = { token: platformToken };
  const provision = async (label) => {
    const address = label + '-' + randomUUID() + '@example.test';
    const user = (
      await call('/auth/users', {
        ...auth,
        body: { email: address, password },
        expected: 201,
      })
    ).result;
    const credentials = await login(address);
    return {
      ...user,
      token: credentials.result.accessToken,
      sid: credentials.result.sessionId,
      cookie: credentials.cookie,
    };
  };
  const admin = await provision('admin');
  const viewer = await provision('viewer');
  const editor = await provision('editor');
  const approver = await provision('approver');
  const foreign = await provision('foreign');

  for (const [token, label] of [
    [platformToken + 'junk', 'tampered'],
    ['unavailable.token.value', 'malformed'],
    [
      sign({ sid: platform.result.sessionId }, Buffer.from(jwtKey, 'hex'), {
        algorithm: 'HS256',
        issuer,
        audience: 'wrong',
        subject: platformId,
        expiresIn: 60,
      }),
      'audience',
    ],
    [
      sign({ sid: platform.result.sessionId }, Buffer.from(jwtKey, 'hex'), {
        algorithm: 'HS256',
        issuer: 'wrong',
        audience,
        subject: platformId,
        expiresIn: 60,
      }),
      'issuer',
    ],
    [
      sign({ sid: platform.result.sessionId }, Buffer.from(jwtKey, 'hex'), {
        algorithm: 'HS384',
        issuer,
        audience,
        subject: platformId,
        expiresIn: 60,
      }),
      'algorithm',
    ],
    [
      sign({ sid: platform.result.sessionId }, randomBytes(32), {
        algorithm: 'HS256',
        issuer,
        audience,
        subject: platformId,
        expiresIn: 60,
      }),
      'signature',
    ],
    [
      sign({ sid: platform.result.sessionId }, Buffer.from(jwtKey, 'hex'), {
        algorithm: 'HS256',
        issuer,
        audience,
        subject: platformId,
        expiresIn: -1,
      }),
      'expired',
    ],
  ])
    await t.test('rejects JWT ' + label, () =>
      call('/auth/me', { token, expected: 401 }),
    );

  const makeCollection = async () =>
    (
      await call('/collections', {
        ...auth,
        body: { name: 'P14 test ' + randomUUID() },
        expected: 201,
      })
    ).result.id;
  const scope = await makeCollection();
  const alternate = await makeCollection();
  const assignFirst = (collection, user, expected = 200) =>
    call('/auth/collections/' + collection + '/first-admin/' + user, {
      ...auth,
      method: 'PUT',
      expected,
    });
  await assignFirst(scope, platformId, 403);
  await assignFirst(scope, admin.id);
  await assignFirst(alternate, foreign.id);
  await assignFirst(scope, foreign.id, 409);
  const membership = (actor, user, role, expected = 200) =>
    call('/auth/collections/' + scope + '/members/' + user.id, {
      token: actor.token,
      method: 'PUT',
      body: { role },
      expected,
    });
  await membership(admin, viewer, 'viewer');
  await membership(admin, editor, 'editor');
  await membership(admin, approver, 'approver');
  await membership(viewer, editor, 'admin', 404);
  await membership(admin, admin, 'viewer', 403);
  await call('/auth/users/' + admin.id + '/disable', {
    ...auth,
    body: {},
    expected: 409,
  });
  await call('/collections/' + scope, { ...auth, expected: 404 });
  await call('/collections/' + alternate, {
    token: viewer.token,
    expected: 404,
  });
  await measured('authorized collection read', () =>
    call('/collections/' + scope, { token: viewer.token }),
  );
  assert.deepEqual(
    (await call('/collections', { token: viewer.token })).result.map(
      (c) => c.id,
    ),
    [scope],
  );

  const docs = '/collections/' + scope + '/documents';
  const file = () => {
    const form = new FormData();
    form.append(
      'file',
      new Blob(['P14Fixture contains authorized indexing information.'], {
        type: 'text/plain',
      }),
      'fixture.txt',
    );
    return form;
  };
  await call(docs, { token: viewer.token, body: file(), expected: 404 });
  const doc = (
    await call(docs, { token: editor.token, body: file(), expected: 202 })
  ).result;
  for (let i = 0; i < 60; i++) {
    const state = (await call(docs + '/' + doc.id, { token: viewer.token }))
      .result.job.status;
    assert.notEqual(state, 'FAILED');
    if (state === 'SUCCEEDED') break;
    await wait(100);
  }
  const retr = await call('/retrieval/search', {
    token: viewer.token,
    body: { collectionId: scope, query: 'P14Fixture', mode: 'keyword' },
  });
  assert.match(JSON.stringify(retr.result), /P14Fixture/);
  await call('/collections/' + alternate + '/documents/' + doc.id, {
    token: foreign.token,
    expected: 404,
  });
  await call('/retrieval/search', {
    token: foreign.token,
    expected: 404,
    body: { collectionId: scope, query: 'P14Fixture', mode: 'keyword' },
  });

  const memory = async (user) =>
    (
      await call('/memory/sessions', {
        token: user.token,
        body: { collectionId: scope },
        expected: 201,
      })
    ).result.token;
  const editorMemory = await memory(editor);
  const reviewerMemory = await memory(approver);
  const viewerMemory = await memory(viewer);
  const conversation = async (user, token) =>
    (
      await call('/memory/conversations', {
        token: user.token,
        memory: token,
        body: {},
        expected: 201,
      })
    ).result.id;
  const editorConversation = await conversation(editor, editorMemory);
  const reviewerConversation = await conversation(approver, reviewerMemory);
  const viewerConversation = await conversation(viewer, viewerMemory);
  const messagePath =
    '/memory/conversations/' + editorConversation + '/messages';
  await call(messagePath, {
    token: viewer.token,
    memory: editorMemory,
    expected: 401,
  });
  await call(messagePath, {
    token: viewer.token,
    memory: viewerMemory,
    expected: 404,
  });

  const proposal = () => ({
    idempotencyKey: randomUUID(),
    proposal: {
      tool: 'create_ticket',
      arguments: {
        title: 'Verification proposal',
        description: 'Isolated fixture only',
      },
    },
  });
  async function propose(user, memory, conversation, expected = 201) {
    return (
      await call(
        '/memory/conversations/' + conversation + '/ticket-proposals',
        { token: user.token, memory, body: proposal(), expected },
      )
    ).result;
  }
  await propose(viewer, viewerMemory, viewerConversation, 404);
  const own = await propose(approver, reviewerMemory, reviewerConversation);
  const first = await propose(editor, editorMemory, editorConversation);
  const ownApprovalPath =
    '/memory/conversations/' + editorConversation + '/ticket-proposals';
  const owned = (
    await call(ownApprovalPath, { token: editor.token, memory: editorMemory })
  ).result;
  assert.ok(owned.some((row) => row.id === first.id));
  await call(ownApprovalPath, {
    token: viewer.token,
    memory: editorMemory,
    expected: 401,
  });
  await call(ownApprovalPath, {
    token: approver.token,
    memory: reviewerMemory,
    expected: 404,
  });
  assert.equal(
    (
      await call('/collections/' + scope + '/membership', {
        token: viewer.token,
      })
    ).result.role,
    'viewer',
  );
  await call('/collections/' + scope + '/membership', {
    token: foreign.token,
    expected: 404,
  });
  const approvals = '/collections/' + scope + '/ticket-approvals';
  const decision = (actor, approval, expected = 201) =>
    call(approvals + '/' + approval + '/decision', {
      token: actor.token,
      body: { decision: 'approve' },
      expected,
    });
  await decision(approver, own.id, 409);
  await decision(editor, first.id, 404);
  await decision(foreign, first.id, 404);
  const approved = await decision(approver, first.id);
  assert.equal(
    approved.result.workflowStatus,
    'decision_recorded_execution_disabled',
  );
  await assert.rejects(
    pg.query("UPDATE ticket_approvals SET status='executing' WHERE id=$1", [
      first.id,
    ]),
    { code: '23514' },
  );
  await membership(admin, approver, 'viewer');
  await decision(approver, first.id, 404);
  await membership(admin, approver, 'approver');
  await call(approvals + '/' + first.id + '/resume', {
    token: approver.token,
    body: {},
    expected: 404,
  });
  assert.equal(
    (
      await pg.query(
        'SELECT count(*) FROM support_tickets WHERE collection_id=$1',
        [scope],
      )
    ).rows[0].count,
    '0',
  );

  const legacyToken = randomBytes(32).toString('base64url');
  const rotatedMemory = randomBytes(32).toString('base64url');
  const legacy = (
    await pg.query(
      'INSERT INTO memory_sessions ("collectionId","tokenHash","keyHash","expiresAt") VALUES ($1,$2,$3,now()+interval \'1 day\') RETURNING id',
      [scope, hash(legacyToken), hash(oldKey)],
    )
  ).rows[0].id;
  await call('/memory/conversations', {
    token: viewer.token,
    memory: legacyToken,
    expected: 401,
  });
  execFileSync(process.execPath, ['dist/auth/admin.cli.js', 'claim-memory'], {
    env: config,
    input: JSON.stringify({
      userId: viewer.id,
      collectionId: scope,
      legacyToken,
      replacementToken: rotatedMemory,
      independentlyVerified: true,
    }),
  });
  await call('/memory/conversations', {
    token: viewer.token,
    memory: rotatedMemory,
  });
  assert.equal(
    (
      await pg.query('SELECT "userId" FROM memory_sessions WHERE id=$1', [
        legacy,
      ])
    ).rows[0].userId,
    viewer.id,
  );
  await call('/memory/conversations', {
    token: viewer.token,
    memory: legacyToken,
    expected: 401,
  });

  const keyA = (
    await call('/auth/collections/' + scope + '/mcp-credentials', {
      token: admin.token,
      body: {},
      expected: 201,
    })
  ).result;
  const keyB = (
    await call('/auth/collections/' + alternate + '/mcp-credentials', {
      token: foreign.token,
      body: {},
      expected: 201,
    })
  ).result;
  await close();
  await boot({
    MCP_HTTP_ENABLED: 'true',
    MCP_HTTP_PORT: '4472',
    MCP_COLLECTION_ID: scope,
  });
  await measured('authenticated after restart', () =>
    call('/auth/me', { token: editor.token }),
  );
  const transport = (token) =>
    new StreamableHTTPClientTransport(new URL('http://127.0.0.1:4472/mcp'), {
      requestInit: { headers: { 'X-API-Key': token } },
    });
  for (const secret of [keyB.token, oldKey]) {
    const client = new Client({ name: 'p14-denied', version: '1' });
    await assert.rejects(client.connect(transport(secret)));
    await client.close();
  }
  const client = new Client({ name: 'p14-reader', version: '1' });
  const stdio = new Client({ name: 'p14-stdio-reader', version: '1' });
  const verifyTelemetry = process.env.P17_VERIFY_TELEMETRY === 'true';
  let stdioLogs = '';
  const local = new StdioClientTransport({
    command: process.execPath,
    args: [resolve('dist/mcp/stdio.js')],
    env: {
      DATABASE_URL: DB,
      MCP_STDIO_ENABLED: 'true',
      MCP_COLLECTION_ID: scope,
      MCP_SERVICE_TOKEN: keyA.token,
      ...(verifyTelemetry
        ? { NODE_ENV: 'verification', AKA_TRACE_EXPORTER: 'local' }
        : {}),
    },
    stderr: verifyTelemetry ? 'pipe' : 'ignore',
  });
  local.stderr?.on('data', (chunk) => {
    stdioLogs = (stdioLogs + chunk).slice(-65_536);
  });
  try {
    await stdio.connect(local);
    assert.equal(
      (await stdio.listTools()).tools.some(
        (tool) => tool.name === 'update_ticket',
      ),
      false,
    );

    if (verifyTelemetry) {
      const result = await stdio.callTool({
        name: 'calculate',
        arguments: { operation: 'add', left: 40, right: 2 },
      });
      assert.equal(result.structuredContent.sources[0].citation.result, 42);
      await wait(600);
      assert.ok(!stdioLogs.includes(keyA.token));
      const rows = stdioLogs
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const spans = rows.filter((row) => row.event === 'trace.span');
      assert.ok(spans.some((row) => row.operation === 'mcp'));
      assert.ok(
        spans.some(
          (row) =>
            row.operation === 'postgres' &&
            spans.some(
              (parent) =>
                parent.operation === 'mcp' &&
                parent.spanId === row.parentSpanId,
            ),
        ),
      );
      console.log('Verified actual MCP stdio trace and PostgreSQL child span.');
    }
    await client.connect(transport(keyA.token));
    assert.equal(
      (await client.listTools()).tools.some(
        (tool) => tool.name === 'create_ticket',
      ),
      false,
    );
    assert.equal(
      (
        await client.callTool({
          name: 'calculate',
          arguments: { operation: 'add', left: 40, right: 2 },
        })
      ).structuredContent.sources[0].citation.result,
      42,
    );
    await call('/auth/collections/' + scope + '/mcp-credentials/' + keyA.id, {
      token: admin.token,
      method: 'DELETE',
      expected: 204,
    });
    await assert.rejects(client.listTools());
    await assert.rejects(stdio.listTools());
  } finally {
    await Promise.all([client.close(), stdio.close()]);
  }
  await call('/auth/me', { token: keyA.token, expected: 401 });

  const rotated = await measured('refresh', () =>
    call('/auth/refresh', { method: 'POST', refresh: viewer.cookie }),
  );
  assert.notEqual(viewer.cookie, rotated.cookie);
  assert.equal(rotated.result.sessionId, viewer.sid);
  await call('/auth/refresh', {
    method: 'POST',
    refresh: viewer.cookie,
    expected: 401,
  });
  await call('/auth/me', { token: rotated.result.accessToken, expected: 401 });
  if (verifyTelemetry) {
    await call('/monitoring/usage', {
      token: rotated.result.accessToken,
      expected: 401,
    });
    await call('/monitoring/collections/' + scope + '/usage', {
      token: platformToken,
      expected: 404,
    });
    await call('/monitoring/collections/' + scope + '/usage', {
      token: admin.token,
    });
  }
  await call('/auth/refresh', {
    method: 'POST',
    refresh: rotated.cookie,
    expected: 401,
  });
  assert.equal(
    (
      await pg.query(
        'SELECT count(*) FROM auth_events WHERE event=\'refresh_reuse\' AND "sessionId"=$1',
        [viewer.sid],
      )
    ).rows[0].count,
    '1',
  );

  const concurrent = await Promise.all(
    [0, 1].map(async () =>
      fetch(base + '/auth/refresh', {
        method: 'POST',
        headers: {
          Origin: origin,
          'X-Auth-CSRF': '1',
          Cookie: foreign.cookie,
        },
      }),
    ),
  );
  assert.deepEqual(
    concurrent.map((response) => response.status).sort(),
    [200, 401],
  );
  const successor = await concurrent.find((response) => response.ok).json();
  await call('/auth/me', { token: successor.accessToken, expected: 401 });
  const executionPath =
    '/memory/conversations/' + editorConversation + '/executions';
  const ownedExecution = (
    await call(executionPath, {
      token: editor.token,
      memory: editorMemory,
      body: {
        idempotencyKey: randomUUID(),
        workflow: { question: 'P14Fixture', workflow: 'knowledge' },
      },
    })
  ).result;
  assert.equal(ownedExecution.status, 'completed');
  const pending = await propose(editor, editorMemory, editorConversation);
  await membership(admin, editor, null);
  await decision(approver, pending.id, 404);
  await call(executionPath + '/' + ownedExecution.id + '/resume', {
    token: editor.token,
    memory: editorMemory,
    body: {},
    expected: 404,
  });
  await call(docs, { token: editor.token, expected: 404 });

  await call('/auth/change-password', {
    token: editor.token,
    expected: 204,
    body: { currentPassword: password, newPassword: replacement },
  });
  await call('/auth/me', { token: editor.token, expected: 401 });
  const updated = await login(editor.email, replacement);
  await call('/auth/logout', {
    token: updated.result.accessToken,
    method: 'POST',
    expected: 204,
  });
  await call('/auth/me', { token: updated.result.accessToken, expected: 401 });

  const extra = await login(approver.email);
  await call('/auth/sessions/' + approver.sid, {
    token: extra.result.accessToken,
    method: 'DELETE',
    expected: 204,
  });
  await call('/auth/me', { token: approver.token, expected: 401 });
  await call('/auth/logout-all', {
    token: extra.result.accessToken,
    method: 'POST',
    expected: 204,
  });
  await call('/auth/me', { token: extra.result.accessToken, expected: 401 });
  const enabled = await login(foreign.email);
  await call('/auth/users/' + foreign.id + '/disable', {
    ...auth,
    body: {},
    expected: 409,
  });
  const editorBeforeDisable = await login(editor.email, replacement);
  await call('/auth/users/' + editor.id + '/disable', {
    ...auth,
    body: {},
    expected: 204,
  });
  await call('/auth/me', {
    token: editorBeforeDisable.result.accessToken,
    expected: 401,
  });
  await login(editor.email, replacement, 401);
  await call('/auth/me', { token: enabled.result.accessToken });

  const limited = randomUUID() + '@example.test';
  for (let i = 0; i < 5; i++) await login(limited, password, 401);
  await login(limited, password, 429);
  console.log(
    'Auth API RSS before/after across restart MiB:',
    before.toFixed(1),
    rss(child.pid).toFixed(1),
  );
  for (const [name, values] of Object.entries(timings))
    console.log(
      'Latency',
      name,
      'n=' + values.length,
      'ms',
      values.map((n) => n.toFixed(1)).join(', '),
    );
});
