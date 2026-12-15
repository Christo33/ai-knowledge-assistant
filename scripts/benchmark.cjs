const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');
const { resolve } = require('node:path');
const os = require('node:os');
const { Pool } = require('pg');
const { io } = require('socket.io-client');

async function main() {
  const database = process.env.P21_TEST_DATABASE_URL;
  assert.match(new URL(database).pathname, /^\/p21_bench_[a-z0-9_]+$/);
  const cwd = resolve(__dirname, '../apps/api');
  const env = {
    PATH: process.env.PATH,
    NODE_ENV: 'verification',
    API_PORT: '4540',
    AUTH_BROWSER_ORIGIN: 'http://127.0.0.1:4541',
    AUTH_LOOPBACK_INSECURE: 'true',
    AUTH_JWT_KEY: randomBytes(32).toString('hex'),
    AUTH_JWT_ISSUER: 'p21',
    AUTH_JWT_AUDIENCE: 'p21',
    DATABASE_URL: database,
    OBSERVABILITY_ENABLED: 'true',
    AKA_LOG_REQUESTS: 'false',
    REALTIME_ENABLED: 'true',
    SSE_ENABLED: 'true',
    AI_EXTERNAL_FREE_VERIFIED: 'false',
    P13_LOCAL_WRITES_ENABLED: 'false',
  };
  const email = randomUUID() + '@example.test';
  const password = randomUUID() + ' benchmark passphrase';
  const dist = process.env.P21_API_DIST || 'dist';
  execFileSync(process.execPath, [dist + '/auth/admin.cli.js', 'bootstrap'], {
    cwd,
    env,
    input: JSON.stringify({ email, password }),
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  const child = spawn(process.execPath, [dist + '/main.js'], {
    cwd,
    env,
    stdio: 'ignore',
  });
  const closed = once(child, 'exit');
  const base = 'http://127.0.0.1:4540/api';
  async function http(path, token, body, method, expected = 200) {
    const form = body instanceof FormData;
    const response = await fetch(base + path, {
      method: method || (body === undefined ? 'GET' : 'POST'),
      headers: {
        Origin: env.AUTH_BROWSER_ORIGIN,
        'X-Auth-CSRF': '1',
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(body && !form ? { 'Content-Type': 'application/json' } : {}),
      },
      body: form ? body : body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, expected, path);
    return expected === 204 ? null : response.json();
  }
  async function until(check) {
    for (let i = 0; i < 100; i++) {
      const value = await check();
      if (value) return value;
      await wait(100);
    }
    throw Error('readiness deadline');
  }
  try {
    await until(() => http('/health').catch(() => null));
    const idle = await measureRss(child.pid);
    const admin = (await http('/auth/login', null, { email, password }))
      .accessToken;
    const member = await http(
      '/auth/users',
      admin,
      { email: 'member-' + email, password },
      'POST',
      201,
    );
    const { id } = await http(
      '/collections',
      admin,
      { name: 'P21 disposable benchmark' },
      'POST',
      201,
    );
    await http(
      '/auth/collections/' + id + '/first-admin/' + member.id,
      admin,
      undefined,
      'PUT',
    );
    const token = (
      await http('/auth/login', null, { email: 'member-' + email, password })
    ).accessToken;
    const idleBefore = await http('/monitoring/operations', admin);
    await wait(9000);
    const idleAfter = await http('/monitoring/operations', admin);
    const idleClaims =
      (idleAfter.operations['document.job']?.count ?? 0) -
      (idleBefore.operations['document.job']?.count ?? 0);
    const ingestionStart = performance.now();
    const form = new FormData();
    form.append(
      'file',
      new Blob(['P21Anchor PostgreSQL benchmark text.'], {
        type: 'text/plain',
      }),
      'p21.txt',
    );
    const uploaded = await http(
      '/collections/' + id + '/documents',
      token,
      form,
      'POST',
      202,
    );
    await until(async () => {
      const data = await http(
        '/collections/' + id + '/documents/' + uploaded.id,
        token,
      );
      return (
        data.processing?.status === 'succeeded' ||
        data.status === 'succeeded' ||
        data.job?.status === 'SUCCEEDED'
      );
    });
    const ingestionMs = performance.now() - ingestionStart;
    const read = () => http('/collections/' + id, token);
    const monitor = () => http('/monitoring/operations', admin);
    const keyword = () =>
      http('/retrieval/search', token, {
        collectionId: id,
        query: 'P21Anchor',
        mode: 'keyword',
      });
    const workflow = () =>
      http('/workflows/run', token, {
        collectionId: id,
        question: 'P21Anchor',
        workflow: 'knowledge',
      });
    const results = {};
    results.read = await bench(read, 60, 3, 5);
    results.monitor = await bench(monitor, 30, 2, 3);
    results.keyword = await bench(keyword, 3, 1, 0);
    results.workflow = await bench(workflow, 2, 1, 0);
    const operational = await monitor();
    const active = await measureRss(child.pid);
    const pool = new Pool({
      connectionString: database,
      max: 2,
      statement_timeout: 4000,
      connectionTimeoutMillis: 3000,
    });
    let explain, connections, capacity;
    try {
      explain = (
        await pool.query(
          'EXPLAIN (ANALYZE, FORMAT JSON) SELECT document_id FROM document_processing_jobs WHERE status = $1 AND available_at <= now() ORDER BY available_at, document_id LIMIT 1',
          ['QUEUED'],
        )
      ).rows[0]['QUERY PLAN'][0];
      connections = (
        await pool.query(
          'SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database()',
        )
      ).rows[0].count;
      if (process.env.P21_CAPACITY === 'true') {
        const tokens = [token];
        for (let i = 1; i < 25; i++) {
          const name = randomUUID() + '@example.test';
          const user = await http(
            '/auth/users',
            admin,
            { email: name, password },
            'POST',
            201,
          );
          await http(
            '/auth/collections/' + id + '/members/' + user.id,
            token,
            { role: 'viewer' },
            'PUT',
          );
          tokens.push(
            (await http('/auth/login', null, { email: name, password }))
              .accessToken,
          );
        }
        capacity = await testCapacity({
          base,
          origin: env.AUTH_BROWSER_ORIGIN,
          id,
          pid: child.pid,
          tokens,
          pool,
        });
      }
    } finally {
      await pool.end();
    }
    console.log(
      JSON.stringify(
        {
          node: process.version,
          cpus: os.availableParallelism(),
          memoryMiB: os.totalmem() / 1048576,
          idle,
          active,
          ingestionMs,
          idleClaims,
          connections,
          explain: {
            plan: explain.Plan['Node Type'],
            child: explain.Plan.Plans?.[0]?.['Node Type'],
            ms: explain['Execution Time'],
          },
          capacity,
          results,
          process: operational.process,
          postgres: operational.operations?.postgres,
        },
        null,
        2,
      ),
    );
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
}

async function testCapacity({ base, origin, id, pid, tokens, pool }) {
  const websocket = [],
    sse = [];
  const sockets = [];
  try {
    for (const target of [1, 10, 25, 50]) {
      const started = performance.now();
      while (sockets.length < target) {
        const sock = io(new URL(base).origin + '/realtime', {
          transports: ['websocket'],
          extraHeaders: { Origin: origin },
          auth: { token: tokens[Math.floor(sockets.length / 2)] },
          forceNew: true,
          reconnection: false,
          autoConnect: false,
          timeout: 2500,
        });
        const open = new Promise((resolve) => {
          sock.once('connect', () => resolve(true));
          sock.once('connect_error', () => resolve(false));
        });
        sock.connect();
        if (!(await open)) {
          sock.disconnect();
          break;
        }
        sockets.push(sock);
        if ((await measureRss(pid)) > 384) break;
      }
      websocket.push({
        target,
        concurrent: sockets.filter((s) => s.connected).length,
        rampMs: performance.now() - started,
        rssMiB: await measureRss(pid),
      });
      if (sockets.length < target || (await measureRss(pid)) > 384) break;
    }
  } finally {
    sockets.forEach((sock) => sock.disconnect());
  }
  const route = base + '/streams/' + id;
  for (const target of [1, 2, 5, 10]) {
    const blocker = await pool.connect();
    const controller = new AbortController();
    try {
      await blocker.query('BEGIN');
      await blocker.query(
        "SET LOCAL idle_in_transaction_session_timeout = '5s'",
      );
      await blocker.query(
        'LOCK TABLE document_chunks IN ACCESS EXCLUSIVE MODE',
      );
      const start = performance.now();
      const admissions = await Promise.all(
        tokens.slice(1, target + 1).map(async (token) => {
          try {
            const response = await fetch(route, {
              method: 'POST',
              signal: AbortSignal.any([
                controller.signal,
                AbortSignal.timeout(1700),
              ]),
              headers: {
                Origin: origin,
                Authorization: 'Bearer ' + token,
                'X-Execution-Key': randomUUID(),
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({ mode: 'keyword', query: 'P21Anchor' }),
            });
            return response.status;
          } catch (error) {
            return error.name;
          }
        }),
      );
      const rssMiB = await measureRss(pid);
      sse.push({ target, admissions, ms: performance.now() - start, rssMiB });
      if (rssMiB > 384 || admissions.includes('TimeoutError')) break;
    } finally {
      controller.abort();
      await blocker.query('ROLLBACK').finally(() => blocker.release());
      await wait(350);
    }
  }
  return { websocket, sse };
}

async function measureRss(pid) {
  return Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)])) / 1024;
}
async function bench(operation, count, concurrency, warmup) {
  for (let i = 0; i < warmup; i++) await operation();
  const samples = [];
  let errors = 0,
    timeouts = 0,
    next = 0;
  const start = performance.now();
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next++ < count) {
        const before = performance.now();
        try {
          await operation();
          samples.push(performance.now() - before);
        } catch (error) {
          errors++;
          if (error.name === 'TimeoutError') timeouts++;
        }
      }
    }),
  );
  const ms = performance.now() - start;
  samples.sort((a, b) => a - b);
  const quantile = (p) =>
    samples.length ? samples[Math.ceil(p * samples.length) - 1] : null;
  return {
    count,
    concurrency,
    warmup,
    errors,
    timeouts,
    ms,
    requestsPerSecond: ((count - errors) * 1000) / ms,
    p50: quantile(0.5),
    p95: quantile(0.95),
    p99: quantile(0.99),
  };
}
main().catch((error) => {
  console.error(
    error.message.replace(/postgres(?:ql)?:\/\/\S+/gi, '[redacted]'),
  );
  process.exitCode = 1;
});
