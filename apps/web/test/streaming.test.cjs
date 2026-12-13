const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { createRequire, Module } = require('node:module');
const { resolve } = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');
const { JSDOM } = require(process.env.P19_DOM_MODULE || 'jsdom');

const base = resolve(__dirname, '../../..'),
  appRequire = createRequire(resolve(base, 'apps/web/package.json'));
const { buildSync } = appRequire('esbuild');
const file = resolve(base, 'apps/web/src/streaming-compiled.cjs');
const compiled = new Module(file);
compiled.filename = file;
compiled.paths = Module._nodeModulePaths(resolve(base, 'apps/web/src'));
compiled._compile(
  buildSync({
    entryPoints: [resolve(base, 'apps/web/src/streaming.ts')],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    external: ['react'],
  }).outputFiles[0].text,
  file,
);
const { useExecutionStream, consumeStream } = compiled.exports;
const { window } = new JSDOM('<main id="root"></main>', {
  pretendToBeVisual: true,
});
global.window = window;
global.document = window.document;
const { createElement } = appRequire('react'),
  { createRoot } = appRequire('react-dom/client');
const testFrame = (execution, stream, type, fields = {}, id = randomUUID()) =>
  'id: ' +
  id +
  '\nevent: ' +
  type +
  '\ndata: ' +
  JSON.stringify({
    type,
    schemaVersion: 1,
    executionId: execution,
    streamId: stream,
    ...fields,
  }) +
  '\n\n';
const result = { mode: 'keyword', sources: [] };

(async () => {
  const execution = randomUUID(),
    stream = randomUUID(),
    start = testFrame(execution, stream, 'started');
  const terminal = testFrame(execution, stream, 'completed', {
    result: {
      mode: 'generation',
      output: { answer: 'é 🧪', limitations: [] },
      usage: null,
    },
  });
  const payload = new TextEncoder().encode(
    start + start + terminal + terminal + start,
  );
  const observed = [];
  await consumeStream(
    new Response(
      new ReadableStream({
        start(c) {
          for (const byte of payload) c.enqueue(Uint8Array.of(byte));
          c.close();
        },
      }),
      { headers: { 'Content-Type': 'text/event-stream' } },
    ),
    new AbortController().signal,
    (state) => observed.push(state),
  );
  assert.deepEqual(
    observed.map((state) => state.status),
    ['running', 'completed'],
  );
  assert.equal(observed[1].result.output.answer, 'é 🧪');
  console.log(
    'Client parser fixture verified fragmented UTF-8, duplicate events and no terminal rollback.',
  );

  let posts = 0,
    statusReads = 0,
    mode = 'recover',
    active,
    requestKey,
    deletes = 0;
  const server = createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer isolated-test-credential') {
      res.statusCode = 401;
      res.end();
      return;
    }
    if (req.method === 'POST') {
      posts++;
      requestKey = req.headers['x-execution-key'];
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.write(testFrame(randomUUID(), randomUUID(), 'started'));
      active = res;
      if (mode === 'recover') setTimeout(() => res.destroy(), 20);
      return;
    }
    assert.ok(req.url.endsWith('/' + requestKey));
    if (req.method === 'DELETE') {
      deletes++;
      res.end(JSON.stringify({ status: 'cancel_requested' }));
      return;
    }
    statusReads++;
    res.end(
      JSON.stringify(
        mode === 'recover'
          ? { status: 'completed', result }
          : { status: 'cancelled' },
      ),
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const root = createRoot(document.getElementById('root'));
  const options = {
    apiBase: 'http://127.0.0.1:' + server.address().port + '/api',
    collectionId: randomUUID(),
    accessToken: async () => 'isolated-test-credential',
  };
  let actions;
  function Harness() {
    actions = useExecutionStream(options);
    const { state } = actions;
    return createElement('p', null, state.status);
  }
  async function until(predicate) {
    for (let i = 0; i < 120; i++) {
      if (predicate()) return;
      await wait(25);
    }
    throw Error('Client state was not observed');
  }
  try {
    root.render(createElement(Harness));
    await until(() => actions);
    await actions.start({ mode: 'keyword', query: 'isolated state fixture' });
    await until(() => actions.state.status === 'completed');
    assert.equal(posts, 1);
    assert.equal(statusReads, 1);
    mode = 'cancel';
    const running = actions.start({
      mode: 'keyword',
      query: 'isolated cancellation fixture',
    });
    await until(() => actions.state.status === 'running');
    await actions.cancel();
    await running;
    await until(() => actions.state.status === 'cancelled');
    assert.equal(deletes, 1);
    assert.equal(posts, 2);
    assert.equal(statusReads, 2);
    await until(() => active.destroyed);
    console.log(
      'Mounted React fixture verified REST-only recovery, one POST per execution and authorized cancel cleanup.',
    );
  } finally {
    root.unmount();
    window.close();
    active?.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
