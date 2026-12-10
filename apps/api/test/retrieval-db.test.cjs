require('reflect-metadata');
const { randomUUID } = require('node:crypto');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { NestFactory } = require('@nestjs/core');
const { ValidationPipe } = require('@nestjs/common');
const { Prisma } = require('@prisma/client');
const { AppModule } = require('../dist/app.module');
const { PrismaService } = require('../dist/prisma.service');
const { RetrievalService } = require('../dist/retrieval/retrieval.service');
const {
  keywordCandidatesQuery,
} = require('../dist/retrieval/keyword-search.service');
const { EmbeddingWorker } = require('../dist/embeddings/embedding-worker');
const { docs, queries } = require('./retrieval-fixtures.cjs');

assert.ok(
  process.env.P07_TEST_DATABASE_URL,
  'Set P07_TEST_DATABASE_URL to a dedicated migrated database',
);
const identity = {
  provider: 'gemini',
  name: 'p07-fixture',
  version: 'v1',
  dimensions: 6,
  taskMode: 'retrieval',
};
const key = 'a'.repeat(64);
const nativeFetch = global.fetch;

async function boot(t, flags = {}) {
  const state = { embedded: 0, generated: 0, sources: [] };
  Object.assign(process.env, {
    DATABASE_URL: process.env.P07_TEST_DATABASE_URL,
    COLLECTIONS_API_KEY: key,
    GEMINI_EMBEDDING_API_KEY: flags.noEmbedding ? '' : 'p07-embedding-fixture',
    GEMINI_EMBEDDING_MODELS: JSON.stringify([
      {
        name: identity.name,
        version: identity.version,
        dimensions: identity.dimensions,
        taskMode: identity.taskMode,
      },
    ]),
    GROQ_API_KEY: 'p07-generation-fixture',
    GROQ_MODEL: 'p07/groq-fixture',
    GROQ_CONTEXT_TOKENS: '16384',
    GROQ_OUTPUT_MODE: 'json_schema',
    RETRIEVAL_ALLOW_KEYWORD_FALLBACK: String(Boolean(flags.fallback)),
    RETRIEVAL_RERANK_ENABLED: String(Boolean(flags.rerank)),
  });
  global.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url.endsWith(':embedContent')) {
      state.embedded++;
      if (flags.upstreamFailure) return new Response(null, { status: 503 });
      const text = body.content.parts[0].text;
      const values =
        queries.find((query) => query.text === text)?.vector ??
        queries[0].vector;
      return Response.json({ embedding: { values } });
    }
    state.generated++;
    const { sources } = JSON.parse(body.messages[1].content);
    state.sources = sources;
    await flags.beforeAnswer?.();
    return Response.json({
      choices: [
        {
          finish_reason: 'stop',
          message: {
            content: JSON.stringify({
              status: 'answered',
              claims: [
                {
                  text: sources[0].excerpt,
                  evidence: [
                    {
                      sourceId: sources[0].sourceId,
                      quote: sources[0].excerpt,
                    },
                  ],
                },
              ],
            }),
          },
        },
      ],
    });
  };
  let app;
  try {
    app = await NestFactory.create(AppModule, { logger: false });
  } finally {
    global.fetch = nativeFetch;
  }
  await app.get(EmbeddingWorker).onModuleDestroy();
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
  const db = app.get(PrismaService).db;
  const retrieval = app.get(RetrievalService);
  const collections = [];
  t.after(async () => {
    await db.knowledgeCollection.deleteMany({
      where: { id: { in: collections } },
    });
    await app.close();
  });
  const model = await db.embeddingModel.upsert({
    where: {
      provider_name_version: {
        provider: identity.provider,
        name: identity.name,
        version: identity.version,
      },
    },
    create: identity,
    update: {},
  });

  async function scope(active = true) {
    const collection = await db.knowledgeCollection.create({
      data: { name: 'P07 ' + randomUUID() },
    });
    collections.push(collection.id);
    if (active)
      await db.collectionEmbeddingSettings.create({
        data: {
          collectionId: collection.id,
          activeModelId: model.id,
          similarityThreshold: 0.65,
        },
      });
    return collection.id;
  }
  async function seed(collectionId, text, vector, options = {}) {
    const document = await db.document.create({
      data: {
        id: options.id,
        collectionId,
        filename: 'fixture.txt',
        format: 'TXT',
        sha256: randomUUID().replaceAll('-', '').repeat(2),
        sizeBytes: 1,
        payload: Buffer.from('synthetic'),
        job: { create: { status: options.status ?? 'SUCCEEDED' } },
        chunks: { create: { position: 0, start: 0, content: text } },
      },
    });
    if (vector) {
      const chunk = await db.documentChunk.findFirstOrThrow({
        where: { documentId: document.id },
      });
      await db.$executeRaw`
        INSERT INTO document_chunk_embeddings (collection_id, document_id, position, model_id, dimensions, content_hash, embedding)
        VALUES (${collectionId}::uuid, ${document.id}::uuid, 0, ${model.id}::uuid, 6,
                ${options.stale ? '0'.repeat(64) : chunk.contentHash}, ${JSON.stringify(vector)}::vector)
      `;
    }
    return document.id;
  }
  async function request(path, body, expected, auth = true, method = 'POST') {
    const res = await nativeFetch(base + path, {
      method,
      headers: {
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(auth ? { 'x-api-key': key } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    assert.equal(res.status, expected, path + ' ' + text);
    return text ? JSON.parse(text) : undefined;
  }
  return { db, state, scope, seed, request, retrieval };
}

const options = (mode, extra = {}) => ({
  mode,
  topK: 5,
  signal: AbortSignal.timeout(5000),
  minimum: () => -1,
  ...extra,
});

test('keyword HTTP search without embedding credentials validates input and isolates completed documents', async (t) => {
  const api = await boot(t, { noEmbedding: true });
  const own = await api.scope(false);
  const other = await api.scope(false);
  const valid = await api.seed(
    own,
    'KB-42 handles the standard recovery procedure.',
  );
  await api.seed(own, 'KB-42 failed extraction.', null, { status: 'FAILED' });
  await api.seed(other, 'KB-42 belongs to another collection.');
  const body = { collectionId: own, query: 'KB-42', mode: 'keyword' };
  await api.request('/retrieval/search', body, 401, false);
  for (const bad of [
    { query: '  ' },
    { mode: 'unsupported' },
    { collectionId: 'x' },
    { topK: 41 },
    { minSimilarity: null },
  ]) {
    await api.request('/retrieval/search', { ...body, ...bad }, 400);
  }
  const output = await api.request('/retrieval/search', body, 200);
  assert.equal(output.mode, 'keyword');
  assert.equal(output.modelId, null);
  assert.deepEqual(
    output.hits.map((hit) => hit.documentId),
    [valid],
  );
  assert.equal(output.hits[0].methods.keyword.rank, 1);
  assert.ok(output.hits[0].methods.keyword.score > 0);
  assert.ok(!('vector' in output.hits[0].methods));
  assert.ok(!('contentHash' in output.hits[0]));
  for (const query of ['?!.,', '-KB-42', '"KB-42', 'x\u0000y']) {
    const invalid = query.includes(String.fromCharCode(0));
    const result = await api.request(
      '/retrieval/search',
      { ...body, query },
      invalid ? 400 : 200,
    );
    if (!invalid && query !== '"KB-42') assert.equal(result.hits.length, 0);
  }
  assert.equal(api.state.embedded, 0);
});

test('hybrid reports provider failure unless fallback is explicitly enabled', async (t) => {
  const api = await boot(t, { noEmbedding: true });
  const own = await api.scope();
  await api.seed(own, 'vacation days', queries[0].vector);
  await api.request(
    '/retrieval/search',
    { collectionId: own, query: 'vacation days', mode: 'hybrid' },
    503,
  );
  await api.request(
    '/retrieval/search',
    { collectionId: own, query: 'vacation days', mode: 'hybrid', rerank: true },
    400,
  );
  assert.equal(api.state.embedded, 0);
});

test('opt-in fallback distinguishes provider failure from a successful empty vector branch', async (t) => {
  const api = await boot(t, { fallback: true, upstreamFailure: true });
  const own = await api.scope();
  await api.seed(own, 'vacation days', queries[0].vector);
  const degraded = await api.request(
    '/retrieval/search',
    { collectionId: own, query: 'vacation days', mode: 'hybrid' },
    200,
  );
  assert.equal(degraded.requestedMode, 'hybrid');
  assert.equal(degraded.mode, 'keyword');
  assert.deepEqual(degraded.degraded, { reason: 'upstream_transient' });
  assert.deepEqual(degraded.candidateCounts, { vector: null, keyword: 1 });
  assert.equal(api.state.embedded, 2);
  const empty = await api.scope();
  const result = await api.retrieval.retrieve(
    empty,
    'nothing',
    options('hybrid'),
  );
  assert.equal(result.mode, 'hybrid');
  assert.equal(result.degraded, null);
  assert.deepEqual(result.candidateCounts, { vector: 0, keyword: 0 });
});

test('hybrid keeps stale embeddings out and the keyword index reflects updates and deletes', async (t) => {
  const api = await boot(t);
  const own = await api.scope();
  const good = await api.seed(
    own,
    'Vacation days are described here.',
    queries[0].vector,
  );
  const changed = await api.seed(
    own,
    'Vacation days and holidays.',
    queries[0].vector,
    { stale: true },
  );
  const found = await api.retrieval.retrieve(
    own,
    'vacation days',
    options('hybrid'),
  );
  assert.equal(found.hits.length, 2);
  assert.ok(found.hits.find((hit) => hit.documentId === good).methods.vector);
  assert.ok(
    found.hits.find((hit) => hit.documentId === changed).methods.keyword,
  );
  assert.ok(
    !found.hits.find((hit) => hit.documentId === changed).methods.vector,
  );
  await api.db.documentChunk.update({
    where: { documentId_position: { documentId: changed, position: 0 } },
    data: { content: 'സമയക്രമം പുതിയtoken' },
  });
  const old = await api.retrieval.retrieve(own, 'holidays', options('keyword'));
  assert.equal(old.hits.length, 0);
  assert.equal(
    (await api.retrieval.retrieve(own, 'സമയക്രമം', options('keyword'))).hits[0]
      .documentId,
    changed,
  );
  await api.request(
    '/collections/' + own + '/documents/' + changed,
    null,
    204,
    true,
    'DELETE',
  );
  const removed = await api.retrieval.retrieve(
    own,
    'സമയക്രമം',
    options('keyword'),
  );
  assert.equal(removed.hits.length, 0);
});

test('RAG can cite keyword excerpts without embedding credentials and abstains before generation with no hits', async (t) => {
  const api = await boot(t, { noEmbedding: true, fallback: true });
  const own = await api.scope(false);
  const docId = await api.seed(own, 'KB-42 covers restore steps.');
  const ask = {
    collectionId: own,
    provider: 'groq',
    question: 'KB-42',
    mode: 'keyword',
  };
  const answer = await api.request('/rag/ask', ask, 200);
  assert.equal(answer.status, 'answered');
  assert.equal(answer.retrieval.mode, 'keyword');
  assert.equal(answer.citations[0].documentId, docId);
  assert.equal(answer.citations[0].start, 0);
  assert.equal(answer.citations[0].end, 27);
  assert.equal(answer.citations[0].retrieval.keyword.rank, 1);
  assert.ok(!('similarity' in answer.citations[0]));
  assert.equal(api.state.sources[0].excerpt, 'KB-42 covers restore steps.');
  const degraded = await api.request(
    '/rag/ask',
    { ...ask, mode: 'hybrid' },
    200,
  );
  assert.equal(degraded.retrieval.degraded.reason, 'no_active_embedding_model');
  const empty = await api.request(
    '/rag/ask',
    { ...ask, question: 'unicorn' },
    200,
  );
  assert.equal(empty.status, 'insufficient_evidence');
  assert.equal(empty.reason, 'no_evidence');
  assert.equal(api.state.embedded, 0);
  assert.equal(api.state.generated, 2);
});

test('RAG cites a single fused excerpt with both methods after opt-in reranking', async (t) => {
  const api = await boot(t, { rerank: true });
  const own = await api.scope();
  const fixture = docs[0];
  const documentId = await api.seed(own, fixture.text, fixture.vector);
  const result = await api.request(
    '/rag/ask',
    {
      collectionId: own,
      question: 'vacation days',
      provider: 'groq',
      mode: 'hybrid',
      rerank: true,
    },
    200,
  );
  assert.equal(result.retrieval.mode, 'hybrid');
  assert.equal(result.retrieval.reranked, true);
  assert.equal(result.retrieval.included, 1);
  assert.equal(result.citations[0].documentId, documentId);
  assert.equal(result.citations[0].retrieval.vector.rank, 1);
  assert.equal(result.citations[0].retrieval.keyword.rank, 1);
  assert.equal(api.state.sources.length, 1);
});

test('RAG rejects keyword citations when document content changes during generation', async (t) => {
  let change;
  const api = await boot(t, {
    noEmbedding: true,
    beforeAnswer: () => change(),
  });
  const own = await api.scope(false);
  const docId = await api.seed(own, 'KB-42 covers restore steps.');
  change = () =>
    api.db.documentChunk.update({
      where: { documentId_position: { documentId: docId, position: 0 } },
      data: { content: 'changed' },
    });
  const result = await api.request(
    '/rag/ask',
    { collectionId: own, question: 'KB-42', provider: 'groq', mode: 'keyword' },
    409,
  );
  assert.equal(result.code, 'stale_context');
});

test('labeled retrieval evaluation compares Recall@5, MRR@5, empty results and latency', async (t) => {
  const api = await boot(t, { rerank: true });
  const own = await api.scope();
  const labels = new Map();
  for (const [index, doc] of docs.entries()) {
    const id = '00000000-0000-4000-8000-' + String(index + 1).padStart(12, '0');
    labels.set(await api.seed(own, doc.text, doc.vector, { id }), doc.label);
  }
  const modes = [
    ['vector', 'vector', false],
    ['keyword', 'keyword', false],
    ['hybrid', 'hybrid', false],
    ['hybrid+rerank', 'hybrid', true],
  ];
  for (const [label, mode, rerank] of modes) {
    const times = [];
    let recall = 0;
    let rr = 0;
    let noAnswerEmpty;
    for (let repeat = 0; repeat < 4; repeat++) {
      for (const query of queries) {
        const start = performance.now();
        const result = await api.retrieval.retrieve(
          own,
          query.text,
          options(mode, { rerank }),
        );
        if (repeat > 0) times.push(performance.now() - start);
        assert.equal(result.reranked, rerank && result.hits.length > 0);
        if (repeat > 0) continue;
        const hits = result.hits.map((hit) => labels.get(hit.documentId));
        if (!query.relevant.length) {
          noAnswerEmpty = hits.length === 0;
          continue;
        }
        const count = new Set(
          hits.filter((hit) => query.relevant.includes(hit)),
        ).size;
        recall += count / query.relevant.length;
        const first = hits.findIndex((hit) => query.relevant.includes(hit));
        rr += first < 0 ? 0 : 1 / (first + 1);
      }
    }
    times.sort((a, b) => a - b);
    console.log(
      label +
        ' Recall@5=' +
        (recall / 4).toFixed(3) +
        ' MRR@5=' +
        (rr / 4).toFixed(3) +
        ' no-answer-empty=' +
        noAnswerEmpty +
        ' p50=' +
        times[7].toFixed(1) +
        'ms p95=' +
        times[14].toFixed(1) +
        'ms',
    );
    assert.ok(noAnswerEmpty);
  }
});

test('representative scoped EXPLAIN ANALYZE exposes the simple-config GIN index', async (t) => {
  const api = await boot(t, { noEmbedding: true });
  const own = await api.scope(false);
  await api.db.$executeRaw`
    WITH inserted AS (
      INSERT INTO documents (collection_id, filename, format, sha256, size_bytes, payload)
      SELECT ${own}::uuid, 'fixture.txt', 'TXT', encode(sha256(int4send(n)), 'hex'), 1, decode('00', 'hex')
      FROM generate_series(1, 32) AS n RETURNING id
    )
    INSERT INTO document_processing_jobs (document_id, status, updated_at)
    SELECT id, 'SUCCEEDED', CURRENT_TIMESTAMP FROM inserted
  `;
  await api.db.$executeRaw`
    INSERT INTO document_chunks (document_id, position, start, content)
    SELECT d.id, n, n * 1000, 'ordinary office policy bench ' || n
      FROM documents d CROSS JOIN generate_series(0, 63) AS n WHERE d.collection_id = ${own}::uuid
  `;
  await api.seed(own, 'Rare label ultramarineidentifier appears here.');
  await api.db
    .$queryRaw`SELECT gin_clean_pending_list('document_chunks_simple_fts_idx'::regclass)`;
  await api.db.$executeRaw`ANALYZE documents`;
  await api.db.$executeRaw`ANALYZE document_processing_jobs`;
  await api.db.$executeRaw`ANALYZE document_chunks`;
  const [row] = await api.db.$queryRaw(
    Prisma.sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${keywordCandidatesQuery(own, 'ultramarineidentifier', 20)}`,
  );
  const [plan] = row['QUERY PLAN'];
  const walk = (node) => [node, ...(node.Plans ?? []).flatMap(walk)];
  const nodes = walk(plan.Plan);
  const indexes = nodes.map((node) => node['Index Name']).filter(Boolean);
  console.log(
    'EXPLAIN 2049 chunks: ' +
      nodes.map((node) => node['Node Type']).join(' -> ') +
      '; indexes=' +
      indexes.join(',') +
      '; execution=' +
      plan['Execution Time'] +
      ' ms',
  );
  const [index] = await api.db.$queryRaw`
    SELECT pg_get_indexdef('document_chunks_simple_fts_idx'::regclass) AS definition
  `;
  assert.match(index.definition, /USING gin .*to_tsvector.*simple/);
  assert.equal(plan.Plan['Actual Rows'], 1);
  const bounded = await api.retrieval.retrieve(
    own,
    'office',
    options('keyword', { topK: 40 }),
  );
  assert.equal(bounded.hits.length, 20);
});
