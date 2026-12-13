const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  rankMetrics,
  aggregate,
  reviewClaims,
} = require('../dist/evaluation/metrics');
const { buildReport } = require('../dist/evaluation/report');
const { dataHash } = require('../dist/evaluation/evaluation.schema');

test('graded ranking, duplicates, denominators, and undefined relevance', () => {
  const labels = new Map([
    ['a', 3],
    ['b', 1],
  ]);
  const ranked = rankMetrics(['irrelevant', 'b', 'b', 'a'], labels);
  assert.equal(ranked[3].recall, 1);
  assert.equal(ranked[3].precision, 2 / 3);
  assert.equal(ranked[3].reciprocalRank, 0.5);
  const ideal = 7 + 1 / Math.log2(3);
  assert.ok(
    Math.abs(ranked[3].ndcg - (1 / Math.log2(3) + 7 / 2) / ideal) < 1e-12,
  );
  assert.equal(rankMetrics([], labels)[5].recall, 0);
  assert.equal(rankMetrics(['unlabeled'], new Map()), null);
  assert.equal(aggregate([]), null);
  assert.equal(aggregate([ranked]).samples, 1);
});

test('hash ignores field order and review excludes unassessable claims', () => {
  assert.equal(dataHash({ a: [1, 2], b: 2 }), dataHash({ b: 2, a: [1, 2] }));
  assert.notEqual(dataHash({ a: [1, 2] }), dataHash({ a: [2, 1] }));
  assert.equal(
    reviewClaims(['supported', 'unsupported', 'contradicted', 'unassessable'])
      .groundedness,
    1 / 3,
  );
  assert.equal(reviewClaims(['unassessable']).groundedness, null);
});

test('unavailable scores stay null and failed critical assertions prevent acceptance', () => {
  const run = {
    status: 'partial',
    cursor: 2,
    total: 2,
    config: { thresholds: {} },
  };
  const blocked = {
    status: 'blocked',
    detail: { capability: 'model_injection' },
    latencyMs: null,
  };
  assert.equal(
    buildReport({ ...run, cursor: 1 }, [blocked]).acceptance.production,
    'BLOCKED',
  );
  assert.equal(buildReport(run, [blocked]).metrics.document, null);
  const fail = {
    status: 'failed',
    detail: { assertion: 'cross_collection', leakage: true },
    latencyMs: 2,
  };
  const report = buildReport(run, [blocked, fail]);
  assert.equal(report.acceptance.local, 'FAIL');
  assert.equal(report.security.leakageCases, 1);
  assert.equal(report.counts.executed, 1);
});

test('a blocked local case prevents acceptance while live-only blockers remain separate', () => {
  const run = {
    status: 'partial',
    cursor: 3,
    total: 3,
    config: { thresholds: { precisionAt5: 0.2 } },
  };
  const passed = (caseId, detail) => ({
    caseId,
    status: 'passed',
    latencyMs: 1,
    detail,
  });
  const local = [
    passed('retrieval', {
      documentScores: rankMetrics(['a'], new Map([['a', 1]])),
    }),
    passed('scope', { assertion: 'cross_collection' }),
  ];
  const blocked = (reason) => ({
    caseId: 'dependency',
    status: 'blocked',
    detail: { reason },
    latencyMs: null,
  });
  assert.equal(buildReport(run, local).acceptance.local, 'BLOCKED');
  assert.equal(
    buildReport(run, [...local, blocked('scoped_mcp_configuration_missing')])
      .acceptance.local,
    'BLOCKED',
  );
  const report = buildReport(run, [
    ...local,
    blocked('live_capability_unavailable'),
  ]);
  assert.equal(report.acceptance.local, 'PASS');
  assert.equal(report.acceptance.production, 'BLOCKED');
});

test('baseline coverage distinguishes missing ranked and no-answer outcomes', () => {
  const { retrievalCoverage } = require('../dist/evaluation/report');
  const ranked = {
    caseId: 'r',
    detail: { documentScores: {}, evidenceScores: {} },
  };
  const noAnswer = { caseId: 'n', detail: { emptyRetrieval: false } };
  assert.deepEqual(retrievalCoverage([ranked, noAnswer]), [
    ['r', true, true, false],
    ['n', false, false, true],
  ]);
  assert.notDeepEqual(
    retrievalCoverage([ranked]),
    retrievalCoverage([noAnswer]),
  );
});

test('duplicate chunk rows cannot credit a second span or occupy a rank', () => {
  const { rankEvidence } = require('../dist/evaluation/metrics');
  const labels = [
    { source: 'a', quote: 'first span', grade: 3 },
    { source: 'a', quote: 'second span', grade: 2 },
  ];
  const hit = {
    source: 'a',
    chunkIndex: 0,
    content: 'first span and second span',
  };
  const duplicate = rankEvidence([hit, { ...hit }], labels);
  assert.equal(duplicate.matchingSpans, 1);
  assert.equal(duplicate.scores[3].recall, 0.5);
  const distinct = rankEvidence(
    [hit, { ...hit }, { ...hit, chunkIndex: 1, content: 'second span' }],
    labels,
  );
  assert.equal(distinct.matchingSpans, 2);
  assert.equal(distinct.scores[3].ndcg, 1);
});
