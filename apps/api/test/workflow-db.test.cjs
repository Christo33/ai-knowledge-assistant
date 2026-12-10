require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createServer } = require('node:net');
const { test } = require('node:test');
const { setTimeout: wait } = require('node:timers/promises');
const { ValidationPipe } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { AppModule } = require('../dist/app.module');
const { PrismaService } = require('../dist/prisma.service');
const { WorkflowService } = require('../dist/workflows/workflow.service');

assert.ok(
  process.env.P11_TEST_DATABASE_URL,
  'Use a dedicated migrated PostgreSQL database',
);
const key = randomUUID().replaceAll('-', '').repeat(2);
const rss = () => (process.memoryUsage.rss() / 1024 ** 2).toFixed(1);

async function mcpPort() {
  const socket = createServer();
  await new Promise((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  return port;
}

async function boot(options) {
  Object.assign(process.env, options);
  const app = await NestFactory.create(AppModule, { logger: false });
  app.setGlobalPrefix('api');
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
    }),
  );
  await app.listen(0, '127.0.0.1');
  const base = (await app.getUrl()) + '/api';
  return {
    close: () => app.close(),
    async request(path, expected, body, auth = key) {
      const headers = { 'X-API-Key': auth };
      if (body && !(body instanceof FormData))
        headers['Content-Type'] = 'application/json';
      const response = await fetch(base + path, {
        method: body ? 'POST' : 'GET',
        headers,
        body: body && !(body instanceof FormData) ? JSON.stringify(body) : body,
      });
      const result = await response.json();
      assert.equal(response.status, expected, JSON.stringify(result));
      return result;
    },
  };
}

test('real LangGraph workflows use PostgreSQL ingestion, retrieval, documents and P09 MCP', async (t) => {
  Object.assign(process.env, {
    DATABASE_URL: process.env.P11_TEST_DATABASE_URL,
    COLLECTIONS_API_KEY: key,
    GROQ_API_KEY: '',
    GEMINI_API_KEY: '',
    GEMINI_EMBEDDING_API_KEY: '',
    TAVILY_API_KEY: '',
    WEB_RESEARCH_PROVIDER: '',
    WORKFLOW_EXTERNAL_AI_ENABLED: 'false',
    MCP_CLIENT_ENABLED: 'false',
    MCP_HTTP_ENABLED: 'false',
  });
  const store = new PrismaService();
  const db = store.db;
  const created = await db.knowledgeCollection.create({
    data: { name: 'P11 disposable ' + randomUUID() },
  });
  const other = await db.knowledgeCollection.create({
    data: { name: 'P11 disposable ' + randomUUID() },
  });
  const collectionId = created.id;
  let api;
  t.after(async () => {
    await api?.close();
    await db.knowledgeCollection.deleteMany({
      where: { id: { in: [collectionId, other.id] } },
    });
    await store.onApplicationShutdown();
  });
  const port = String(await mcpPort());
  const remoteTool = {
    name: 'mcp_p09_calculate',
    arguments: { operation: 'multiply', left: 6, right: 7 },
  };
  const init = WorkflowService.prototype.onModuleInit;
  let initialization;
  WorkflowService.prototype.onModuleInit = function () {
    const before = rss();
    const value = init.call(this);
    initialization = [before, rss()];
    return value;
  };
  try {
    api = await boot({
      MCP_HTTP_ENABLED: 'true',
      MCP_HTTP_PORT: port,
      MCP_COLLECTION_ID: collectionId,
      MCP_CLIENT_ENABLED: 'true',
      MCP_CLIENT_SERVERS_JSON: JSON.stringify([
        {
          id: 'p09',
          collectionId,
          transport: 'http',
          localDevelopment: true,
          url: 'http://127.0.0.1:' + port + '/mcp',
          apiKeyEnv: 'COLLECTIONS_API_KEY',
          tools: [
            {
              name: 'calculate',
              description: 'Approved arithmetic',
              access: 'read',
            },
          ],
        },
      ]),
    });
  } finally {
    WorkflowService.prototype.onModuleInit = init;
  }

  const upload = new FormData();
  upload.append(
    'file',
    new Blob(['QuartzWorkflow tracks synthetic onboarding milestones.'], {
      type: 'text/plain',
    }),
    'workflow.txt',
  );
  const path = '/collections/' + collectionId + '/documents';
  const pending = await api.request(path, 202, upload);
  let doc;
  for (let i = 0; i < 60; i++) {
    doc = await api.request(path + '/' + pending.id, 200);
    if (doc.job.status === 'SUCCEEDED' || doc.job.status === 'FAILED') break;
    await wait(150);
  }
  assert.equal(doc.job.status, 'SUCCEEDED');
  const question = 'QuartzWorkflow';
  const route = '/workflows/run';
  const run = (fields) =>
    api.request(route, 200, { collectionId, question, ...fields });
  await api.request(route, 401, { collectionId, question }, 'wrong');
  await api.request(route, 400, {
    collectionId,
    question,
    action: { name: 'delete_ticket', arguments: {} },
  });

  const combined = await run({
    workflow: 'combined',
    webResearchQuery: 'public synthetic fixture',
    action: { name: 'get_document', arguments: { documentId: pending.id } },
  });
  assert.equal(combined.status, 'partial');
  assert.deepEqual(combined.plan, ['knowledge', 'research', 'action']);
  assert.deepEqual(combined.errors, ['research_unavailable']);
  assert.equal(combined.results[0].retrievalMode, 'keyword');
  assert.equal(combined.results[0].sources[0].citation.documentId, pending.id);
  assert.equal(combined.results[2].sources[0].citation.documentId, pending.id);
  assert.equal(combined.budgets.llmCalls, 0);
  const foreign = await run({
    collectionId: other.id,
    workflow: 'action',
    action: { name: 'get_document', arguments: { documentId: pending.id } },
  });
  assert.deepEqual(foreign.errors, ['resource_not_found']);
  assert.deepEqual(foreign.evidence, []);
  const tickets = await run({
    workflow: 'action',
    action: { name: 'list_tickets', arguments: {} },
  });
  assert.equal(tickets.status, 'completed');
  assert.deepEqual(tickets.results[0].sources, []);
  const mcp = await run({ workflow: 'action', remoteTool });
  assert.equal(mcp.status, 'completed');
  assert.equal(mcp.evidence[0].citation.kind, 'remote');
  assert.equal(
    JSON.parse(mcp.evidence[0].excerpt).sources[0].citation.result,
    42,
  );
  const foreignMcp = await run({
    collectionId: other.id,
    workflow: 'action',
    remoteTool,
  });
  assert.equal(foreignMcp.status, 'blocked');
  assert.deepEqual(foreignMcp.errors, ['remote_tool_unavailable']);
  assert.deepEqual(foreignMcp.evidence, []);
  console.log(
    'API RSS MiB before/after graph compile and after real workflow mix:',
    ...initialization,
    rss(),
  );

  await api.close();
  api = await boot({ MCP_HTTP_ENABLED: 'false', MCP_CLIENT_ENABLED: 'false' });
  const samples = [];
  for (let i = 0; i < 5; i++) {
    const start = performance.now();
    const result = await run({ workflow: 'knowledge' });
    samples.push(performance.now() - start);
    assert.equal(result.results[0].sources[0].citation.documentId, pending.id);
    assert.equal(result.status, 'completed');
  }
  samples.sort((a, b) => a - b);
  console.log(
    'Local keyword graph HTTP n=5 median/max ms:',
    samples[2].toFixed(1),
    samples[4].toFixed(1),
  );
});
