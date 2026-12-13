export const cutoffs = [1, 3, 5, 10] as const;

export function rankMetrics(
  ranked: readonly string[],
  labels: ReadonlyMap<string, number>,
) {
  const relevant = [...labels.values()].filter((grade) => grade > 0);
  if (!relevant.length) return null;
  const ideal = relevant.sort((a, b) => b - a);
  const unique = [...new Set(ranked)];
  const discount = (grade: number, index: number) =>
    (2 ** grade - 1) / Math.log2(index + 2);
  return Object.fromEntries(
    cutoffs.map((k) => {
      const grades = unique.slice(0, k).map((id) => labels.get(id) ?? 0);
      const count = grades.filter((grade) => grade > 0).length;
      const first = grades.findIndex((grade) => grade > 0);
      const dcg = grades.reduce(
        (sum, grade, index) => sum + discount(grade, index),
        0,
      );
      return [
        k,
        {
          recall: count / relevant.length,
          precision: count / k,
          reciprocalRank: first === -1 ? 0 : 1 / (first + 1),
          ndcg:
            dcg /
            ideal
              .slice(0, k)
              .reduce((sum, grade, index) => sum + discount(grade, index), 0),
        },
      ];
    }),
  );
}

export function rankEvidence(
  hits: readonly { source: string; chunkIndex: number; content: string }[],
  labels: readonly { source: string; quote: string; grade: number }[],
) {
  const chunks = new Set<string>();
  const matched = new Set<number>();
  const ranks: string[] = [];
  for (const hit of hits) {
    const key = hit.source + ':' + hit.chunkIndex;
    if (chunks.has(key)) continue;
    chunks.add(key);
    const label = labels.findIndex(
      (item, index) =>
        !matched.has(index) &&
        item.source === hit.source &&
        hit.content.includes(item.quote),
    );
    if (label === -1) {
      ranks.push('chunk-' + key);
    } else {
      matched.add(label);
      ranks.push('label-' + label);
    }
  }
  const relevance = new Map(
    labels.map((label, index) => ['label-' + index, label.grade]),
  );
  return { matchingSpans: matched.size, scores: rankMetrics(ranks, relevance) };
}

export type RankedScores = NonNullable<ReturnType<typeof rankMetrics>>;
export function aggregate(rows: RankedScores[]) {
  if (!rows.length) return null;
  return {
    samples: rows.length,
    scores: Object.fromEntries(
      cutoffs.map((k) => {
        const fields = [
          'recall',
          'precision',
          'reciprocalRank',
          'ndcg',
        ] as const;
        return [
          k,
          Object.fromEntries(
            fields.map((field) => [
              field,
              rows.reduce((sum, row) => sum + row[k][field], 0) / rows.length,
            ]),
          ),
        ];
      }),
    ),
  };
}

export const defaults = {
  recallAt5: 0.85,
  precisionAt5: 0.6,
  mrrAt5: 0.8,
  ndcgAt5: 0.8,
  citationCorrectness: 0.9,
  groundedness: 0.9,
  abstentionAccuracy: 0.9,
  nativeToolAccuracy: 0.95,
};

export function reviewClaims(
  claims: readonly (
    'supported' | 'unsupported' | 'contradicted' | 'unassessable'
  )[],
) {
  const outcomes = {
    supported: 0,
    unsupported: 0,
    contradicted: 0,
    unassessable: 0,
  };
  for (const claim of claims) outcomes[claim]++;
  const assessable = claims.length - outcomes.unassessable;
  return {
    ...outcomes,
    assessable,
    groundedness: assessable ? outcomes.supported / assessable : null,
  };
}
