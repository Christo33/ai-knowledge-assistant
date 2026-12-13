// Mounted React integration with the actual PostgreSQL API. jsdom does not
// verify browser layout, cookie enforcement, keyboard order or accessibility.
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { randomBytes, randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { setTimeout: wait } = require('node:timers/promises');
const { resolve } = require('node:path');
const { createRequire, Module } = require('node:module');

const database = process.env.P20_TEST_DATABASE_URL;
test(
  'mounted React and the real authenticated PostgreSQL application',
  { skip: !database, timeout: 55000 },
  async (t) => {
    assert.match(new URL(database).pathname, /^\/p20_ui_[a-z0-9_]+$/u);
    const root = resolve(__dirname, '../../..'),
      apiDir = resolve(root, 'apps/api');
    const web = resolve(root, 'apps/web');
    const appRequire = createRequire(resolve(web, 'package.json'));
    const { buildSync } = appRequire('esbuild');
    const { JSDOM } = require(process.env.P20_DOM_MODULE || 'jsdom');
    const origin = 'http://127.0.0.1:4531',
      base = 'http://127.0.0.1:4530/api';
    const email = randomUUID() + '@example.test',
      outsiderEmail = randomUUID() + '@example.test',
      ownerEmail = randomUUID() + '@example.test';
    const password = randomUUID() + ' isolated dashboard passphrase';
    const env = {
      PATH: process.env.PATH,
      DATABASE_URL: database,
      API_PORT: '4530',
      NODE_ENV: 'verification',
      AUTH_JWT_KEY: randomBytes(32).toString('hex'),
      AUTH_JWT_ISSUER: 'p20-check',
      AUTH_JWT_AUDIENCE: 'p20-check',
      AUTH_BROWSER_ORIGIN: origin,
      AUTH_LOOPBACK_INSECURE: 'true',
      REALTIME_ENABLED: 'true',
      SSE_ENABLED: 'true',
      AI_EXTERNAL_FREE_VERIFIED: 'false',
      P13_LOCAL_WRITES_ENABLED: 'false',
      MEMORY_ENABLED: 'true',
      AKA_LOG_REQUESTS: 'false',
    };
    execFileSync(process.execPath, ['dist/auth/admin.cli.js', 'bootstrap'], {
      cwd: apiDir,
      env,
      input: JSON.stringify({ email, password }),
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    const child = spawn(process.execPath, ['dist/main.js'], {
      cwd: apiDir,
      env,
      stdio: 'ignore',
    });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const closed = once(child, 'exit');
        child.kill();
        await closed;
      }
    });
    const nativeFetch = global.fetch;
    const until = async (predicate, description) => {
      for (let i = 0; i < 180; i++) {
        const value = await predicate();
        if (value) return value;
        await wait(35);
      }
      throw Error(
        description +
          ': ' +
          (global.document?.querySelector('[role=alert]')?.textContent ?? ''),
      );
    };
    await until(
      () =>
        nativeFetch(base + '/health')
          .then((r) => r.ok)
          .catch(() => false),
      'API failed to start',
    );
    const initialRss =
      Number(execFileSync('ps', ['-o', 'rss=', '-p', String(child.pid)])) /
      1024;
    async function api(path, { token, body, method, status = 200 } = {}) {
      const form = body instanceof FormData;
      const response = await nativeFetch(base + path, {
        method: method ?? (body === undefined ? 'GET' : 'POST'),
        headers: {
          Origin: origin,
          'X-Auth-CSRF': '1',
          ...(token ? { Authorization: 'Bearer ' + token } : {}),
          ...(body && !form ? { 'Content-Type': 'application/json' } : {}),
        },
        body: form ? body : body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(response.status, status, path);
      return status === 204 ? null : response.json();
    }
    const platform = (await api('/auth/login', { body: { email, password } }))
      .accessToken;
    const owner = await api('/auth/users', {
      token: platform,
      body: { email: ownerEmail, password },
      status: 201,
    });
    const outsider = await api('/auth/users', {
      token: platform,
      body: { email: outsiderEmail, password },
      status: 201,
    });
    const collection = await api('/collections', {
      token: platform,
      body: { name: 'P20 private verification collection' },
      status: 201,
    });
    await api(
      '/auth/collections/' + collection.id + '/first-admin/' + owner.id,
      { token: platform, method: 'PUT' },
    );
    const foreign = await api('/collections', {
      token: platform,
      body: { name: 'P20 other collection' },
      status: 201,
    });
    await api(
      '/auth/collections/' + foreign.id + '/first-admin/' + outsider.id,
      { token: platform, method: 'PUT' },
    );
    const ownerToken = (
      await api('/auth/login', { body: { email: ownerEmail, password } })
    ).accessToken;
    const outsiderToken = (
      await api('/auth/login', { body: { email: outsiderEmail, password } })
    ).accessToken;
    assert.equal(
      (
        await api('/collections/' + collection.id + '/membership', {
          token: ownerToken,
        })
      ).role,
      'admin',
    );
    await api('/collections/' + collection.id + '/membership', {
      token: outsiderToken,
      status: 404,
    });

    const dom = new JSDOM('<!doctype html><main id="root"></main>', {
      url: origin + '/#/documents',
      pretendToBeVisual: true,
    });
    const window = dom.window;
    global.window = window;
    global.location = window.location;
    global.requestAnimationFrame = window.requestAnimationFrame.bind(window);
    global.cancelAnimationFrame = window.cancelAnimationFrame.bind(window);
    global.document = window.document;
    for (const key of [
      'HTMLElement',
      'HTMLInputElement',
      'Element',
      'Node',
      'DocumentFragment',
      'MouseEvent',
      'Event',
      'MutationObserver',
    ])
      global[key] = window[key];
    window.matchMedia = () => ({
      matches: false,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
    });
    window.confirm = () => true;
    let cookie = '',
      syncReads = 0;
    global.fetch = async (input, init = {}) => {
      const headers = new Headers(init.headers);
      headers.set('Origin', origin);
      if (init.credentials === 'include' && cookie)
        headers.set('Cookie', cookie);
      const response = await nativeFetch(input, { ...init, headers });
      if (init.credentials === 'include' && response.headers.has('set-cookie'))
        cookie = response.headers.get('set-cookie').split(';')[0];
      if (String(input).endsWith('/auth/refresh')) syncReads++;
      return response;
    };
    t.after(() => {
      global.fetch = nativeFetch;
      dom.window.close();
    });
    const page = buildSync({
      entryPoints: [resolve(web, 'src/main.tsx')],
      bundle: true,
      write: false,
      format: 'cjs',
      platform: 'browser',
      external: [
        'react',
        'react-dom',
        'react-dom/client',
        'react/jsx-runtime',
        'socket.io-client',
      ],
      loader: { '.css': 'empty' },
      define: { 'import.meta.env.VITE_API_URL': JSON.stringify(base) },
    }).outputFiles[0].text;
    const file = resolve(web, 'src/dashboard-test.cjs');
    const mod = new Module(file);
    mod.filename = file;
    mod.paths = Module._nodeModulePaths(resolve(web, 'src'));
    const reactDom = appRequire('react-dom/client');
    let app;
    const createRoot = reactDom.createRoot;
    reactDom.createRoot = (...args) => {
      app = createRoot(...args);
      return app;
    };
    t.after(() => {
      app?.unmount();
      reactDom.createRoot = createRoot;
    });
    const get = (selector) => document.querySelector(selector);
    const has = (content) => document.body.textContent.includes(content);
    const change = (selector, value) => {
      const input = get(selector);
      const proto =
        input.tagName === 'TEXTAREA'
          ? window.HTMLTextAreaElement.prototype
          : window.HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(input, value);
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    };
    const click = (name) =>
      [...document.querySelectorAll('button')]
        .find((node) => node.textContent.trim() === name)
        ?.click();
    const authenticate = async (address) => {
      await until(() => get('input[type=email]'), 'Sign-in did not render');
      change('input[type=email]', address);
      change('input[type=password]', password);
      await wait(20);
      click('Sign in');
    };
    const start = performance.now();
    mod._compile(page, file);
    await authenticate(ownerEmail);
    await until(
      () =>
        has('P20 private verification collection') && get('input[type=file]'),
      'Protected knowledge page not observed',
    );
    const navigationMs = performance.now() - start;
    const privateFilename = 'p20-<svg-onload=verification>.txt';
    const upload = get('input[type=file]');
    Object.defineProperty(upload, 'files', {
      value: [
        new File(
          ['P20UniqueKeyword PostgreSQL authenticated upload.'],
          privateFilename,
          { type: 'text/plain' },
        ),
      ],
    });
    upload.dispatchEvent(new window.Event('change', { bubbles: true }));
    await wait(35);
    click('Upload document');
    await until(
      () => has('Upload accepted.'),
      'Upload did not use the real ingestion endpoint',
    );
    await until(
      () => has('succeeded') && has('p20-'),
      'Authoritative documents did not update',
    );
    assert.equal(document.querySelector('svg[onload]'), null);
    window.location.hash = '#/chat';
    await until(
      () => get('textarea[placeholder="Find information in this collection"]'),
      'Chat route did not mount',
    );
    change(
      'textarea[placeholder="Find information in this collection"]',
      'P20UniqueKeyword',
    );
    await wait(35);
    click('Search');
    await until(
      () => has('Retrieved references') && has('P20UniqueKeyword'),
      'Real search results did not render',
    );
    click('Open conversations');
    await until(
      () => has('No conversations in this memory session.'),
      'Memory session list did not load',
    );
    click('New conversation');
    await until(
      () => has('Run and save to conversation'),
      'New conversation was not available',
    );
    const questionLabel = [...document.querySelectorAll('label')].find(
      (e) => e.textContent.trim() === 'Search in this conversation',
    );
    change('#' + CSSId(questionLabel.htmlFor), 'P20UniqueKeyword');
    await wait(35);
    click('Run and save to conversation');
    await until(
      () => has('Saved execution') && has('P20UniqueKeyword'),
      'Durable execution history did not render',
    );
    window.location.hash = '#/workflows';
    await until(() => has('Run workflow'), 'Workflow route did not mount');
    const workflowQuestion = [...document.querySelectorAll('label')].find(
      (e) => e.textContent.trim() === 'Question',
    );
    change('#' + CSSId(workflowQuestion.htmlFor), 'P20UniqueKeyword');
    await wait(35);
    click('Run workflow');
    await until(
      () => has('Execution result') && has('P20UniqueKeyword'),
      'Explicit keyword workflow did not return actual evidence',
    );
    window.location.hash = '#/approvals';
    await until(
      () => has('Load read-only tickets'),
      'Ticket view did not mount',
    );
    click('Load read-only tickets');
    await until(
      () => has('No ticket records returned.'),
      'Read-only ticket query did not return a genuine empty result',
    );
    window.location.hash = '#/monitoring';
    await until(
      () => has('No usage records in this range.'),
      'Actual usage state did not render',
    );
    assert.ok(
      !has('API process'),
      'A collection administrator saw platform operations',
    );
    window.location.hash = '#/evaluation';
    await until(
      () => has('Evaluation is available to administrators'),
      'Normal collection could open evaluation',
    );
    assert.equal(syncReads, 1);
    get('[aria-label="Account menu"]').click();
    await until(
      () =>
        [...document.querySelectorAll('[role=menuitem]')].some(
          (e) => e.textContent.trim() === 'Sign out',
        ),
      'Account menu unavailable',
    );
    [...document.querySelectorAll('[role=menuitem]')]
      .find((e) => e.textContent.trim() === 'Sign out')
      .click();
    await until(
      () => get('input[type=email]'),
      'Sign-out did not remove the protected view',
    );
    await until(
      () => cookie.endsWith('='),
      'The API did not clear its refresh cookie',
    );
    await authenticate(outsiderEmail);
    await until(
      () => has('P20 other collection'),
      'Account switch did not load a new scope',
    );
    assert.ok(
      !has('P20 private verification collection') && !has('P20UniqueKeyword'),
    );
    const finalRss =
      Number(execFileSync('ps', ['-o', 'rss=', '-p', String(child.pid)])) /
      1024;
    console.log(
      'P20 mounted React live API',
      JSON.stringify({
        navigationMs,
        initialRssMiB: initialRss,
        afterWorkRssMiB: finalRss,
      }),
    );
  },
);

function CSSId(value) {
  return value.replaceAll(':', '\\:');
}
