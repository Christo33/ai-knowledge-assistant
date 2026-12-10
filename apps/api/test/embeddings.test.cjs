const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { readEmbeddingConfig } = require('../dist/embeddings/embedding-config');
const { EmbeddingRegistry } = require('../dist/embeddings/embedding-registry');
const {
  EmbeddingProviderService,
  vectorParameter,
} = require('../dist/embeddings/embedding-provider.service');

const identity = {
  provider: 'gemini',
  name: 'fixture',
  version: 'v1',
  dimensions: 3,
  taskMode: 'retrieval',
};

function provider(fetcher, timeoutMs = 1000) {
  return new EmbeddingProviderService(
    new EmbeddingRegistry(
      {
        apiKey: 'fixture-key',
        models: [identity],
        batchSize: 8,
        timeoutMs,
      },
      fetcher,
    ),
  );
}

test('rejects unavailable configuration, invalid dimensions, non-finite values and zero vectors', async () => {
  const models = JSON.stringify([
    (({ provider: _, ...model }) => model)(identity),
  ]);
  assert.equal(
    readEmbeddingConfig({ GEMINI_EMBEDDING_MODELS: models }).models.length,
    0,
  );
  assert.equal(
    readEmbeddingConfig({
      GEMINI_EMBEDDING_API_KEY: 'fixture-key',
      GEMINI_EMBEDDING_MODELS: '{',
    }).models.length,
    0,
  );
  const registry = new EmbeddingRegistry(readEmbeddingConfig({}), () =>
    assert.fail('unexpected fetch'),
  );
  await assert.rejects(
    new EmbeddingProviderService(registry).embed(identity, ['text'], 'query'),
    { code: 'disabled' },
  );
  for (const values of [
    [0, 0, 0],
    [1, Infinity, 0],
    [1, NaN, 0],
    [1e50, 0, 0],
    [1e-80, 0, 0],
  ]) {
    assert.throws(() => vectorParameter(values, 3), { code: 'invalid_vector' });
  }
  assert.throws(() => vectorParameter([1, 0], 3), {
    code: 'dimension_mismatch',
  });
  assert.equal(vectorParameter([3, 4, 0], 3), '[0.6,0.8,0]');
  await assert.rejects(
    provider(() => Response.json({ embedding: { values: [1, 0] } })).embed(
      identity,
      ['x'],
      'query',
    ),
    { code: 'dimension_mismatch' },
  );
});

test('uses separate Gemini task types and reports only returned usage', async () => {
  const requests = [];
  const service = provider((url, init) => {
    requests.push([url, JSON.parse(init.body), init.headers]);
    return url.endsWith(':embedContent')
      ? Response.json({
          embedding: { values: [1, 0, 0] },
          metadata: { billableCharacterCount: 0 },
        })
      : Response.json({
          embeddings: [{ values: [0, 1, 0] }, { values: [0, 0, 1] }],
        });
  });
  const batch = await service.embed(identity, ['doc a', 'doc b'], 'document');
  assert.deepEqual(batch, { vectors: ['[0,1,0]', '[0,0,1]'], usage: null });
  const query = await service.embed(identity, ['query'], 'query');
  assert.equal(query.usage.billableCharacters, 0);
  assert.ok(requests[0][0].endsWith('/fixture:batchEmbedContents'));
  assert.equal(requests[0][1].requests[0].model, 'models/fixture');
  assert.equal(requests[0][1].requests[0].taskType, 'RETRIEVAL_DOCUMENT');
  assert.equal(requests[1][1].taskType, 'RETRIEVAL_QUERY');
  assert.equal(requests[1][1].outputDimensionality, 3);
  assert.equal(requests[1][2]['x-goog-api-key'], 'fixture-key');
});

test('aborts slow providers, retries one transient query, and avoids unauthorized or deadline-exceeding retries', async () => {
  let hits = 0;
  const slow = provider(async (_url, { signal }) => {
    hits++;
    await delay(500, undefined, { signal });
    assert.fail('provider should have been aborted');
  }, 40);
  await assert.rejects(slow.embed(identity, ['text'], 'query'), {
    code: 'timeout',
  });
  assert.equal(hits, 1);
  hits = 0;
  await assert.rejects(
    provider(() => {
      hits++;
      return new Response(null, { status: 503 });
    }).embed(identity, ['x'], 'query'),
    { code: 'upstream_transient' },
  );
  assert.equal(hits, 2);
  for (const code of [401, 429]) {
    hits = 0;
    await assert.rejects(
      provider(() => {
        hits++;
        return new Response(null, {
          status: code,
          headers: { 'Retry-After': '60' },
        });
      }).embed(identity, ['x'], 'query'),
    );
    assert.equal(hits, 1);
  }
});
