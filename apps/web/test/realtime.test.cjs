const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');
const { createRequire, Module } = require('node:module');
const { readFileSync } = require('node:fs');
const { randomUUID } = require('node:crypto');
const { resolve } = require('node:path');
const { JSDOM } = require(process.env.P18_DOM_MODULE || 'jsdom');
const base = resolve(__dirname, '../../..');
const appRequire = createRequire(resolve(base, 'apps/web/package.json'));
const { transpileModule, ModuleKind } = appRequire('typescript');
const src = resolve(base, 'apps/web/src/realtime.ts');
const file = resolve(base, 'apps/web/src/realtime-compiled.cjs');
const compiled = new Module(file);
compiled.filename = file;
compiled.paths = Module._nodeModulePaths(resolve(base, 'apps/web/src'));
compiled._compile(
  transpileModule(readFileSync(src, 'utf8'), {
    compilerOptions: { module: ModuleKind.CommonJS, target: 99 },
  }).outputText,
  file,
);
const { useRealtimeResource } = compiled.exports;
const { window } = new JSDOM('<div id="root"></div>', {
  pretendToBeVisual: true,
});
global.window = window;
global.document = window.document;
const { createElement } = appRequire('react');
const { createRoot } = appRequire('react-dom/client');
const { Server } = appRequire('socket.io');
const until = async (fn) => {
  for (let i = 0; i < 120; i++) {
    if (fn()) return;
    await wait(25);
  }
  throw Error('State not observed');
};
const token = async () => 'isolated-test-token';
const scope = { resource: 'document', collectionId: randomUUID() };
(async () => {
  const api = spawn(
    process.execPath,
    [resolve(base, 'apps/api/dist/main.js')],
    {
      env: {
        PATH: process.env.PATH,
        API_PORT: '4516',
        AKA_LOG_REQUESTS: 'false',
        REALTIME_ENABLED: 'false',
      },
      stdio: 'ignore',
    },
  );
  let root = createRoot(document.getElementById('root'));
  let server;
  function View({ origin, snapshot, trace }) {
    const output = useRealtimeResource({
      origin,
      scope,
      accessToken: token,
      snapshot,
    });
    trace.push(output);
    return createElement(
      'p',
      null,
      output.transport + ':' + (output.data?.status ?? 'waiting'),
    );
  }
  try {
    const health = 'http://127.0.0.1:4516/api/health';
    for (let i = 0; i < 100; i++) {
      if (
        await fetch(health)
          .then((r) => r.ok)
          .catch(() => false)
      )
        break;
      await wait(30);
    }
    root.render(
      createElement(View, {
        origin: 'http://127.0.0.1:4516',
        snapshot: async (_token, signal) =>
          (await fetch(health, { signal })).json(),
        trace: [],
      }),
    );
    await until(() => document.body.textContent.includes('rest:ok'));
    console.log(
      'Mounted React hook recovered real API state with Socket.IO disabled.',
    );
    root.unmount();
    root = createRoot(document.getElementById('root'));
    const http = createServer();
    server = new Server(http);
    await new Promise((resolve) => http.listen(4518, '127.0.0.1', resolve));
    const ns = server.of('/realtime');
    let client;
    ns.on('connection', (socket) => {
      client = socket;
      socket.on('control', (_message, ack) => ack({ ok: true, resync: true }));
    });
    let finishOld;
    const old = new Promise((resolve) => {
      finishOld = resolve;
    });
    let reads = 0;
    const trace = [];
    root.render(
      createElement(View, {
        origin: 'http://127.0.0.1:4518',
        snapshot: () =>
          ++reads === 1 ? old : Promise.resolve({ status: 'new' }),
        trace,
      }),
    );
    await until(
      () =>
        client &&
        reads === 1 &&
        document.body.textContent.includes('socket:waiting'),
    );
    const invalidation = {
      schemaVersion: 1,
      type: 'resource.invalidated',
      ...scope,
    };
    client.emit('change', { ...invalidation, stateVersion: 2 });
    await wait(60);
    finishOld({ status: 'old' });
    await until(() => document.body.textContent.includes('socket:new'));
    client.emit('change', { ...invalidation, stateVersion: 1 });
    client.emit('change', { ...invalidation, stateVersion: 1 });
    await until(() => reads === 3);
    assert.ok(trace.every((row) => row.data?.status !== 'old'));
    console.log(
      'Isolated transport fixture verified stale snapshot suppression and duplicate coalescing.',
    );
  } finally {
    root.unmount();
    window.close();
    if (server) await server.close();
    if (api.exitCode === null) {
      const done = once(api, 'exit');
      api.kill();
      await done;
    }
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
