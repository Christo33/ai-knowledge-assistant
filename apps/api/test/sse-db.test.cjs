const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { randomUUID, randomBytes } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { setTimeout: wait } = require('node:timers/promises');
const { Pool } = require('pg');
const { sign } = require('jsonwebtoken');

const database = process.env.P19_TEST_DATABASE_URL;
test(
  'real PostgreSQL SSE, cancellation, disconnect, authorization and restart',
  { skip: !database, timeout: 70_000 },
  async (t) => {
    assert.match(new URL(database).pathname, /^\/p19_sse_[a-z0-9_]+$/u);
    const origin = 'http://127.0.0.1:4521',
      base = 'http://127.0.0.1:4520/api';
    const email = randomUUID() + '@example.test',
      password = randomUUID() + ' isolated verification passphrase';
    const key = randomBytes(32).toString('hex');
    const env = {
      PATH: process.env.PATH,
      NODE_ENV: 'verification',
      DATABASE_URL: database,
      API_PORT: '4520',
      SSE_ENABLED: 'true',
      SSE_HEARTBEAT_SECONDS: '1',
      SSE_ACTIVE_STREAMS: '2',
      SSE_DEADLINE_SECONDS: '5',
      SSE_DRAIN_SECONDS: '1',
      AUTH_JWT_KEY: key,
      AUTH_JWT_AUDIENCE: 'p19',
      AUTH_JWT_ISSUER: 'p19',
      AUTH_BROWSER_ORIGIN: origin,
      AUTH_LOOPBACK_INSECURE: 'true',
      P13_LOCAL_WRITES_ENABLED: 'false',
      AI_EXTERNAL_FREE_VERIFIED: 'false',
      REALTIME_ENABLED: 'true',
    };
    const pg = new Pool({ connectionString: database, max: 2 });
    let child,
      faultApp,
      output = '';
    async function stop(force = false) {
      if (!child || child.exitCode !== null || child.signalCode !== null)
        return;
      const closed = once(child, 'exit');
      child.kill(force ? 'SIGKILL' : 'SIGTERM');
      await closed;
    }
    t.after(async () => {
      await stop();
      await faultApp?.close();
      await pg.end();
    });
    async function waitFor(action) {
      for (let i = 0; i < 130; i++) {
        const result = await action();
        if (result) return result;
        await wait(50);
      }
      throw Error('condition not observed');
    }
    const boot = async () => {
      child = spawn(process.execPath, ['dist/main.js'], {
        env,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      child.stdout.on('data', (chunk) => {
        output = (output + chunk).slice(-250_000);
      });
      await waitFor(() =>
        fetch(base + '/health')
          .then((r) => r.ok)
          .catch(() => false),
      );
    };
    const rss = () =>
      Number(execFileSync('ps', ['-o', 'rss=', '-p', String(child.pid)])) /
      1024;
    execFileSync(process.execPath, ['dist/auth/admin.cli.js', 'bootstrap'], {
      env,
      input: JSON.stringify({ email, password }),
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    await boot();
    const before = rss();
    const call = async (
      path,
      { token, body, method, status = 200, headers = {} } = {},
    ) => {
      const file = body instanceof FormData;
      const response = await fetch(base + path, {
        method: method ?? (body === undefined ? 'GET' : 'POST'),
        signal: AbortSignal.timeout(8000),
        headers: {
          Origin: origin,
          'x-auth-csrf': '1',
          ...(token ? { Authorization: 'Bearer ' + token } : {}),
          ...(body !== undefined && !file
            ? { 'Content-Type': 'application/json' }
            : {}),
          ...headers,
        },
        body:
          body === undefined ? undefined : file ? body : JSON.stringify(body),
      });
      assert.equal(response.status, status, path);
      const text = await response.text();
      return {
        result: text ? JSON.parse(text) : null,
        cookie: response.headers.get('set-cookie')?.split(';')[0],
      };
    };
    const login = (address) =>
      call('/auth/login', { body: { email: address, password } });
    const admin = (await login(email)).result.accessToken;
    const provision = async () => {
      const address = randomUUID() + '@example.test';
      const user = (
        await call('/auth/users', {
          token: admin,
          body: { email: address, password },
          status: 201,
        })
      ).result;
      const auth = await login(address);
      return {
        address,
        id: user.id,
        token: auth.result.accessToken,
        cookie: auth.cookie,
      };
    };
    const owner = await provision(),
      viewer = await provision(),
      foreign = await provision(),
      timeoutUser = await provision();
    const secondSession = (await login(owner.address)).result.accessToken;
    const collection = async (user) => {
      const row = (
        await call('/collections', {
          token: admin,
          body: { name: 'p19 ' + randomUUID() },
          status: 201,
        })
      ).result;
      await call('/auth/collections/' + row.id + '/first-admin/' + user.id, {
        token: admin,
        method: 'PUT',
      });
      return row.id;
    };
    const scope = await collection(owner),
      outside = await collection(foreign);
    const role = (user, role) =>
      call('/auth/collections/' + scope + '/members/' + user.id, {
        token: owner.token,
        body: { role },
        method: 'PUT',
      });
    await role(viewer, 'viewer');
    await role(timeoutUser, 'viewer');
    const file = new FormData();
    file.append(
      'file',
      new Blob(
        [readFileSync(process.env.P19_FIXTURE_DIR + '/p16-pgvector-README.md')],
        { type: 'text/plain' },
      ),
      'private-fixture-label.txt',
    );
    const doc = (
      await call('/collections/' + scope + '/documents', {
        token: owner.token,
        body: file,
        status: 202,
      })
    ).result;
    await waitFor(
      async () =>
        (
          await call('/collections/' + scope + '/documents/' + doc.id, {
            token: owner.token,
          })
        ).result.job.status === 'SUCCEEDED',
    );
    const route = '/streams/' + scope;
    const open = (token, requestKey, opts = {}) =>
      fetch(base + route, {
        method: 'POST',
        signal: opts.signal ?? AbortSignal.timeout(10_000),
        headers: {
          Origin: origin,
          'X-Execution-Key': requestKey,
          'Content-Type': 'application/json',
          ...(token ? { Authorization: 'Bearer ' + token } : {}),
          ...opts.headers,
        },
        body: JSON.stringify(
          opts.body ?? { mode: 'keyword', query: 'cosine similarity' },
        ),
      });
    const { readSse } = require('../dist/streaming/sse-parser');
    const events = (response, signal = new AbortController().signal) =>
      readSse(response.body, signal);
    const status = async (token, requestKey, expected = 200) =>
      (await call(route + '/' + requestKey, { token, status: expected }))
        .result;
    const sample = performance.now();
    const completedKey = randomUUID();
    const completeResponse = await open(owner.token, completedKey);
    assert.equal(completeResponse.status, 200);
    assert.match(
      completeResponse.headers.get('content-type'),
      /^text\/event-stream; charset=utf-8/i,
    );
    assert.equal(completeResponse.headers.get('x-accel-buffering'), 'no');
    const reader = events(completeResponse);
    assert.equal((await reader.next()).value.event, 'started');
    const firstMs = performance.now() - sample,
      oneStreamRss = rss();
    const completion = (await reader.next()).value;
    assert.equal(completion.event, 'completed');
    const result = JSON.parse(completion.data).result;
    assert.equal(result.sources[0].documentId, doc.id);
    assert.ok(
      !completion.data.includes(owner.token) &&
        !completion.data.includes('cosine similarity') &&
        !completion.data.includes('private-fixture'),
    );
    assert.equal((await reader.next()).done, true);
    assert.deepEqual((await status(owner.token, completedKey)).result, result);
    assert.equal((await open(owner.token, completedKey)).status, 409);
    await status(secondSession, completedKey, 404);
    await status(viewer.token, completedKey, 404);
    await status(foreign.token, completedKey, 404);
    await call('/streams/' + outside + '/' + completedKey, {
      token: foreign.token,
      status: 404,
    });
    assert.equal((await open('invalid.jwt.token', randomUUID())).status, 401);
    assert.equal(
      (
        await open(owner.token, randomUUID(), {
          headers: { Origin: 'http://127.0.0.1:9' },
        })
      ).status,
      403,
    );
    assert.equal((await open(owner.token, 'not-a-key')).status, 400);
    assert.equal(
      (
        await open(owner.token, randomUUID(), {
          body: { mode: 'keyword', query: 'x'.repeat(9000) },
        })
      ).status,
      413,
    );
    const claims = JSON.parse(
      Buffer.from(owner.token.split('.')[1], 'base64url'),
    );
    const expired = sign(
      {
        sid: claims.sid,
        iat: Math.floor(Date.now() / 1000) - 610,
        exp: Math.floor(Date.now() / 1000) - 1,
      },
      Buffer.from(key, 'hex'),
      { subject: owner.id, issuer: 'p19', audience: 'p19' },
    );
    assert.equal((await open(expired, randomUUID())).status, 401);
    assert.equal(
      (
        await open(owner.token, randomUUID(), {
          body: {
            mode: 'generation',
            provider: 'gemini',
            prompt: 'public technical question',
          },
        })
      ).status,
      503,
    );
    const disabled = await provision();
    await role(disabled, 'viewer');
    await call('/auth/users/' + disabled.id + '/disable', {
      token: admin,
      method: 'POST',
      status: 204,
    });
    assert.equal((await open(disabled.token, randomUUID())).status, 401);

    async function locked(fn) {
      const blocker = await pg.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query(
          'LOCK TABLE document_chunks IN ACCESS EXCLUSIVE MODE',
        );
        return await fn();
      } finally {
        await blocker.query('ROLLBACK');
        blocker.release();
      }
    }
    const cancellationKey = randomUUID();
    let cancelMs, twoStreamsRssMiB;
    await locked(async () => {
      const stream = events(await open(owner.token, cancellationKey));
      assert.equal((await stream.next()).value.event, 'started');
      assert.equal((await stream.next()).value.event, 'heartbeat');
      assert.equal((await open(secondSession, randomUUID())).status, 429);
      const secondKey = randomUUID();
      const secondStream = events(await open(timeoutUser.token, secondKey));
      assert.equal((await secondStream.next()).value.event, 'started');
      twoStreamsRssMiB = rss();
      assert.equal((await open(viewer.token, randomUUID())).status, 429);
      await call(route + '/' + secondKey, {
        token: timeoutUser.token,
        method: 'DELETE',
      });
      let end;
      for await (const event of secondStream) end = event.event;
      assert.equal(end, 'cancelled');

      await call(route + '/' + cancellationKey, {
        token: secondSession,
        method: 'DELETE',
        status: 404,
      });
      const started = performance.now();
      const cancellation = await call(route + '/' + cancellationKey, {
        token: owner.token,
        method: 'DELETE',
      });
      assert.equal(cancellation.result.status, 'cancel_requested');
      let terminalEvent;
      for await (const frame of stream) terminalEvent = frame.event;
      cancelMs = performance.now() - started;
      assert.equal(terminalEvent, 'cancelled');
      assert.equal(
        (await status(owner.token, cancellationKey)).status,
        'cancelled',
      );
    });
    const interruptedKey = randomUUID();
    let disconnectMs;
    await locked(async () => {
      const abort = new AbortController();
      const stream = events(
        await open(owner.token, interruptedKey, { signal: abort.signal }),
        abort.signal,
      );
      assert.equal((await stream.next()).value.event, 'started');
      const started = performance.now();
      abort.abort();
      await stream.return();
      await waitFor(
        async () =>
          (await status(owner.token, interruptedKey)).status === 'interrupted',
      );
      disconnectMs = performance.now() - started;
    });
    const membershipKey = randomUUID();
    await locked(async () => {
      const iterator = events(await open(viewer.token, membershipKey));
      assert.equal((await iterator.next()).value.event, 'started');
      await role(viewer, null);
      const delivered = [];
      for await (const frame of iterator) delivered.push(frame.event);
      assert.ok(!delivered.includes('completed'));
      await status(viewer.token, membershipKey, 404);
    });
    await call('/auth/logout', {
      token: viewer.token,
      method: 'POST',
      headers: { Cookie: viewer.cookie },
      status: 204,
    });
    assert.equal((await open(viewer.token, randomUUID())).status, 401);
    // Start a fresh process for deadline verification after exhausting the
    // retrieval service's stricter process-wide attempt window.
    await stop();
    await boot();
    const timeoutKey = randomUUID();
    await locked(async () => {
      const stream = events(await open(timeoutUser.token, timeoutKey));
      const seen = [];
      for await (const frame of stream) seen.push(frame);
      assert.ok(seen.some((frame) => frame.event === 'heartbeat'));
      assert.equal(JSON.parse(seen.at(-1).data).code, 'timeout');
    });

    const restartKey = randomUUID();
    await locked(async () => {
      const stream = events(await open(owner.token, restartKey));
      assert.equal((await stream.next()).value.event, 'started');
      await stop(true);
      await stream.return();
    });
    await boot();
    const refresh = await call('/auth/refresh', {
      method: 'POST',
      headers: { Cookie: owner.cookie },
    });
    const refreshed = refresh.result.accessToken;
    await waitFor(
      async () =>
        (await status(refreshed, restartKey)).status === 'interrupted',
    );
    assert.equal((await open(refreshed, restartKey)).status, 409);
    assert.deepEqual((await status(refreshed, completedKey)).result, result);
    const {
      rows: [counts],
    } = await pg.query(
      'SELECT count(*)::int AS count FROM stream_executions WHERE "requestKey"=$1',
      [restartKey],
    );
    assert.equal(counts.count, 1);
    const metrics = (await call('/monitoring/operations', { token: admin }))
      .result;
    assert.ok(!output.includes(refreshed) && !output.includes(password));
    console.log(
      'P19 real SSE',
      JSON.stringify({
        beforeRssMiB: before,
        oneStreamRssMiB: oneStreamRss,
        twoStreamsRssMiB,
        firstLocalEventMs: firstMs,
        cancelMs,
        disconnectMs,
        process: metrics.process,
        postgres: metrics.operations.postgres,
      }),
    );
  },
);
