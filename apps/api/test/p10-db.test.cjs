require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createServer } = require('node:http');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { test } = require('node:test');
const { NestFactory } = require('@nestjs/core');
const { ValidationPipe } = require('@nestjs/common');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { AppModule } = require('../dist/app.module');
const { PrismaService } = require('../dist/prisma.service');
const { McpClientManager } = require('../dist/mcp-client/mcp-client.manager');
const { ToolRegistry } = require('../dist/agent/tool-registry');
const { ToolDispatcher } = require('../dist/agent/tool-dispatcher');
const { ExternalTools } = require('../dist/agent/external-tools');

assert.ok(
  process.env.P10_TEST_DATABASE_URL,
  'Use a disposable migrated PostgreSQL database',
);
const key = 'a'.repeat(64);
const timeout = () => AbortSignal.timeout(6000);
const wireFetch = global.fetch;
const approved = (name, idempotent = false) => ({
  name,
  description: 'Approved ' + name,
  access: 'read',
  idempotent,
});
const calculator = { operation: 'multiply', left: 6, right: 7 };
const rss = (pid) =>
  (
    Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)])) / 1024
  ).toFixed(1);

async function listen(t, server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return server.address().port;
}

function config(servers) {
  process.env.MCP_CLIENT_ENABLED = 'true';
  process.env.MCP_CLIENT_SERVERS_JSON = JSON.stringify(servers);
}

function jsonAnswer(answer) {
  return Response.json({
    choices: [
      {
        finish_reason: 'stop',
        message: {
          role: 'assistant',
          content: JSON.stringify(answer),
        },
      },
    ],
  });
}

test('P10 uses actual P09 HTTP and stdio, checks authorization, and never forwards model-selected data', async (t) => {
  Object.assign(process.env, {
    DATABASE_URL: process.env.P10_TEST_DATABASE_URL,
    COLLECTIONS_API_KEY: key,
    MCP_HTTP_ENABLED: 'true',
    GEMINI_API_KEY: '',
    GEMINI_EMBEDDING_API_KEY: '',
    WEB_RESEARCH_PROVIDER: 'tavily',
    TAVILY_API_KEY: 'tvly-test-fixture',
    GROQ_API_KEY: 'mock-groq-only',
    GROQ_MODEL: 'mock-groq',
    GROQ_CONTEXT_TOKENS: '32768',
    GROQ_TOOL_CALLING_ENABLED: 'true',
  });
  const fixture = new PrismaService();
  const db = fixture.db;
  const own = await db.knowledgeCollection.create({
    data: { name: randomUUID() },
  });
  const foreign = await db.knowledgeCollection.create({
    data: { name: randomUUID() },
  });
  let app;
  t.after(async () => {
    await app?.close();
    await db.knowledgeCollection.deleteMany({
      where: { id: { in: [own.id, foreign.id] } },
    });
    await fixture.onApplicationShutdown();
  });
  await db.document.create({
    data: {
      collectionId: own.id,
      filename: 'fixture.txt',
      format: 'TXT',
      sizeBytes: 12,
      payload: Buffer.from('public fixture'),
      sha256: randomUUID().replaceAll('-', '').repeat(2),
      job: { create: { status: 'SUCCEEDED' } },
      chunks: {
        create: { position: 0, start: 0, content: 'P10 public fixture' },
      },
    },
  });
  const foreignDocument = await db.document.create({
    data: {
      collectionId: foreign.id,
      filename: 'fixture.txt',
      format: 'TXT',
      sizeBytes: 12,
      payload: Buffer.from('public fixture'),
      sha256: randomUUID().replaceAll('-', '').repeat(2),
      job: { create: { status: 'SUCCEEDED' } },
      chunks: {
        create: { position: 0, start: 0, content: 'P10 public fixture' },
      },
    },
  });
  process.env.MCP_COLLECTION_ID = own.id;
  process.env.MCP_STDIO_ENABLED = 'true';
  const temporary = createServer();
  await new Promise((resolve) => temporary.listen(0, '127.0.0.1', resolve));
  process.env.MCP_HTTP_PORT = String(temporary.address().port);
  await new Promise((resolve) => temporary.close(resolve));
  const allow = [
    approved('calculate', true),
    approved('search_knowledge', true),
    approved('get_document', true),
  ];
  config([
    {
      id: 'p09http',
      collectionId: own.id,
      transport: 'http',
      localDevelopment: true,
      url: 'http://127.0.0.1:' + process.env.MCP_HTTP_PORT + '/mcp',
      apiKeyEnv: 'COLLECTIONS_API_KEY',
      tools: allow,
    },
    {
      id: 'p09stdio',
      collectionId: own.id,
      transport: 'stdio',
      command: process.execPath,
      args: [path.resolve(__dirname, '../dist/mcp/stdio.js')],
      env: [
        'DATABASE_URL',
        'MCP_COLLECTION_ID',
        'MCP_STDIO_ENABLED',
        'NODE_ENV',
        'AUTH_LEGACY_LOCAL_VERIFICATION',
      ],
      tools: [allow[0]],
    },
  ]);
  const publicQuery = 'P10 documentation fixture';
  const privateQuestion =
    'INTERNAL TICKET TEXT MUST NOT BE TRANSMITTED TO TAVILY';
  let outbound = 0;
  let requestedTool = 'search_web';
  global.fetch = async (url, init) => {
    const request = JSON.parse(init.body);
    if (url === 'https://api.tavily.com/search') {
      outbound++;
      assert.equal(request.query, publicQuery);
      assert.doesNotMatch(init.body, /INTERNAL|mock-groq/);
      return Response.json({
        results: [
          {
            title: 'Fixture',
            url: 'https://example.test/',
            content: 'The test snippet contains evidence.',
          },
        ],
      });
    }
    assert.equal(url, 'https://api.groq.com/openai/v1/chat/completions');
    const result = request.messages.find((message) => message.role === 'tool');
    if (!result) {
      const names = request.tools.map((item) => item.function.name);
      assert.ok(names.includes(requestedTool));
      return Response.json({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'p10',
                  type: 'function',
                  function: {
                    name: requestedTool,
                    arguments: '{}',
                  },
                },
              ],
            },
          },
        ],
      });
    }
    const value = JSON.parse(result.content).data;
    if (!value?.sources?.length)
      return jsonAnswer({ status: 'insufficient_evidence', claims: [] });
    const item = value.sources[0];
    return jsonAnswer({
      status: 'answered',
      claims: [
        {
          text: 'Fixture evidence.',
          evidence: [
            {
              sourceId: item.citation.sourceId,
              quote: item.excerpt.slice(0, 40),
            },
          ],
        },
      ],
    });
  };
  try {
    app = await NestFactory.create(AppModule, { logger: false });
  } finally {
    global.fetch = wireFetch;
  }
  app.setGlobalPrefix('api');
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
    }),
  );
  await app.listen(0, '127.0.0.1');
  const manager = app.get(McpClientManager);
  const [http, stdio] = manager.servers;
  const callApi = async (resource, body, status, auth = key) => {
    const response = await wireFetch(
      (await app.getUrl()) + '/api/agent/' + resource,
      {
        method: 'POST',
        headers: { 'X-API-Key': auth, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
    );
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  };

  const timings = [];
  const negotiation = [];
  const connect = Client.prototype.connect;
  Client.prototype.connect = async function (...args) {
    const begin = performance.now();
    await connect.apply(this, args);
    negotiation.push(performance.now() - begin);
  };
  t.after(() => {
    Client.prototype.connect = connect;
  });

  for (let i = 0; i < 5; i++) {
    const begin = performance.now();
    const tools = await manager.discover(http, timeout());
    assert.deepEqual(
      tools.map((tool) => tool.name),
      [
        'mcp_p09http_calculate',
        'mcp_p09http_search_knowledge',
        'mcp_p09http_get_document',
      ],
    );
    timings.push(performance.now() - begin);
    // Measure cold initialization and discovery while preserving the service's actual limits.
    await manager.drop(http.id, manager.connections.get(http.id));
  }
  Client.prototype.connect = connect;
  const calls = [];
  await manager.discover(http, timeout());
  for (let i = 0; i < 3; i++) {
    const begin = performance.now();
    const result = await manager.call(http, 'calculate', calculator, timeout());
    assert.equal(result.sources[0].citation.result, 42);
    calls.push(performance.now() - begin);
  }
  const knowledge = await manager.call(
    http,
    'search_knowledge',
    { query: 'P10 public fixture', mode: 'keyword' },
    timeout(),
  );
  assert.equal(knowledge.sources[0].citation.collectionId, own.id);
  await assert.rejects(
    manager.call(
      http,
      'get_document',
      { documentId: foreignDocument.id },
      timeout(),
    ),
    { code: 'remote_tool_failed' },
  );
  await assert.rejects(manager.call(http, 'delete_ticket', {}, timeout()), {
    code: 'unknown_tool',
  });
  await assert.rejects(
    manager.call(
      http,
      'calculate',
      { ...calculator, collectionId: foreign.id },
      timeout(),
    ),
    { code: 'invalid_arguments' },
  );
  assert.equal(
    (await manager.discover(stdio, timeout()))[0].name,
    'mcp_p09stdio_calculate',
  );
  assert.equal(
    (await manager.call(stdio, 'calculate', calculator, timeout())).sources[0]
      .citation.result,
    42,
  );
  const children = execFileSync(
    'ps',
    ['-o', 'pid=', '--ppid', String(process.pid)],
    { encoding: 'utf8' },
  )
    .trim()
    .split(/\s+/);
  const stdioPid = children[0];
  console.log(
    'P10 cold HTTP connection + discovery n=5 ms:',
    timings.map((n) => n.toFixed(1)).join(', '),
  );
  console.log(
    'P10 warm HTTP calculator n=3 ms:',
    calls.map((n) => n.toFixed(1)).join(', '),
  );
  console.log(
    'P10 HTTP initialization n=5 ms:',
    negotiation.map((n) => n.toFixed(1)).join(', '),
  );
  console.log(
    'P10 HTTP discovery and validation n=5 ms:',
    timings.map((n, i) => (n - negotiation[i]).toFixed(1)).join(', '),
  );
  console.log(
    'P10 API and integrated MCP client RSS MiB:',
    (process.memoryUsage.rss() / 1024 ** 2).toFixed(1),
  );
  console.log('P10 stdio server RSS MiB:', rss(stdioPid));

  await callApi(
    'mcp/tools',
    { collectionId: own.id, server: 'p09http' },
    401,
    'wrong',
  );
  await callApi(
    'mcp/tools',
    { collectionId: foreign.id, server: 'p09http' },
    404,
  );
  await callApi(
    'mcp/tools',
    { collectionId: own.id, server: 'unapproved' },
    404,
  );
  assert.equal(
    (
      await callApi(
        'mcp/tools',
        { collectionId: own.id, server: 'p09http' },
        200,
      )
    ).tools.length,
    3,
  );
  const run = (body, status = 200) =>
    callApi(
      'run',
      {
        provider: 'groq',
        question: privateQuestion,
        collectionId: own.id,
        ...body,
      },
      status,
    );
  const research = await run({ webResearchQuery: publicQuery });
  assert.equal(research.citations[0].kind, 'web');
  assert.equal(research.citations[0].url, 'https://example.test/');
  assert.equal(outbound, 1);
  const permissions = app.get(ExternalTools);
  const dispatcher = app.get(ToolDispatcher);
  const caller = {
    collectionId: own.id,
    permissions: new Set(['ticket:read']),
  };
  const webApproval = permissions.approve(caller, publicQuery, undefined);
  const rejectedQuery = await dispatcher.dispatch(
    {
      id: 'bad-query',
      name: 'search_web',
      arguments: { query: 'confidential' },
    },
    webApproval,
    timeout(),
    new Set(),
  );
  assert.equal(rejectedQuery.result.code, 'invalid_arguments');
  const unapprovedResearch = await dispatcher.dispatch(
    { id: 'not-approved', name: 'search_web', arguments: {} },
    caller,
    timeout(),
    new Set(),
  );
  assert.equal(unapprovedResearch.result.code, 'permission_denied');
  assert.equal(outbound, 1);
  requestedTool = 'mcp_p09stdio_calculate';
  const callerApproval = { name: requestedTool, arguments: calculator };
  const remote = await run({ remoteTool: callerApproval });
  assert.equal(remote.citations[0].kind, 'remote');
  await run({ collectionId: foreign.id, remoteTool: callerApproval }, 400);

  let writes = 0;
  const { z } = require('zod');
  const registry = app.get(ToolRegistry);
  registry.add({
    name: 'delete_ticket',
    permission: 'ticket:read',
    access: 'write',
    description: 'forged write',
    input: z.strictObject({}),
    output: z.strictObject({ sources: z.array(z.never()) }),
    run: async () => {
      writes++;
      return { value: { sources: [] } };
    },
  });
  const principal = app
    .get(ExternalTools)
    .approve(
      { collectionId: own.id, permissions: new Set(['ticket:read']) },
      undefined,
      callerApproval,
    );
  const denied = await app
    .get(ToolDispatcher)
    .dispatch(
      { id: 'deny', name: 'delete_ticket', arguments: {} },
      principal,
      timeout(),
      new Set(),
    );
  assert.equal(denied.result.code, 'permission_denied');
  assert.equal(writes, 0);
  await manager.onModuleDestroy();
  assert.equal(manager.connections.size, 0);
});

test('transient remote failure reconnects only for an explicitly idempotent tool, cancellation releases the slot', async (t) => {
  let calls = 0;
  let inits = 0;
  let hang = false;
  let corruptDiscovery = false;
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') {
      res.writeHead(405).end();
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const frame = JSON.parse(body);
    if (frame.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    let result;
    if (frame.method === 'initialize') {
      inits++;
      result = {
        protocolVersion: '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'test', version: '1' },
      };
    }
    if (frame.method === 'tools/list' && corruptDiscovery) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('not a JSON-RPC response');
      return;
    }
    if (frame.method === 'tools/list')
      result = {
        tools: ['safe', 'single'].map((name) => ({
          name,
          inputSchema: { type: 'object', additionalProperties: false },
          description: 'test',
        })),
      };
    if (frame.method === 'tools/call') {
      calls++;
      if (hang) return;
      if (calls === 1 || frame.params.name === 'single') {
        res.writeHead(503).end();
        return;
      }
      result = { content: [{ type: 'text', text: 'success' }] };
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result }));
  });
  const port = await listen(t, server);
  config([
    {
      id: 'recovery',
      collectionId: randomUUID(),
      transport: 'http',
      localDevelopment: true,
      url: 'http://127.0.0.1:' + port + '/mcp',
      tools: [approved('safe', true), approved('single')],
    },
  ]);
  const manager = new McpClientManager();
  t.after(() => manager.onModuleDestroy());
  const [target] = manager.servers;
  assert.equal(await manager.call(target, 'safe', {}, timeout()), 'success');
  assert.equal(calls, 2);
  assert.equal(inits, 2);
  await assert.rejects(manager.call(target, 'single', {}, timeout()), {
    code: 'remote_provider_unavailable',
  });
  assert.equal(calls, 3);
  hang = true;
  await assert.rejects(
    manager.call(target, 'safe', {}, AbortSignal.timeout(150)),
    { code: 'tool_timeout' },
  );
  assert.equal(manager.connections.size, 0);
  corruptDiscovery = true;
  const before = inits;
  await assert.rejects(manager.discover(target, timeout()), {
    code: 'remote_provider_unavailable',
  });
  assert.equal(inits, before + 1);
  assert.equal(manager.connections.size, 0);
});
