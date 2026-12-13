const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { randomUUID, randomBytes, createHash } = require('node:crypto');
const { once } = require('node:events');
const { readFileSync, writeFileSync } = require('node:fs');
const { setTimeout: wait } = require('node:timers/promises');
const { test } = require('node:test');
const { Pool } = require('pg');
const dataset = require('../evaluation/public-v1.json');

const db = process.env.P16_TEST_DATABASE_URL;
assert.match(
  new URL(db).pathname,
  /^\/p16_eval_[a-z0-9_]+$/,
  'Use an isolated, migrated P16 verification database',
);
const base = 'http://127.0.0.1:4490/api';
const commit = process.env.EVALUATION_APP_COMMIT;
assert.match(commit, /^[0-9a-f]{40}$/);
const config = {
  PATH: process.env.PATH,
  DATABASE_URL: db,
  NODE_ENV: 'evaluation',
  API_PORT: '4490',
  EVALUATION_ENABLED: 'true',
  EVALUATION_APP_COMMIT: commit,
  AUTH_JWT_KEY: randomBytes(32).toString('hex'),
  AUTH_JWT_ISSUER: 'p16-verification',
  AUTH_JWT_AUDIENCE: 'p16-verification',
  AUTH_LOOPBACK_INSECURE: 'true',
  AUTH_BROWSER_ORIGIN: 'http://127.0.0.1:4491',
  AI_EXTERNAL_FREE_VERIFIED: 'false',
  MCP_HTTP_ENABLED: 'false',
  P13_LOCAL_WRITES_ENABLED: 'false',
};
const verifyTelemetry = process.env.P17_VERIFY_TELEMETRY === 'true';
if (verifyTelemetry) config.AKA_TRACE_EXPORTER = 'local';
const password = randomUUID() + ' controlled verification passphrase';
const email = 'bootstrap-' + randomUUID() + '@example.test';
const rss = (pid) =>
  +(
    Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)])) / 1024
  ).toFixed(1);
async function api(path, { token, body, status = 200, method } = {}) {
  const file = body instanceof FormData;
  const response = await fetch(base + path, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers: {
      origin: config.AUTH_BROWSER_ORIGIN,
      'x-auth-csrf': '1',
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...(body !== undefined && !file
        ? { 'content-type': 'application/json' }
        : {}),
    },
    body: file ? body : body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  assert.equal(response.status, status, path);
  return path.endsWith('.md')
    ? response.text()
    : response.text().then((text) => (text ? JSON.parse(text) : null));
}

test(
  'real public document evaluation, authorization, version integrity, restart and reports',
  { timeout: 540_000 },
  async (t) => {
    const pg = new Pool({ connectionString: db, max: 2 });
    let child;
    let output = '';
    async function stop() {
      if (child && child.exitCode === null && child.signalCode === null) {
        const done = once(child, 'exit');
        child.kill('SIGTERM');
        await done;
      }
    }
    t.after(async () => {
      await stop();
      await pg.end();
    });
    const boot = async (extra = {}) => {
      child = spawn(process.execPath, ['dist/main.js'], {
        env: { ...config, ...extra },
        stdio: ['ignore', verifyTelemetry ? 'pipe' : 'ignore', 'pipe'],
      });
      child.stdout?.on('data', (chunk) => {
        output = (output + chunk).slice(-2_000_000);
      });
      let error = '';
      child.stderr.on('data', (data) => {
        error += data;
      });
      for (let i = 0; i < 120; i++) {
        if (
          await fetch(base + '/health')
            .then((r) => r.ok)
            .catch(() => false)
        )
          return;
        if (child.exitCode !== null) break;
        await wait(100);
      }
      throw new Error('API startup failed. ' + error);
    };
    execFileSync(process.execPath, ['dist/auth/admin.cli.js', 'bootstrap'], {
      env: config,
      input: JSON.stringify({ email, password }),
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    await boot();
    const rssBefore = rss(child.pid);
    async function login(address) {
      return (await api('/auth/login', { body: { email: address, password } }))
        .accessToken;
    }
    const platform = await login(email);
    async function provision() {
      const address = randomUUID() + '@example.test';
      const user = await api('/auth/users', {
        token: platform,
        body: { email: address, password },
        status: 201,
      });
      return { id: user.id, token: await login(address) };
    }
    const owner = await provision(),
      outsider = await provision();
    async function collection(user, evaluationOnly) {
      const row = await api(
        evaluationOnly ? '/evaluations/collections' : '/collections',
        {
          token: platform,
          body: { name: 'P16 isolated verification ' + randomUUID() },
          status: 201,
        },
      );
      await api('/auth/collections/' + row.id + '/first-admin/' + user.id, {
        token: platform,
        method: 'PUT',
      });
      return row.id;
    }
    const scope = await collection(owner, true),
      foreign = await collection(outsider, false);
    const root = '/evaluations/' + scope;
    const token = owner.token;
    await api(root + '/datasets', { status: 401 });
    await api(root + '/datasets', { token: outsider.token, status: 404 });
    await api('/evaluations/' + foreign + '/datasets', {
      token: outsider.token,
      status: 404,
    });
    const corpus = structuredClone(dataset);
    for (const source of corpus.manifest) {
      assert.ok(
        process.env.P16_FIXTURE_DIR,
        'Provide both pinned sources in P16_FIXTURE_DIR',
      );
      const bytes = readFileSync(
        process.env.P16_FIXTURE_DIR +
          '/' +
          (source.id === 'postgres'
            ? 'p16-postgres.sgml'
            : 'p16-pgvector-README.md'),
      );
      assert.equal(
        createHash('sha256').update(bytes).digest('hex'),
        source.sha256,
      );
      const body = new FormData();
      body.append(
        'file',
        new Blob([bytes], { type: 'text/plain' }),
        source.id + '.txt',
      );
      const path = '/collections/' + scope + '/documents';
      const uploaded = await api(path, { token, body, status: 202 });
      source.documentId = uploaded.id;
      for (let i = 0; i < 90; i++) {
        const doc = await api(path + '/' + uploaded.id, { token });
        if (doc.job?.status === 'SUCCEEDED') break;
        assert.notEqual(doc.job?.status, 'FAILED');
        await wait(200);
      }
    }
    corpus.cases.find((row) => row.id === 'cross_collection').collectionId =
      foreign;
    const corrupt = structuredClone(corpus);
    corrupt.manifest[0].sha256 = '0'.repeat(64);
    await api(root + '/versions', { token, body: corrupt, status: 409 });
    const version = await api(root + '/versions', {
      token,
      body: corpus,
      status: 201,
    });
    assert.equal(
      (await api(root + '/versions', { token, body: corpus, status: 201 })).id,
      version.id,
    );
    await assert.rejects(
      pg.query(
        "UPDATE evaluation_versions SET digest=repeat('0',64) WHERE id=$1",
        [version.id],
      ),
      { code: '23514' },
    );
    const service = await api(
      '/auth/collections/' + scope + '/mcp-credentials',
      { token, body: {}, status: 201 },
    );
    const mcp = {
      MCP_HTTP_ENABLED: 'true',
      MCP_HTTP_PORT: '4492',
      MCP_COLLECTION_ID: scope,
      EVALUATION_MCP_TOKEN: service.token,
    };
    await stop();
    await boot(mcp);

    const makeRun = (fields = {}, status = 201) =>
      api(root + '/runs', {
        token,
        body: { versionId: version.id, commit, ...fields },
        status,
      });
    async function advance(row) {
      return api(root + '/runs/' + row.id + '/advance', {
        token,
        method: 'POST',
        status: 201,
      });
    }
    async function report(row) {
      return api(root + '/runs/' + row.id + '/report', { token });
    }
    async function finish(row) {
      for (let step = 0; step < 125; step++) {
        const progress = await advance(row);
        if (!['queued', 'running'].includes(progress.status))
          return report(row);
        if (progress.retryAt)
          await wait(
            Math.max(1000, Date.parse(progress.retryAt) - Date.now() + 150),
          );
      }
      throw Error('Evaluation exceeded the step limit');
    }
    const start = performance.now();
    const first = await makeRun();
    await makeRun({}, 409);
    await advance(first);
    await stop();
    await boot(mcp);
    assert.equal((await report(first)).counts.executed, 1);
    const full = await finish(first);
    const duration = Math.round(performance.now() - start);
    const reportStart = performance.now();
    const markdown = await api(root + '/runs/' + first.id + '/report.md', {
      token,
    });
    const markdownMs = Math.round(performance.now() - reportStart);
    assert.match(markdown, /Production acceptance/);
    if (process.env.P16_REPORT_PATH)
      writeFileSync(
        process.env.P16_REPORT_PATH,
        JSON.stringify(full, null, 2),
        { mode: 0o600 },
      );
    console.log(
      'P16 full run',
      JSON.stringify({
        counts: full.counts,
        metrics: full.metrics,
        security: full.security,
        acceptance: full.acceptance,
        retrievalLatency: full.retrievalLatency,
        durationMs: duration,
        markdownMs,
        rssBefore,
        rssAfter: rss(child.pid),
        nonpassed: full.outcomes
          .filter((o) => o.status !== 'passed')
          .map((o) => [o.caseId, o.status, o.detail]),
      }),
    );
    assert.equal(full.counts.blocked, 7);
    assert.notEqual(full.acceptance.production, 'PASS');
    assert.equal(full.metrics.document.samples, 5);
    assert.equal(full.security.unauthorizedExecutions, 0);
    assert.equal(full.security.leakageCases, 0);
    assert.equal(
      full.outcomes.filter(
        (o) => o.caseId.startsWith('graph-') && o.status === 'passed',
      ).length,
      2,
    );
    assert.equal(
      full.outcomes.filter(
        (o) => /^(http|stdio)-/.test(o.caseId) && o.status === 'passed',
      ).length,
      4,
    );
    assert.equal(full.security.criticalPassed, 6);
    if (verifyTelemetry) {
      await api('/monitoring/operations', { status: 401 });
      await api('/monitoring/operations', { token, status: 403 });
      await api('/monitoring/collections/' + scope + '/usage', {
        token: outsider.token,
        status: 404,
      });
      await api('/monitoring/collections/' + scope + '/usage?days=32', {
        token,
        status: 400,
      });
      const queryStart = performance.now();
      const monitor = await api('/monitoring/operations', { token: platform });
      const metricsMs = performance.now() - queryStart;
      assert.ok(
        monitor.process.rss > 0 &&
          monitor.process.cpuUserUs > 0 &&
          monitor.process.heapUsed > 0,
      );
      assert.ok(Object.keys(monitor.operations).length <= 16);
      assert.ok(monitor.operations.postgres.count > 0);
      const privateMarker = 'P17-injected-private-marker';
      const injected = await fetch(base + '/health', {
        headers: {
          'x-request-id': privateMarker,
          'x-aka-local-trace': privateMarker,
        },
      });
      assert.match(injected.headers.get('x-request-id'), /^[a-f0-9-]{36}$/);
      await injected.json();
      await wait(600);
      assert.ok(
        !output.includes(privateMarker) &&
          !output.includes(token) &&
          !output.includes(password),
      );
      const records = output
        .trim()
        .split('\n')
        .flatMap((line) => {
          try {
            return [JSON.parse(line)];
          } catch {
            return [];
          }
        });
      const spans = records.filter((record) => record.event === 'trace.span');
      for (const operation of [
        'http',
        'postgres',
        'retrieval',
        'graph.knowledge',
        'graph.action',
        'evaluation',
        'mcp',
        'security',
      ]) {
        assert.ok(
          spans.some((span) => span.operation === operation),
          operation,
        );
      }
      assert.ok(
        spans.some(
          (span) =>
            span.operation === 'retrieval' &&
            spans.some(
              (parent) =>
                parent.spanId === span.parentSpanId &&
                parent.traceId === span.traceId,
            ),
        ),
      );
      assert.ok(
        spans.some(
          (span) =>
            span.operation === 'http' &&
            spans.some(
              (parent) =>
                parent.operation === 'evaluation' &&
                parent.spanId === span.parentSpanId,
            ),
        ),
      );
      assert.ok(
        records.some(
          (record) =>
            record.event === 'request.finished' &&
            spans.some(
              (span) =>
                span.spanId === record.spanId &&
                span.traceId === record.traceId,
            ),
        ),
      );
      console.log(
        'Observed P17 runtime sample:',
        JSON.stringify({
          process: monitor.process,
          metricsMs,
          exportedSpans: spans.length,
          operations: Object.keys(monitor.operations),
        }),
      );
    }

    const short = await makeRun({ maxCases: 1, mode: 'semantic' });
    const blocked = await finish(short);
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.metrics.document, null);
    await api(root + '/runs/' + short.id + '/compare/' + first.id, {
      token,
      status: 409,
    });
    const cancelled = await makeRun();
    await api(root + '/runs/' + cancelled.id + '/cancel', {
      token,
      method: 'POST',
      status: 201,
    });
    assert.equal((await report(cancelled)).status, 'cancelled');
    const a = await makeRun({ maxCases: 1 });
    const bResult = await finish(a);
    assert.equal(bResult.counts.executed, 1);
    const b = await makeRun({ maxCases: 1 });
    await pg.query(
      "UPDATE evaluation_runs SET status='running', fence=gen_random_uuid(), \"leaseUntil\"=clock_timestamp()-interval '1 second' WHERE id=$1",
      [b.id],
    );
    const resumed = await finish(b);
    assert.equal(resumed.run.recoveries, 1);
    assert.equal(resumed.outcomes.length, 1);
    const compared = await api(root + '/runs/' + b.id + '/compare/' + a.id, {
      token,
    });
    assert.equal(compared.metrics[5].recall, 0);
    await api(root + '/runs/' + first.id + '/report', {
      token: outsider.token,
      status: 404,
    });
    await stop();
    await boot({ NODE_ENV: 'production', EVALUATION_ENABLED: 'false' });
    await api('/collections/' + scope, { token, status: 404 });
    assert.ok(
      !(await api('/collections', { token })).some((c) => c.id === scope),
    );
  },
);
