const assert = require('node:assert/strict');
const { test } = require('node:test');
const { assembleContext } = require('../dist/rag/rag-context');
const { validateAnswer } = require('../dist/rag/rag-output');
const { readRagConfig } = require('../dist/rag/rag.config');
const { RAG_INSTRUCTIONS } = require('../dist/rag/rag-prompt');
const { estimateInputTokens } = require('../dist/llm/llm.service');

const hit = (overrides = {}) => ({
  documentId: 'doc-a',
  collectionId: 'collection-a',
  contentHash: 'fixture-hash',
  chunkIndex: 0,
  start: 0,
  content: 'The office opens at 9 am.',
  score: 1,
  filename: 'guide.txt',
  format: 'TXT',
  ...overrides,
});
const nonce = '0123456789ab';

test('ranked context removes duplicate and overlapping text, preserving Unicode offsets and safe metadata', () => {
  const hits = [
    hit({ content: '🧪 Alpha shared evidence', page: 2 }),
    hit({
      documentId: 'copy',
      content: '🧪 Alpha shared evidence',
      score: 0.9,
    }),
    hit({
      chunkIndex: 1,
      start: 8,
      content: 'shared evidence followed by Beta',
      score: 0.8,
      filename: '/private/raw/name.txt',
    }),
  ];
  const context = assembleContext('Where?', hits, 3000, 8000, nonce);
  const data = JSON.parse(context.request.user);
  assert.equal(data.question, 'Where?');
  assert.equal(data.sources.length, 2);
  assert.equal(data.sources[0].page, 2);
  assert.equal(context.sources[1].citation.filename, 'document');
  assert.equal(data.sources[1].excerpt, ' followed by Beta');
  assert.equal(context.sources[1].citation.start, 23);
  assert.equal(context.sources[1].citation.end, 40);
  assert.ok(!('page' in data.sources[1]));
  assert.equal(context.sources[1].citation.chunkId, 'doc-a:1');
  assert.equal(data.sources[1].sourceId, 's_' + nonce + '_2');
  assert.doesNotMatch(
    context.request.user,
    /fixture-hash|\/private|documentId|chunkId|collectionId|filename/,
  );
  const repeat = assembleContext('Where?', hits, 3000, 8000, nonce);
  assert.deepEqual(repeat.request, context.request);
});

test('context and total budgets include UTF-8 source metadata, trusted instructions, question and output reservation', () => {
  const hits = [
    hit({ content: 'é'.repeat(200), filename: 'résumé.txt' }),
    hit({ documentId: 'doc-b', content: '🧪'.repeat(800) }),
  ];
  const broad = assembleContext('When?', hits, 5000, 8000, nonce);
  assert.equal(broad.sources.length, 2);
  const bounded = assembleContext('When?', hits, 1000, 8000, nonce);
  assert.equal(bounded.sources.length, 1);
  assert.ok(bounded.contextTokens <= 1000);
  const limit =
    estimateInputTokens(bounded.request) + bounded.request.maxOutputTokens;
  assert.equal(bounded.request.maxOutputTokens, 512);
  assert.equal(
    assembleContext('When?', hits, 5000, limit, nonce).sources.length,
    1,
  );
  assert.equal(
    assembleContext('When?', hits, 5000, limit - 1, nonce).sources.length,
    0,
  );
  assert.equal(
    assembleContext('When?' + '🧪'.repeat(1000), hits, 5000, limit, nonce)
      .sources.length,
    0,
  );
});

test('validates verbatim evidence and rejects fabricated IDs, quotes, inline markers and malformed output', () => {
  const { sources } = assembleContext('When?', [hit()], 3000, 8000, nonce);
  const sourceId = sources[0].citation.sourceId;
  const answer = (id, quote, text = 'It opens at 9 am.') =>
    JSON.stringify({
      status: 'answered',
      claims: [{ text, evidence: [{ sourceId: id, quote }] }],
    });
  const valid = validateAnswer(answer(sourceId, 'opens at 9 am'), sources);
  assert.equal(valid.status, 'answered');
  assert.equal(valid.citations[0].filename, 'guide.txt');
  assert.throws(
    () =>
      validateAnswer(
        answer(sourceId, 'opens at 9 am', RAG_INSTRUCTIONS[0]),
        sources,
      ),
    { code: 'invalid_output' },
  );
  assert.match(valid.answer, new RegExp('\\[' + sourceId + '\\]'));
  assert.throws(
    () => validateAnswer(answer('s_abcdefabcdef_1', 'opens at 9 am'), sources),
    { code: 'invalid_citation' },
  );
  assert.throws(
    () => validateAnswer(answer(sourceId, 'opens at 8 am'), sources),
    { code: 'invalid_citation' },
  );
  assert.throws(
    () =>
      validateAnswer(answer(sourceId, 'opens at 9 am', 'Fake [S999]'), sources),
    { code: 'invalid_output' },
  );
  assert.throws(() => validateAnswer('not JSON', sources), {
    code: 'invalid_output',
  });
  assert.throws(
    () =>
      validateAnswer(
        JSON.stringify({ status: 'answered', claims: [] }),
        sources,
      ),
    { code: 'invalid_output' },
  );
  assert.equal(
    validateAnswer('{"status":"insufficient_evidence","claims":[]}', sources)
      .status,
    'insufficient_evidence',
  );
});

test('model thresholds match provider, name and version, with a 60-second maximum deadline', () => {
  const model = {
    provider: 'gemini',
    name: 'fixture',
    version: 'v1',
    dimensions: 3,
    taskMode: 'retrieval',
  };
  const config = readRagConfig({
    RAG_MODEL_THRESHOLDS: JSON.stringify([
      {
        provider: model.provider,
        name: model.name,
        version: model.version,
        threshold: 0.7,
      },
    ]),
    RAG_TIMEOUT_MS: '61000',
  });
  assert.equal(config.timeoutMs, 60_000);
  assert.equal(config.contextTokens, 3000);
  assert.equal(config.minimumForModel(model), 0.7);
  assert.equal(config.minimumForModel({ ...model, version: 'v2' }), -1);
});
