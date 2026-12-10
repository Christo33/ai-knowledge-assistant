require('reflect-metadata');
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { NestFactory } = require('@nestjs/core');
const { AppModule } = require('../dist/app.module');
const { PrismaService } = require('../dist/prisma.service');
const { DocumentJobs } = require('../dist/documents/document-jobs');
const { ExtractionError } = require('../dist/documents/extraction');
const { pdfWithPages } = require('./pdf-fixture.cjs');

assert.ok(
  process.env.P04_TEST_DATABASE_URL,
  'Set P04_TEST_DATABASE_URL to a dedicated migrated test database',
);
process.env.DATABASE_URL = process.env.P04_TEST_DATABASE_URL;
process.env.COLLECTIONS_API_KEY = 'b'.repeat(64);
process.env.GEMINI_API_KEY = '';
process.env.GROQ_API_KEY = '';
const apiKey = process.env.COLLECTIONS_API_KEY;

async function startApi() {
  const app = await NestFactory.create(AppModule, { logger: false });
  app.setGlobalPrefix('api');
  await app.listen(0, '127.0.0.1');
  const base = (await app.getUrl()) + '/api';
  return {
    stop: () => app.close(),
    async request(path, status, options = {}) {
      const { authorized = true, ...init } = options;
      const response = await fetch(base + path, {
        ...init,
        headers: authorized ? { 'x-api-key': apiKey } : {},
      });
      const body = await response.text();
      assert.equal(response.status, status, path + ' ' + body);
      return body ? JSON.parse(body) : undefined;
    },
  };
}

function form(filename, contents, type) {
  const body = new FormData();
  body.append('file', new Blob([contents], { type }), filename);
  return { method: 'POST', body };
}

function collectionPath(id) {
  return '/collections/' + id + '/documents';
}

async function terminal(get) {
  for (let i = 0; i < 80; i++) {
    const result = await get();
    if (result.job.status === 'SUCCEEDED' || result.job.status === 'FAILED')
      return result;
    await delay(150);
  }
  assert.fail('Document did not reach terminal state');
}

test('protected uploads, concurrent duplicates, scope, persisted extraction, retry and cascade cleanup', async (t) => {
  const prisma = new PrismaService();
  const db = prisma.db;
  const collections = await Promise.all(
    [1, 2].map(() =>
      db.knowledgeCollection.create({
        data: { name: 'P04 test ' + randomUUID() },
      }),
    ),
  );
  let api;
  t.after(async () => {
    await api?.stop();
    await db.knowledgeCollection.deleteMany({
      where: { id: { in: collections.map((row) => row.id) } },
    });
    await prisma.onApplicationShutdown();
  });
  api = await startApi();
  const group = collectionPath(collections[0].id);
  const other = collectionPath(collections[1].id);
  await api.request(group, 401, {
    ...form('a.txt', 'restricted', 'text/plain'),
    authorized: false,
  });
  await api.request(group, 401, { authorized: false });
  await api.request(
    collectionPath(randomUUID()),
    404,
    form('a.txt', 'missing collection', 'text/plain'),
  );
  await api.request(group, 400, { method: 'POST', body: new FormData() });
  await api.request(
    group,
    415,
    form('bad.pdf', 'plain text', 'application/pdf'),
  );
  await api.request(
    group,
    415,
    form('bad.txt', Uint8Array.from([0xff]), 'text/plain'),
  );
  await api.request(group, 415, form('bad.exe', 'plain text', 'text/plain'));
  await api.request(
    group,
    413,
    form('big.txt', Buffer.alloc(5 * 1024 * 1024 + 1, 97), 'text/plain'),
  );
  const text = 'a'.repeat(1201);
  const [first, second] = await Promise.allSettled([
    api.request(group, 202, form('note.txt', text, 'text/plain')),
    api.request(group, 202, form('copy.txt', text, 'text/plain')),
  ]);
  const duplicates = [first, second];
  const accepted = duplicates.find((result) => result.status === 'fulfilled');
  const conflict = duplicates.find((result) => result.status === 'rejected');
  assert.ok(accepted && conflict);
  assert.equal(conflict.reason.actual, 409);
  const txt = accepted.value;
  assert.equal(txt.sha256, createHash('sha256').update(text).digest('hex'));
  assert.ok(!('payload' in txt));
  const path = group + '/' + txt.id;
  const wrongPath = other + '/' + txt.id;
  await api.request(wrongPath, 404);
  await api.request(wrongPath, 404, { method: 'DELETE' });
  await api.request(wrongPath + '/retry', 404, { method: 'POST' });
  const crossCollection = await api.request(
    other,
    202,
    form('note.txt', text, 'text/plain'),
  );
  assert.notEqual(crossCollection.id, txt.id);
  const pdf = await api.request(
    group,
    202,
    form('report.pdf', pdfWithPages(1), 'application/pdf'),
  );
  const md = await api.request(
    group,
    202,
    form('readme.md', '# Markdown\r\n* item', 'text/markdown'),
  );
  assert.equal((await api.request(group + '?limit=1', 200)).length, 1);
  assert.equal((await terminal(() => api.request(path, 200)))._count.chunks, 2);
  for (const [document, content] of [
    [pdf, 'P04 PDF fixture'],
    [md, '# Markdown\n* item'],
  ]) {
    const result = await terminal(() =>
      api.request(group + '/' + document.id, 200),
    );
    assert.equal(result.job.status, 'SUCCEEDED');
    const chunk = await db.documentChunk.findFirstOrThrow({
      where: { documentId: document.id },
    });
    assert.equal(chunk.content, content);
  }

  const broken = await api.request(
    group,
    202,
    form('broken.pdf', '%PDF-1.4\ninvalid', 'application/pdf'),
  );
  const brokenPath = group + '/' + broken.id;
  const failed = await terminal(() => api.request(brokenPath, 200));
  assert.equal(failed.job.status, 'FAILED');
  assert.equal(failed.job.errorCode, 'INVALID_PDF');
  assert.equal(failed.job.attempts, 1);
  await api.request(brokenPath + '/retry', 202, { method: 'POST' });
  const retried = await terminal(() => api.request(brokenPath, 200));
  assert.equal(retried.job.attempts, 2);
  await api.request(brokenPath + '/retry', 409, { method: 'POST' });

  await api.stop();
  api = undefined;
  api = await startApi();
  assert.equal((await api.request(path, 200)).job.status, 'SUCCEEDED');
  const chunks = await db.documentChunk.findMany({
    where: { documentId: txt.id },
    orderBy: { position: 'asc' },
  });
  assert.deepEqual(
    chunks.map((chunk) => [chunk.start, chunk.content.length]),
    [
      [0, 1200],
      [1000, 201],
    ],
  );
  await api.request(path, 204, { method: 'DELETE' });
  await api.request(path, 404);
  assert.equal(await db.document.count({ where: { id: txt.id } }), 0);
  assert.equal(
    await db.documentChunk.count({ where: { documentId: txt.id } }),
    0,
  );
  assert.equal(
    await db.documentProcessingJob.count({ where: { documentId: txt.id } }),
    0,
  );
});

test('atomic cross-worker claims, active-delete protection, lease recovery and stale-write fencing', async (t) => {
  const prisma = new PrismaService();
  const db = prisma.db;
  const jobs = new DocumentJobs(prisma);
  const collection = await db.knowledgeCollection.create({
    data: { name: 'P04 claim ' + randomUUID() },
  });
  let api;
  t.after(async () => {
    await api?.stop();
    await db.knowledgeCollection.delete({ where: { id: collection.id } });
    await prisma.onApplicationShutdown();
  });
  const documents = await Promise.all(
    ['claim one', 'claim two'].map((text) =>
      db.document.create({
        data: {
          collectionId: collection.id,
          filename: 'job.txt',
          format: 'TXT',
          sizeBytes: text.length,
          payload: Buffer.from(text),
          sha256: createHash('sha256').update(text).digest('hex'),
          job: { create: {} },
        },
      }),
    ),
  );
  const competing = await Promise.all([jobs.claim(), jobs.claim()]);
  assert.equal(competing.filter(Boolean).length, 1);
  const abandoned = competing.find(Boolean);
  assert.equal(abandoned.attempts, 1);
  api = await startApi();
  const path = collectionPath(collection.id);
  await api.request(path + '/' + abandoned.documentId, 409, {
    method: 'DELETE',
  });
  await api.stop();
  api = undefined;
  await db.documentProcessingJob.update({
    where: { documentId: abandoned.documentId },
    data: { leaseUntil: new Date(0) },
  });
  api = await startApi();
  const recovered = await terminal(() =>
    api.request(path + '/' + abandoned.documentId, 200),
  );
  assert.equal(recovered.job.status, 'SUCCEEDED');
  assert.equal(recovered.job.attempts, 2);
  await jobs.succeed(abandoned, [
    { position: 5, start: 0, content: 'stale write' },
  ]);
  const chunks = await db.documentChunk.findMany({
    where: { documentId: abandoned.documentId },
  });
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].position, 0);
  const second = documents.find((row) => row.id !== abandoned.documentId);
  assert.equal(
    (await terminal(() => api.request(path + '/' + second.id, 200))).job.status,
    'SUCCEEDED',
  );
  await api.stop();
  api = undefined;

  await db.documentChunk.deleteMany({ where: { documentId: second.id } });
  await db.documentProcessingJob.update({
    where: { documentId: second.id },
    data: { status: 'QUEUED', attempts: 0 },
  });
  const transient = await jobs.claim();
  await jobs.fail(transient, new ExtractionError('WORKER_FAILURE', true));
  const pending = await db.documentProcessingJob.findUniqueOrThrow({
    where: { documentId: second.id },
  });
  assert.equal(pending.status, 'QUEUED');
  assert.equal(pending.attempts, 1);
  await db.documentProcessingJob.update({
    where: { documentId: second.id },
    data: { availableAt: new Date(0) },
  });
  const exhausted = await jobs.claim();
  assert.equal(exhausted.attempts, 2);
  await db.documentProcessingJob.update({
    where: { documentId: exhausted.documentId },
    data: { leaseUntil: new Date(0) },
  });
  assert.equal(await jobs.claim(), undefined);
  const terminalJob = await db.documentProcessingJob.findUniqueOrThrow({
    where: { documentId: second.id },
  });
  assert.equal(terminalJob.status, 'FAILED');
  assert.equal(terminalJob.errorCode, 'INTERRUPTED');
});
