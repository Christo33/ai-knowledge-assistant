require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { NestFactory } = require('@nestjs/core');
const { ValidationPipe } = require('@nestjs/common');
const { AppModule } = require('../dist/app.module');
const { PrismaService } = require('../dist/prisma.service');
const { EmbeddingWorker } = require('../dist/embeddings/embedding-worker');
const { EmbeddingJobs } = require('../dist/embeddings/embedding-jobs');
const {
  EmbeddingProviderService,
} = require('../dist/embeddings/embedding-provider.service');
const { EmbeddingError } = require('../dist/embeddings/embedding-types');

assert.ok(
  process.env.P05_TEST_DATABASE_URL,
  'Set P05_TEST_DATABASE_URL to a dedicated migrated test database',
);
process.env.DATABASE_URL = process.env.P05_TEST_DATABASE_URL;
process.env.COLLECTIONS_API_KEY = 'c'.repeat(64);
process.env.GEMINI_EMBEDDING_API_KEY = 'synthetic-provider-fixture';
process.env.GEMINI_EMBEDDING_MODELS = JSON.stringify([
  { name: 'fixture-a', version: 'v1', dimensions: 3, taskMode: 'retrieval' },
  { name: 'fixture-b', version: 'v2', dimensions: 3, taskMode: 'retrieval' },
  {
    name: 'fixture-benchmark',
    version: 'v1',
    dimensions: 768,
    taskMode: 'retrieval',
  },
]);

const realFetch = global.fetch;
let workerRss = 0;
const basis = Array.from({ length: 768 }, (_, index) => (index === 0 ? 1 : 0));

function syntheticVector(text, url) {
  if (url.includes('/fixture-benchmark:')) return basis;
  if (text === 'query') return [1, 0, 0];
  if (text === 'alpha')
    return url.includes('/fixture-a:') ? [1, 0, 0] : [0, 1, 0];
  if (text === 'near')
    return url.includes('/fixture-a:') ? [0.8, 0.6, 0] : [1, 0, 0];
  return [-1, 0, 0];
}

async function start({ automatic = false } = {}) {
  global.fetch = (url, init) => {
    assert.ok(url.startsWith('https://generativelanguage.googleapis.com/'));
    const body = JSON.parse(init.body);
    const vector = (request) => ({
      values: syntheticVector(request.content.parts[0].text, url),
    });
    if (url.endsWith(':batchEmbedContents')) {
      workerRss = Math.max(workerRss, process.memoryUsage.rss());
      return Response.json({ embeddings: body.requests.map(vector) });
    }
    return Response.json({ embedding: vector(body) });
  };
  let app;
  try {
    app = await NestFactory.create(AppModule, { logger: false });
  } finally {
    global.fetch = realFetch;
  }
  if (!automatic) await app.get(EmbeddingWorker).onModuleDestroy();
  app.setGlobalPrefix('api');
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
    }),
  );
  await app.listen(0, '127.0.0.1');
  const url = (await app.getUrl()) + '/api';
  const db = app.get(PrismaService).db;
  const jobs = app.get(EmbeddingJobs);
  const provider = app.get(EmbeddingProviderService);
  return {
    db,
    jobs,
    provider,
    stop: () => app.close(),
    async call(path, expected, body, method, authorized = true) {
      const multipart = body instanceof FormData;
      const response = await realFetch(url + path, {
        method: method ?? (body === undefined ? 'GET' : 'POST'),
        headers: {
          ...(body !== undefined &&
            !multipart && { 'content-type': 'application/json' }),
          ...(authorized && { 'x-api-key': process.env.COLLECTIONS_API_KEY }),
        },
        body: multipart || body === undefined ? body : JSON.stringify(body),
      });
      const payload = await response.text();
      assert.equal(response.status, expected, path + ' ' + payload);
      return payload ? JSON.parse(payload) : undefined;
    },
  };
}

async function document(db, collectionId, contents, status = 'SUCCEEDED') {
  return db.document.create({
    data: {
      collectionId,
      filename: 'fixture.txt',
      format: 'TXT',
      sha256: randomUUID().replaceAll('-', '').repeat(2),
      sizeBytes: 1,
      payload: Buffer.from('fixture'),
      job: { create: { status } },
      chunks: {
        create: contents.map((content, position) => ({
          position,
          start: position * 1000,
          content,
        })),
      },
    },
  });
}

async function finish(runtime, batch) {
  const result = await runtime.provider.embed(
    batch.model,
    batch.items.map((item) => item.content),
    'document',
  );
  await runtime.jobs.finish(batch, result);
}

async function drain(runtime) {
  let batch;
  while ((batch = await runtime.jobs.claim())) await finish(runtime, batch);
}

const route = (id) => '/collections/' + id;
const index = (id) => route(id) + '/embedding-index';
const search = (id) => route(id) + '/semantic-search';
const register = (runtime, name, version) =>
  runtime.call('/embedding-models', 200, { provider: 'gemini', name, version });

test('pgvector ranking, partial documents, duplicate jobs, stale hashes, atomic replacement, rollback and deletion', async (t) => {
  const runtime = await start();
  const { db, call, jobs } = runtime;
  const a = await db.knowledgeCollection.create({
    data: { name: 'P05 ' + randomUUID() },
  });
  const b = await db.knowledgeCollection.create({
    data: { name: 'P05 ' + randomUUID() },
  });
  t.after(async () => {
    await db.knowledgeCollection.deleteMany({
      where: { id: { in: [a.id, b.id] } },
    });
    await runtime.stop();
  });
  const good = await document(db, a.id, ['alpha', 'near']);
  await document(db, a.id, ['opposite']);
  const failed = await document(db, a.id, ['alpha'], 'FAILED');
  const elsewhere = await document(db, b.id, ['alpha']);
  const v1 = await register(runtime, 'fixture-a', 'v1');
  const v2 = await register(runtime, 'fixture-b', 'v2');
  await call('/embedding-models', 503, {
    provider: 'gemini',
    name: 'unconfigured',
    version: 'v1',
  });
  await call(index(a.id), 401, undefined, 'GET', false);
  await call(search(a.id), 401, { query: 'query' }, 'POST', false);
  for (const invalid of [
    { query: '  ' },
    { query: 'x'.repeat(2001) },
    { query: 'query', topK: 21 },
    { query: 'query', modelId: v2.id },
  ]) {
    await call(search(a.id), 400, invalid);
  }
  await call(index(a.id) + '/reindex', 202, { modelId: v1.id });
  await call(index(a.id) + '/reindex', 202, { modelId: v1.id });
  assert.equal(
    await db.embeddingJob.count({ where: { collectionId: a.id } }),
    3,
  );
  await call(index(a.id) + '/activate', 409, {}, 'POST');
  const claimed = (await Promise.all([jobs.claim(), jobs.claim()])).filter(
    Boolean,
  );
  assert.equal(claimed.length, 1);
  await call(
    route(a.id) + '/documents/' + claimed[0].items[0].documentId,
    409,
    undefined,
    'DELETE',
  );
  await finish(runtime, claimed[0]);
  await finish(runtime, claimed[0]); // Replayed completion remains idempotent.
  await call(index(a.id) + '/activate', 200, {}, 'POST');
  await call(index(b.id) + '/reindex', 202, { modelId: v1.id });
  await drain(runtime);
  await call(index(b.id) + '/activate', 200, {}, 'POST');
  const exact = await call(search(a.id), 200, { query: 'query' });
  assert.equal(exact.modelId, v1.id);
  assert.equal(exact.usage, null);
  assert.deepEqual(
    exact.hits.map((hit) => [hit.documentId, hit.chunkIndex]),
    [
      [good.id, 0],
      [good.id, 1],
    ],
  );
  assert.ok(Math.abs(exact.hits[0].score - 1) < 1e-6);
  assert.ok(Math.abs(exact.hits[1].score - 0.8) < 1e-6);
  assert.equal(
    (await call(search(b.id), 200, { query: 'query' })).hits[0].documentId,
    elsewhere.id,
  );
  assert.equal(
    await db.embeddingJob.count({ where: { documentId: failed.id } }),
    0,
  );
  await assert.rejects(
    db.$executeRaw`UPDATE document_chunk_embeddings SET embedding = '[1,0]'::vector WHERE document_id = ${good.id}::uuid`,
  );
  await assert.rejects(
    db.$executeRaw`UPDATE document_chunk_embeddings SET embedding = '[0,0,0]'::vector WHERE document_id = ${good.id}::uuid`,
  );
  await call(index(a.id), 200, { threshold: 0.9 }, 'PATCH');
  assert.equal(
    (await call(search(a.id), 200, { query: 'query' })).hits.length,
    1,
  );
  await call(index(a.id), 200, { threshold: 0 }, 'PATCH');
  const pending = await document(db, a.id, ['alpha', 'near']);
  const one = await db.documentChunk.findFirstOrThrow({
    where: { documentId: pending.id, position: 0 },
  });
  await db.$executeRaw`INSERT INTO document_chunk_embeddings (collection_id, document_id, position, model_id, dimensions, content_hash, embedding)
    VALUES (${a.id}::uuid,${pending.id}::uuid,0,${v1.id}::uuid,3,${one.contentHash},'[1,0,0]'::vector)`;
  assert.ok(
    (await call(search(a.id), 200, { query: 'query' })).hits.every(
      (hit) => hit.documentId !== pending.id,
    ),
  );
  await call(
    route(a.id) + '/documents/' + pending.id,
    204,
    undefined,
    'DELETE',
  );
  await db.documentChunk.update({
    where: { documentId_position: { documentId: good.id, position: 0 } },
    data: { content: 'near' },
  });
  assert.equal(
    (await call(search(a.id), 200, { query: 'query' })).hits.length,
    0,
  );
  await call(index(a.id) + '/reindex', 202, { modelId: v1.id });
  await drain(runtime);
  const repaired = await call(search(a.id), 200, { query: 'query' });
  assert.equal(repaired.hits.length, 2);
  assert.ok(repaired.hits.every((hit) => Math.abs(hit.score - 0.8) < 1e-6));
  await call(index(a.id) + '/reindex', 202, { modelId: v2.id });
  assert.equal(
    (await call(search(a.id), 200, { query: 'query' })).modelId,
    v1.id,
  );
  await call(index(a.id) + '/activate', 409, {}, 'POST');
  await drain(runtime);
  await call(index(a.id) + '/activate', 200, {}, 'POST');
  const promoted = await call(search(a.id), 200, { query: 'query' });
  assert.equal(promoted.modelId, v2.id);
  assert.ok(promoted.hits.every((hit) => hit.score === 1));
  const status = await call(index(a.id), 200);
  assert.equal(status.settings.previousModelId, v1.id);
  const upload = new FormData();
  upload.append('file', new Blob(['alpha'], { type: 'text/plain' }), 'new.txt');
  const added = await call(route(a.id) + '/documents', 202, upload);
  let queued = [];
  for (let attempt = 0; attempt < 30; attempt++) {
    queued = await db.embeddingJob.findMany({
      where: { collectionId: a.id, documentId: added.id },
    });
    if (queued.length === 2) break;
    await delay(100);
  }
  assert.deepEqual(
    new Set(queued.map((job) => job.modelId)),
    new Set([v1.id, v2.id]),
  );
  assert.ok(queued.every((job) => job.status === 'QUEUED'));
  await call(route(a.id) + '/documents/' + added.id, 204, undefined, 'DELETE');
  assert.equal(
    await db.embeddingJob.count({ where: { documentId: added.id } }),
    0,
  );
  await call(index(a.id) + '/cleanup', 200, {}, 'POST');
  assert.equal(
    await db.embeddingJob.count({
      where: { collectionId: a.id, modelId: v1.id },
    }),
    3,
  );
  await call(index(a.id) + '/rollback', 200, {}, 'POST');
  assert.equal(
    (await call(search(a.id), 200, { query: 'query' })).modelId,
    v1.id,
  );
  assert.equal(
    await db.embeddingJob.count({
      where: { collectionId: a.id, modelId: v2.id },
    }),
    0,
  );
  await call(route(a.id) + '/documents/' + good.id, 204, undefined, 'DELETE');
  assert.equal(
    await db.embeddingJob.count({ where: { documentId: good.id } }),
    0,
  );
  const [left] =
    await db.$queryRaw`SELECT count(*)::int AS count FROM document_chunk_embeddings WHERE document_id = ${good.id}::uuid`;
  assert.equal(left.count, 0);
  assert.equal(
    (await call(search(a.id), 200, { query: 'query' })).hits.length,
    0,
  );
});

test('restart recovery, stale lease fencing, and bounded job retry', async (t) => {
  let runtime = await start();
  let db = runtime.db;
  const scope = await db.knowledgeCollection.create({
    data: { name: 'P05 recovery ' + randomUUID() },
  });
  t.after(async () => {
    await db.knowledgeCollection.delete({ where: { id: scope.id } });
    await runtime.stop();
  });
  const row = await document(db, scope.id, ['alpha']);
  const model = await register(runtime, 'fixture-a', 'v1');
  await runtime.call(index(scope.id) + '/reindex', 202, { modelId: model.id });
  const abandoned = await runtime.jobs.claim();
  await db.embeddingJob.updateMany({
    where: { collectionId: scope.id },
    data: { leaseUntil: new Date(0) },
  });
  await runtime.stop();
  runtime = await start({ automatic: true });
  db = runtime.db;
  for (let i = 0; i < 40; i++) {
    const state = await db.embeddingJob.findFirstOrThrow({
      where: { collectionId: scope.id },
    });
    if (state.status === 'SUCCEEDED') break;
    await delay(100);
  }
  let state = await db.embeddingJob.findFirstOrThrow({
    where: { collectionId: scope.id },
  });
  assert.equal(state.status, 'SUCCEEDED');
  assert.equal(state.attempts, 2);
  await runtime.jobs.finish(abandoned, { vectors: ['[-1,0,0]'] });
  const [stored] =
    await db.$queryRaw`SELECT embedding::text AS value FROM document_chunk_embeddings WHERE document_id = ${row.id}::uuid`;
  assert.equal(stored.value, '[1,0,0]');
  await runtime.stop();
  runtime = await start();
  db = runtime.db;
  await db.documentChunk.update({
    where: { documentId_position: { documentId: row.id, position: 0 } },
    data: { content: 'near' },
  });
  await runtime.call(index(scope.id) + '/reindex', 202, { modelId: model.id });
  const first = await runtime.jobs.claim();
  await runtime.jobs.finish(first, {
    error: new EmbeddingError('upstream_transient', true),
  });
  state = await db.embeddingJob.findFirstOrThrow({
    where: { collectionId: scope.id },
  });
  assert.equal(state.status, 'QUEUED');
  await db.embeddingJob.updateMany({
    where: { collectionId: scope.id },
    data: { availableAt: new Date(0) },
  });
  const second = await runtime.jobs.claim();
  await runtime.jobs.finish(second, {
    error: new EmbeddingError('upstream_transient', true),
  });
  state = await db.embeddingJob.findFirstOrThrow({
    where: { collectionId: scope.id },
  });
  assert.equal(state.status, 'FAILED');
  assert.equal(state.attempts, 2);
  assert.equal(await runtime.jobs.claim(), undefined);
  console.log(
    'API process RSS sampled during a synthetic worker batch: ' +
      (workerRss / 1024 ** 2).toFixed(1) +
      ' MiB',
  );
});

test('bounded 768-dimensional exact cosine retrieval benchmark', async (t) => {
  const runtime = await start();
  const { db, call } = runtime;
  const scope = await db.knowledgeCollection.create({
    data: { name: 'P05 benchmark ' + randomUUID() },
  });
  t.after(async () => {
    await db.knowledgeCollection.delete({ where: { id: scope.id } });
    await runtime.stop();
  });
  const model = await register(runtime, 'fixture-benchmark', 'v1');
  for (let n = 0; n < 8; n++)
    await document(
      db,
      scope.id,
      Array.from(
        { length: 64 },
        (_, position) => 'fixture ' + n + '/' + position,
      ),
    );
  await call(index(scope.id) + '/reindex', 202, { modelId: model.id });
  await db.$executeRaw`
    INSERT INTO document_chunk_embeddings (collection_id, document_id, position, model_id, dimensions, content_hash, embedding)
    SELECT d.collection_id, c.document_id, c.position, ${model.id}::uuid, 768, c.content_hash, ${JSON.stringify(basis)}::vector
    FROM documents d JOIN document_chunks c ON c.document_id = d.id WHERE d.collection_id = ${scope.id}::uuid
  `;
  await call(index(scope.id) + '/activate', 200, {}, 'POST');
  for (let n = 0; n < 3; n++)
    await call(search(scope.id), 200, { query: 'query' });
  const samples = [];
  for (let n = 0; n < 20; n++) {
    const start = performance.now();
    const result = await call(search(scope.id), 200, { query: 'query' });
    assert.equal(result.hits.length, 5);
    assert.ok(result.hits.every((hit) => hit.score === 1));
    samples.push(performance.now() - start);
  }
  samples.sort((x, y) => x - y);
  console.log(
    '512 vectors × 768 dimensions, 20 loopback HTTP searches with synthetic query provider: p50 ' +
      samples[9].toFixed(1) +
      ' ms, p95 ' +
      samples[18].toFixed(1) +
      ' ms',
  );
});
