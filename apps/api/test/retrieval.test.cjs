const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readRetrievalConfig } = require('../dist/retrieval/retrieval.config');
const {
  fuseRanks,
  rerankCandidates,
} = require('../dist/retrieval/rank-fusion');

const config = readRetrievalConfig({});
const hit = (documentId, overrides = {}) => ({
  documentId,
  collectionId: 'scope',
  chunkIndex: 0,
  contentHash: 'hash-' + documentId,
  filename: 'fixture.txt',
  format: 'TXT',
  start: 0,
  content: 'Evidence ' + documentId,
  score: 0.9,
  ...overrides,
});

test('weighted RRF merges chunk identity and preserves both raw ranks and scores', () => {
  const a = hit('a');
  const b = hit('b', { score: 0.75 });
  const c = hit('c', { score: 0.02 });
  const result = fuseRanks([a, b, b], [{ ...b, score: 0.001 }, c], {
    ...config,
    keywordWeight: 2,
  });
  assert.deepEqual(
    result.map((value) => value.documentId),
    ['b', 'c', 'a'],
  );
  assert.deepEqual(result[0].methods, {
    vector: { rank: 2, score: 0.75 },
    keyword: { rank: 1, score: 0.001 },
  });
  assert.equal(result[0].rrfScore, 1 / 62 + 2 / 61);
  const tied = fuseRanks([b], [a], config);
  assert.deepEqual(
    tied.map((value) => value.documentId),
    ['a', 'b'],
  );
});

test('fusion removes overlapping passages and mismatched snapshots and caps output at 40', () => {
  const a = hit('a', { content: 'A'.repeat(100) });
  const overlap = hit('a', {
    chunkIndex: 1,
    start: 5,
    content: 'A'.repeat(95) + 'B',
  });
  const duplicate = hit('copy', { content: 'a'.repeat(100) });
  const stale = hit('stale');
  const result = fuseRanks(
    [a, overlap, duplicate, stale],
    [{ ...stale, contentHash: 'new' }],
    config,
  );
  assert.deepEqual(
    result.map((value) => value.documentId),
    ['a'],
  );
  const large = [...Array(80)].map((_, index) => hit(String(index)));
  assert.equal(
    fuseRanks(large.slice(0, 40), large.slice(40), config).length,
    40,
  );
});

test('reranking is deterministic with bounded exact-identifier, phrase, coverage and diversity adjustments', () => {
  const partial = hit('a', { content: 'KB '.repeat(50) + '41 ticket 42' });
  const exact = hit('b', {
    content: 'Follow runbook KB-42 for access policy.',
  });
  const rest = hit('b', {
    chunkIndex: 1,
    start: 30,
    content: 'Related access policy information.',
  });
  const fused = fuseRanks([partial, exact, rest], [], config);
  const adjusted = rerankCandidates(fused, 'KB-42 access policy', config);
  assert.equal(adjusted[0].documentId, 'b');
  const cap = (2 / 61) * 0.1;
  assert.ok(
    adjusted.every(
      (value) => value.rerankBoost >= 0 && value.rerankBoost <= cap,
    ),
  );
  assert.deepEqual(
    rerankCandidates(fused, 'KB-42 access policy', config),
    adjusted,
  );
  assert.deepEqual(
    fused.map((value) => value.documentId),
    ['a', 'b', 'b'],
  );
});

test('invalid retrieval options fall back to bounded defaults and reranking is opt-in', () => {
  assert.deepEqual(
    readRetrievalConfig({
      RETRIEVAL_CANDIDATES: '999',
      RETRIEVAL_RRF_K: '0',
      RETRIEVAL_VECTOR_WEIGHT: 'Infinity',
      RETRIEVAL_KEYWORD_WEIGHT: '-5',
      RETRIEVAL_RERANK_MAX_FRACTION: '999',
      RETRIEVAL_RERANK_ENABLED: 'yes',
    }),
    config,
  );
  assert.equal(config.candidatesPerMethod, 20);
  assert.equal(config.rerankEnabled, false);
  assert.equal(config.allowKeywordFallback, false);
});
