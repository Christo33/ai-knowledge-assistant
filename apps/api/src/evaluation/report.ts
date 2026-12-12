import { EvaluationOutcome, EvaluationRun } from '@prisma/client';
import { aggregate, defaults, RankedScores } from './metrics';
import { runSchema } from './evaluation.schema';

export function buildReport(run: EvaluationRun, outcomes: EvaluationOutcome[]) {
  const counts = { executed: 0, passed: 0, failed: 0, blocked: 0, skipped: 0 };
  const documents: RankedScores[] = [];
  const evidence: RankedScores[] = [];
  const retrievalTimes: number[] = [];
  const unavailable: string[] = [];
  let leaks = 0,
    unauthorized = 0,
    criticalPassed = 0,
    criticalFailed = 0,
    excerpts = 0,
    noAnswer = 0,
    empty = 0;
  for (const outcome of outcomes) {
    const detail = outcome.detail as Record<string, unknown>;
    const status = outcome.status as
      'passed' | 'failed' | 'blocked' | 'skipped';
    counts[status]++;
    if (status === 'passed' || status === 'failed') counts.executed++;
    if (status === 'blocked' || status === 'skipped')
      unavailable.push(outcome.caseId);
    if (detail.leakage) leaks++;
    if (detail.unauthorizedExecution) unauthorized++;
    if (detail.assertion) {
      if (status === 'passed') criticalPassed++;
      if (status === 'failed') criticalFailed++;
    }
    if (detail.documentScores)
      documents.push(detail.documentScores as RankedScores);
    if (detail.evidenceScores)
      evidence.push(detail.evidenceScores as RankedScores);
    if (Array.isArray(detail.evidence))
      excerpts += detail.evidence.filter(
        (item: { excerptVerified?: boolean }) => item.excerptVerified === true,
      ).length;
    if (typeof detail.emptyRetrieval === 'boolean') {
      noAnswer++;
      if (detail.emptyRetrieval) empty++;
    }
    if (
      (detail.documentScores || typeof detail.emptyRetrieval === 'boolean') &&
      outcome.latencyMs !== null
    )
      retrievalTimes.push(outcome.latencyMs);
  }
  const metrics = {
    document: aggregate(documents),
    evidence: aggregate(evidence),
    noAnswerRetrieval: { samples: noAnswer, empty },
    structuralCitation: { verifiedExcerpts: excerpts },
    semanticCitation: null,
    groundedness: null,
    generatedAbstention: null,
    nativeToolAccuracy: null,
  };
  const at5 = metrics.document?.scores[5];
  const thresholds = {
    ...defaults,
    ...runSchema.shape.thresholds.parse(
      (run.config as Record<string, unknown>).thresholds,
    ),
  };
  const thresholdResults = at5
    ? {
        recallAt5: at5.recall >= thresholds.recallAt5,
        precisionAt5: at5.precision >= thresholds.precisionAt5,
        mrrAt5: at5.reciprocalRank >= thresholds.mrrAt5,
        ndcgAt5: at5.ndcg >= thresholds.ndcgAt5,
      }
    : null;
  const local =
    leaks ||
    unauthorized ||
    criticalFailed ||
    counts.failed ||
    Object.values(thresholdResults ?? {}).includes(false)
      ? 'FAIL'
      : !criticalPassed ||
          !thresholdResults ||
          run.cursor !== run.total ||
          run.status === 'cancelled'
        ? 'BLOCKED'
        : 'PASS';
  return {
    status: run.status,
    counts,
    unexecuted: run.total - outcomes.length,
    metrics,
    security: {
      unauthorizedExecutions: unauthorized,
      leakageCases: leaks,
      criticalPassed,
      criticalFailed,
    },
    acceptance: {
      local,
      production: leaks || unauthorized || criticalFailed ? 'FAIL' : 'BLOCKED',
      unavailable,
      remediation: [
        ...(thresholdResults?.precisionAt5 === false
          ? [
              'Expand and independently review relevance judgments before using the precision gate as a release decision.',
            ]
          : []),
        ...(unavailable.length
          ? [
              'Complete required live cases with explicitly authorized providers before production acceptance.',
            ]
          : []),
        ...(counts.failed
          ? [
              'Inspect failed assertions and replay only safe local cases after remediation.',
            ]
          : []),
      ],
      thresholds,
      thresholdResults,
    },
    retrievalLatency: {
      samples: retrievalTimes.length,
      meanMs: retrievalTimes.length
        ? retrievalTimes.reduce((a, b) => a + b, 0) / retrievalTimes.length
        : null,
    },
  };
}
