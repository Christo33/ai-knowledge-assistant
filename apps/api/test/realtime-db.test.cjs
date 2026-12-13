const assert = require('node:assert/strict');
const { test } = require('node:test');
const { execFileSync, spawn } = require('node:child_process');
const { randomUUID, randomBytes } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');
const { io } = require('socket.io-client');
const { sign } = require('jsonwebtoken');

const db = process.env.P18_TEST_DATABASE_URL;
test(
  'real authenticated Socket.IO, PostgreSQL invalidations and restart',
  { skip: !db, timeout: 100_000 },
  async (t) => {
    assert.match(new URL(db).pathname, /^\/p18_live_[a-z0-9_]+$/);
    const origin = 'http://127.0.0.1:4511';
    const base = 'http://127.0.0.1:4510';
    const key = randomBytes(32).toString('hex');
    const commit = process.env.P18_APP_COMMIT;
    const password = randomUUID() + ' isolated verification passphrase';
    const email = randomUUID() + '@example.test';
    Object.assign(process.env, {
      DATABASE_URL: db,
      API_PORT: '4510',
      NODE_ENV: 'evaluation',
      AUTH_JWT_KEY: key,
      AUTH_JWT_ISSUER: 'p18-tests',
      AUTH_JWT_AUDIENCE: 'p18-tests',
      AUTH_BROWSER_ORIGIN: origin,
      AUTH_LOOPBACK_INSECURE: 'true',
      REALTIME_ENABLED: 'true',
      REALTIME_CONNECTIONS: '10',
      REALTIME_REVALIDATE_SECONDS: '1',
      AI_EXTERNAL_FREE_VERIFIED: 'false',
      P13_LOCAL_WRITES_ENABLED: 'false',
      MEMORY_ENABLED: 'true',
      EVALUATION_ENABLED: 'true',
      EVALUATION_APP_COMMIT: commit,
      MCP_HTTP_ENABLED: 'false',
      AKA_LOG_REQUESTS: 'false',
    });
    const sockets = new Set();
    let app, restarted;
    t.after(async () => {
      for (const socket of sockets) socket.disconnect();
      if (
        restarted &&
        restarted.exitCode === null &&
        restarted.signalCode === null
      ) {
        const done = once(restarted, 'exit');
        restarted.kill();
        await done;
      }
      await app?.close();
    });
    require('reflect-metadata');
    const before = process.memoryUsage.rss();
    const telemetry = require('../dist/observability/telemetry');
    telemetry.initializeTelemetry();
    const { AppModule } = require('../dist/app.module');
    const { NestFactory } = require('@nestjs/core');
    const { ValidationPipe } = require('@nestjs/common');
    const { PrismaService } = require('../dist/prisma.service');
    const { SecurityService } = require('../dist/security/security.service');
    const { AuthService } = require('../dist/auth/auth.service');
    execFileSync(process.execPath, ['dist/auth/admin.cli.js', 'bootstrap'], {
      input: JSON.stringify({ email, password }),
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    app = await NestFactory.create(AppModule, { logger: false });
    app.setGlobalPrefix('api');
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    );
    await app.listen(4510, '127.0.0.1');
    const prisma = app.get(PrismaService).db;
    const beforeConnections = process.memoryUsage.rss();
    const call = async (
      path,
      { token, body, method, status = 200, headers = {} } = {},
    ) => {
      const file = body instanceof FormData;
      const response = await fetch(base + '/api' + path, {
        method: method ?? (body === undefined ? 'GET' : 'POST'),
        signal: AbortSignal.timeout(10_000),
        headers: {
          Origin: origin,
          'x-auth-csrf': '1',
          ...(token ? { authorization: 'Bearer ' + token } : {}),
          ...(body !== undefined && !file
            ? { 'content-type': 'application/json' }
            : {}),
          ...headers,
        },
        body:
          body === undefined ? undefined : file ? body : JSON.stringify(body),
      });
      assert.equal(response.status, status, path);
      const text = await response.text();
      return {
        value: text ? JSON.parse(text) : null,
        cookie: response.headers.get('set-cookie')?.split(';')[0],
      };
    };
    const login = (address) =>
      call('/auth/login', { body: { email: address, password } });
    const platform = (await login(email)).value.accessToken;
    const provision = async () => {
      const address = randomUUID() + '@example.test';
      const { value: user } = await call('/auth/users', {
        token: platform,
        body: { email: address, password },
        status: 201,
      });
      const auth = await login(address);
      return {
        address,
        id: user.id,
        token: auth.value.accessToken,
        cookie: auth.cookie,
      };
    };
    const owner = await provision(),
      peer = await provision(),
      foreign = await provision();
    const otherSession = (await login(owner.address)).value.accessToken;
    const makeCollection = async (user, evaluation = false) => {
      const { value } = await call(
        evaluation ? '/evaluations/collections' : '/collections',
        {
          token: platform,
          body: { name: 'P18 verification ' + randomUUID() },
          status: 201,
        },
      );
      await call('/auth/collections/' + value.id + '/first-admin/' + user.id, {
        token: platform,
        method: 'PUT',
      });
      return value.id;
    };
    const scope = await makeCollection(owner, true);
    const outside = await makeCollection(foreign);
    const role = (user, role) =>
      call('/auth/collections/' + scope + '/members/' + user.id, {
        token: owner.token,
        body: { role },
        method: 'PUT',
      });
    await role(peer, 'approver');
    const connect = async (
      token,
      transport = 'websocket',
      { site = origin, accept = true } = {},
    ) => {
      const socket = io(base + '/realtime', {
        transports: [transport],
        extraHeaders: { Origin: site },
        auth: { token },
        forceNew: true,
        reconnection: false,
        autoConnect: false,
        timeout: 3000,
      });
      sockets.add(socket);
      const start = performance.now();
      const outcome = new Promise((resolve) => {
        socket.once('connect', () => resolve(true));
        socket.once('connect_error', () => resolve(false));
      });
      socket.connect();
      assert.equal(await outcome, accept, transport);
      if (!accept) socket.disconnect();
      return { socket, ms: performance.now() - start };
    };
    const control = (socket, resource, collectionId = scope, extra = {}) =>
      socket.timeout(3000).emitWithAck('control', {
        action: 'subscribe',
        scope: { resource, collectionId },
        ...extra,
      });
    const watcher = (socket) => {
      const records = [];
      socket.on('change', (event) => records.push(event));
      return records;
    };
    const until = async (fn) => {
      for (let attempt = 0; attempt < 100; attempt++) {
        const found = await fn();
        if (found) return found;
        await wait(35);
      }
      throw Error('condition not observed');
    };
    const ownerConnection = await connect(owner.token);
    const ownerSocket = ownerConnection.socket;
    const ownerEvents = watcher(ownerSocket);
    const rss1 = process.memoryUsage.rss();
    const peerSocket = (await connect(peer.token, 'polling')).socket;
    const peerEvents = watcher(peerSocket);
    const otherSocket = (await connect(otherSession)).socket;
    const otherEvents = watcher(otherSocket);
    const outsider = (await connect(foreign.token)).socket;
    const platformSocket = (await connect(platform)).socket;
    const overflowSession = (await connect(owner.token)).socket;
    await connect(owner.token, 'websocket', { accept: false });
    const oversizedExit = once(overflowSession, 'disconnect');
    overflowSession.emit('control', 'x'.repeat(8500));
    await oversizedExit;
    const disallowed = (await connect(owner.token)).socket;
    const disallowedExit = once(disallowed, 'disconnect');
    disallowed.emit('create_ticket', {});
    await disallowedExit;
    const limited = (await connect(owner.token)).socket;
    for (let i = 0; i < 20; i++) {
      const response = await limited
        .timeout(1000)
        .emitWithAck('control', { room: 'forged' });
      assert.equal(response.code, 'invalid_control');
    }
    limited.emit('control', { room: 'forged' });
    await until(() => !limited.connected);
    const disabled = await provision();
    await call('/auth/users/' + disabled.id + '/disable', {
      token: platform,
      method: 'POST',
      status: 204,
    });
    await connect(disabled.token, 'websocket', { accept: false });

    await connect(owner.token, 'websocket', {
      site: 'http://127.0.0.1:7000',
      accept: false,
    });
    await connect(owner.token, 'polling', {
      site: 'http://127.0.0.1:7000',
      accept: false,
    });
    await connect(owner.token.slice(0, -10) + 'broken1234', 'websocket', {
      accept: false,
    });
    const payload = JSON.parse(
      Buffer.from(owner.token.split('.')[1], 'base64url'),
    );
    const expired = sign(
      {
        sid: payload.sid,
        iat: Math.floor(Date.now() / 1000) - 610,
        exp: Math.floor(Date.now() / 1000) - 1,
      },
      Buffer.from(key, 'hex'),
      {
        subject: owner.id,
        issuer: 'p18-tests',
        audience: 'p18-tests',
        algorithm: 'HS256',
      },
    );
    await connect(expired, 'websocket', { accept: false });
    assert.equal(ownerSocket.io.engine.transport.name, 'websocket');
    assert.equal(peerSocket.io.engine.transport.name, 'polling');
    assert.equal((await control(platformSocket, 'document')).ok, false);
    assert.equal((await control(outsider, 'document')).ok, false);
    assert.equal((await control(ownerSocket, 'document', outside)).ok, false);
    assert.equal(
      (await control(ownerSocket, 'document', scope, { room: 'forged' })).ok,
      false,
    );
    for (const resource of [
      'document',
      'workflow',
      'embedding',
      'approval',
      'evaluation',
      'budget',
      'usage',
    ])
      assert.equal((await control(ownerSocket, resource)).ok, true, resource);
    for (const resource of ['document', 'workflow', 'approval', 'usage'])
      assert.equal((await control(peerSocket, resource)).ok, true, resource);
    assert.equal((await control(otherSocket, 'workflow')).ok, true);
    assert.equal((await control(otherSocket, 'usage')).ok, true);

    const vectorSource = require('../evaluation/public-v1.json').manifest.find(
      (source) => source.id === 'pgvector',
    );
    const bytes = readFileSync(
      process.env.P18_FIXTURE_DIR + '/p16-pgvector-README.md',
    );
    const form = new FormData();
    form.append(
      'file',
      new Blob([bytes], { type: 'text/plain' }),
      'private-verification-label.txt',
    );
    const embeddingModel = await prisma.embeddingModel.create({
      data: {
        provider: 'gemini',
        name: 'p18-unconfigured-fixture',
        version: '1',
        dimensions: 4,
        taskMode: 'retrieval',
      },
    });
    await prisma.collectionEmbeddingSettings.upsert({
      where: { collectionId: scope },
      update: { activeModelId: embeddingModel.id },
      create: { collectionId: scope, activeModelId: embeddingModel.id },
    });
    const sendStart = performance.now();
    const { value: document } = await call(
      '/collections/' + scope + '/documents',
      { token: owner.token, body: form, status: 202 },
    );
    await until(() =>
      ownerEvents.find(
        (e) => e.resource === 'document' && e.resourceId === document.id,
      ),
    );
    const deliveryMs = performance.now() - sendStart;
    await until(
      async () =>
        (
          await call('/collections/' + scope + '/documents/' + document.id, {
            token: owner.token,
          })
        ).value.job.status === 'SUCCEEDED',
    );
    await until(() => ownerEvents.find((e) => e.resource === 'embedding'));
    await until(() => peerEvents.find((e) => e.resource === 'document'));
    await wait(100);
    const documentEvents = ownerEvents.filter(
      (e) => e.resource === 'document',
    ).length;
    await call('/collections/' + scope + '/documents', {
      token: owner.token,
      body: form,
      status: 409,
    });
    await wait(100);
    assert.equal(
      ownerEvents.filter((e) => e.resource === 'document').length,
      documentEvents,
    );

    assert.ok(
      await prisma.embeddingJob.count({
        where: {
          collectionId: scope,
          documentId: document.id,
          status: 'QUEUED',
        },
      }),
    );
    const caseRow = require('../evaluation/public-v1.json').cases.find(
      (row) => row.id === 'cosine',
    );
    const { value: version } = await call(
      '/evaluations/' + scope + '/versions',
      {
        token: owner.token,
        body: {
          name: 'P18 real public source',
          schemaVersion: 1,
          labelReview: 'authored_unreviewed',
          manifest: [{ ...vectorSource, documentId: document.id }],
          cases: [caseRow],
        },
        status: 201,
      },
    );
    const { value: run } = await call('/evaluations/' + scope + '/runs', {
      token: owner.token,
      body: { versionId: version.id, commit },
      status: 201,
    });
    await call('/evaluations/' + scope + '/runs/' + run.id + '/advance', {
      token: owner.token,
      method: 'POST',
      status: 201,
    });
    await until(() =>
      ownerEvents.find(
        (e) =>
          e.resource === 'evaluation' &&
          e.resourceId === run.id &&
          e.stateVersion === 1,
      ),
    );
    assert.equal(
      (
        await call('/evaluations/' + scope + '/runs/' + run.id + '/report', {
          token: owner.token,
        })
      ).value.counts.passed,
      1,
    );

    for (const question of ['multiply 6 by 7', 'cosine similarity']) {
      const workflow = question.startsWith('multiply')
        ? {
            workflow: 'action',
            action: {
              name: 'calculate',
              arguments: { operation: 'multiply', left: 6, right: 7 },
            },
          }
        : { workflow: 'knowledge' };
      const { value: result } = await call('/workflows/run', {
        token: owner.token,
        body: { collectionId: scope, question, ...workflow },
      });
      assert.equal(result.status, 'completed');
      await until(() =>
        ownerEvents.find(
          (e) =>
            e.resource === 'workflow' &&
            e.phase === 'finished' &&
            e.resourceId === result.requestId,
        ),
      );
      assert.ok(
        ownerEvents.some(
          (e) =>
            e.resourceId === result.requestId && e.phase === workflow.workflow,
        ),
      );
    }
    assert.ok(
      !peerEvents.some((e) => e.resource === 'workflow') &&
        !otherEvents.some((e) => e.resource === 'workflow'),
    );

    const { value: memory } = await call('/memory/sessions', {
      token: owner.token,
      body: { collectionId: scope },
      status: 201,
    });
    const privateHeaders = { 'x-memory-session': memory.token };
    const { value: conversation } = await call('/memory/conversations', {
      token: owner.token,
      headers: privateHeaders,
      body: {},
      status: 201,
    });
    const { value: proposal } = await call(
      '/memory/conversations/' + conversation.id + '/ticket-proposals',
      {
        token: owner.token,
        headers: privateHeaders,
        body: {
          idempotencyKey: randomUUID(),
          proposal: {
            tool: 'create_ticket',
            arguments: {
              title: 'P18 isolated proposal',
              description: 'Production execution remains disabled',
            },
          },
        },
        status: 201,
      },
    );
    await until(() =>
      peerEvents.find(
        (e) => e.resource === 'approval' && e.resourceId === proposal.id,
      ),
    );
    const approvals = '/collections/' + scope + '/ticket-approvals';
    await call(approvals + '/' + proposal.id + '/decision', {
      token: owner.token,
      body: { decision: 'approve' },
      status: 404,
    });
    const decisionsBefore = peerEvents.filter(
      (e) => e.resource === 'approval',
    ).length;
    await call(approvals + '/' + proposal.id + '/decision', {
      token: peer.token,
      body: { decision: 'reject' },
      status: 201,
    });
    await until(
      () =>
        peerEvents.filter((e) => e.resource === 'approval').length >
        decisionsBefore,
    );
    assert.equal(
      await prisma.supportTicket.count({ where: { collectionId: scope } }),
      0,
    );

    // Isolated arithmetic fixture through P17's actual ledger, with no provider request.
    const security = app.get(SecurityService);
    const actor = await app.get(AuthService).identify('Bearer ' + owner.token);
    await prisma.monetaryPolicy.create({
      data: { scope, period: 'day', limit: '0.015' },
    });
    await assert.rejects(
      security.reserve(
        security.scoped(actor, scope),
        'groq',
        'inference',
        'p18-missing',
        100,
      ),
      { code: 'monetary_budget' },
    );
    await until(() =>
      ownerEvents.find((e) => e.resource === 'usage' && !e.committed),
    );
    assert.ok(!ownerEvents.some((e) => e.resource === 'budget'));
    await prisma.providerPrice.create({
      data: {
        provider: 'groq',
        model: 'p18-math-only',
        inputPerMillion: '10',
        outputPerMillion: '20',
        requestFee: '0',
        inputLimit: 800,
        outputLimit: 100,
        effectiveAt: new Date('2020-01-01'),
        verifiedAt: new Date('2020-01-01'),
        verifiedBy: 'arithmetic-fixture',
        sourceUrl: 'https://example.test/fixture',
      },
    });
    await security.reserve(
      security.scoped(actor, scope),
      'groq',
      'inference',
      'p18-math-only',
      100,
    );
    await until(() => ownerEvents.find((e) => e.resource === 'budget'));
    assert.equal(await prisma.monetaryWarning.count({ where: { scope } }), 1);
    assert.ok(
      !peerEvents.some((e) => e.resource === 'usage') &&
        !otherEvents.some((e) => e.resource === 'usage'),
    );
    assert.ok(
      !JSON.stringify(ownerEvents).includes(owner.token) &&
        !JSON.stringify(ownerEvents).includes('private-verification-label'),
    );

    await role(peer, null);
    const seen = peerEvents.filter((e) => e.resource === 'document').length;
    const extra = new FormData();
    extra.append(
      'file',
      new Blob(['Another isolated public verification example.'], {
        type: 'text/plain',
      }),
      'verification.txt',
    );
    const { value: second } = await call(
      '/collections/' + scope + '/documents',
      { token: owner.token, body: extra, status: 202 },
    );
    await until(() =>
      ownerEvents.find(
        (e) => e.resource === 'document' && e.resourceId === second.id,
      ),
    );
    assert.equal((await control(peerSocket, 'document')).ok, false);
    assert.equal(
      peerEvents.filter((e) => e.resource === 'document').length,
      seen,
    );

    await call('/auth/logout', {
      token: peer.token,
      method: 'POST',
      headers: { Cookie: peer.cookie },
      status: 204,
    });
    await until(() => !peerSocket.connected);
    await connect(peer.token, 'websocket', { accept: false });

    const latencies = [];
    for (let i = 0; i < 5; i++) {
      const user = await provision();
      latencies.push((await connect(user.token)).ms);
    }
    assert.equal([...sockets].filter((s) => s.connected).length, 9);
    latencies.push((await connect(owner.token)).ms);
    const rss10 = process.memoryUsage.rss();
    await connect(foreign.token, 'websocket', { accept: false });
    const summary = (await call('/monitoring/operations', { token: platform }))
      .value;
    assert.equal(summary.realtime.active, 10);
    assert.ok(
      summary.operations['realtime.auth'].count > 1 &&
        summary.operations['realtime.delivery'].count > 1,
    );
    const gateway = app.get(
      require('../dist/realtime/realtime.gateway').RealtimeGateway,
    );
    assert.equal((await control(outsider, 'document', outside)).ok, true);
    const slowServerSocket = gateway.peers.get(outsider.id).socket;
    slowServerSocket.conn.transport.writable = false;
    const delayed = new FormData();
    delayed.append(
      'file',
      new Blob(['Isolated slow transport verification.'], {
        type: 'text/plain',
      }),
      'verification.txt',
    );
    await call('/collections/' + outside + '/documents', {
      token: foreign.token,
      body: delayed,
      status: 202,
    });
    await until(() => !outsider.connected);
    const authService = app.get(AuthService);
    const current = authService.current;
    authService.current = async () => {
      throw new Error('isolated authorization storage outage');
    };
    try {
      const acknowledgement = control(otherSocket, 'workflow').catch(
        () => undefined,
      );
      await until(() => !otherSocket.connected);
      await acknowledgement;
    } finally {
      authService.current = current;
    }
    for (const socket of sockets) socket.disconnect();
    await until(
      () =>
        app.get(require('../dist/realtime/realtime.gateway').RealtimeGateway)
          .peers.size === 0,
    );

    await app.close();
    app = undefined;
    restarted = spawn(process.execPath, ['dist/main.js'], {
      env: process.env,
      stdio: 'ignore',
    });
    await until(() =>
      fetch(base + '/api/health')
        .then((response) => response.ok)
        .catch(() => false),
    );
    const refreshed = await call('/auth/refresh', {
      method: 'POST',
      headers: { Cookie: owner.cookie },
    });
    const resyncStart = performance.now();
    const connectedAgain = (await connect(refreshed.value.accessToken)).socket;
    assert.equal((await control(connectedAgain, 'document')).resync, true);
    const state = await call(
      '/collections/' + scope + '/documents/' + document.id,
      { token: refreshed.value.accessToken },
    );
    assert.equal(state.value.job.status, 'SUCCEEDED');
    console.log(
      'P18 samples',
      JSON.stringify({
        rssMiB: [before, beforeConnections, rss1, rss10].map(
          (value) => value / 1048576,
        ),
        firstConnectMs: ownerConnection.ms,
        moreHandshakeMs: latencies,
        uploadToEventMs: deliveryMs,
        resyncMs: performance.now() - resyncStart,
        process: summary.process,
        postgres: summary.operations.postgres,
        realtimeAuth: summary.operations['realtime.auth'],
      }),
    );
  },
);
