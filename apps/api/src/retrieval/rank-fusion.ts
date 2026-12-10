import type { EvidenceHit } from '../embeddings/semantic-search.service';
import type { RetrievalConfig } from './retrieval.config';
import { MAX_MERGED_CANDIDATES, RetrievalHit } from './retrieval.types';

type Method = 'vector' | 'keyword';

export function rankedMethod(
  hits: EvidenceHit[],
  method: Method,
): RetrievalHit[] {
  return hits.map(({ score, ...hit }, index) => ({
    ...hit,
    methods: { [method]: { rank: index + 1, score } },
  }));
}

function identity(hit: RetrievalHit) {
  return `${hit.collectionId}:${hit.documentId}:${hit.chunkIndex}`;
}

function bestRank(hit: RetrievalHit) {
  return Math.min(
    hit.methods.vector?.rank ?? Infinity,
    hit.methods.keyword?.rank ?? Infinity,
  );
}

function compare(a: RetrievalHit, b: RetrievalHit) {
  return (
    (b.rrfScore ?? 0) - (a.rrfScore ?? 0) ||
    bestRank(a) - bestRank(b) ||
    a.documentId.localeCompare(b.documentId) ||
    a.chunkIndex - b.chunkIndex
  );
}

function deduplicate(hits: RetrievalHit[]) {
  const seen = new Set<string>();
  const selected: { hit: RetrievalHit; length: number }[] = [];
  for (const hit of hits) {
    const normalized = hit.content
      .normalize('NFC')
      .toLowerCase()
      .replace(/\s+/gu, ' ')
      .trim();
    const length = Array.from(hit.content).length;
    if (!normalized || seen.has(normalized)) continue;
    const overlapping = selected.some((previous) => {
      if (previous.hit.documentId !== hit.documentId) return false;
      const overlap =
        Math.min(hit.start + length, previous.hit.start + previous.length) -
        Math.max(hit.start, previous.hit.start);
      return overlap >= 0.8 * Math.min(length, previous.length);
    });
    if (overlapping) continue;
    seen.add(normalized);
    selected.push({ hit, length });
  }
  return selected.map(({ hit }) => hit);
}

export function fuseRanks(
  vector: EvidenceHit[],
  keyword: EvidenceHit[],
  config: RetrievalConfig,
) {
  const merged = new Map<string, RetrievalHit>();
  const inconsistent = new Set<string>();
  for (const candidate of [
    ...rankedMethod(vector, 'vector'),
    ...rankedMethod(keyword, 'keyword'),
  ]) {
    const key = identity(candidate);
    if (inconsistent.has(key)) continue;
    const current = merged.get(key);
    if (!current) {
      merged.set(key, candidate);
    } else if (
      current.contentHash !== candidate.contentHash ||
      current.start !== candidate.start ||
      current.filename !== candidate.filename ||
      current.format !== candidate.format
    ) {
      // A concurrent edit made the two snapshots disagree about this chunk.
      merged.delete(key);
      inconsistent.add(key);
    } else {
      current.methods.vector ??= candidate.methods.vector;
      current.methods.keyword ??= candidate.methods.keyword;
    }
  }

  for (const candidate of merged.values()) {
    const { vector, keyword } = candidate.methods;
    candidate.rrfScore =
      (vector ? config.vectorWeight / (config.rrfK + vector.rank) : 0) +
      (keyword ? config.keywordWeight / (config.rrfK + keyword.rank) : 0);
  }
  return deduplicate([...merged.values()].sort(compare)).slice(
    0,
    MAX_MERGED_CANDIDATES,
  );
}

function words(text: string) {
  return (
    text
      .normalize('NFC')
      .toLowerCase()
      .match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu) ?? []
  );
}

function identifiers(text: string) {
  return (
    text
      .normalize('NFC')
      .toLowerCase()
      .match(
        /[\p{L}\p{N}][\p{L}\p{M}\p{N}]*(?:[._:/-][\p{L}\p{N}][\p{L}\p{M}\p{N}]*)*/gu,
      ) ?? []
  ).filter((word) => /\p{L}/u.test(word) && /\p{N}/u.test(word));
}

export function rerankCandidates(
  hits: RetrievalHit[],
  query: string,
  config: RetrievalConfig,
) {
  if (!config.rerankMaxFraction) return hits;
  const terms = words(query).slice(0, 32);
  const unique = [...new Set(terms)];
  const ids = [...new Set(identifiers(query))].slice(0, 8);
  const phrase = terms.length > 1 ? ` ${terms.join(' ')} ` : '';
  const cap =
    ((config.vectorWeight + config.keywordWeight) / (config.rrfK + 1)) *
    config.rerankMaxFraction;
  const pending = hits.map((hit) => {
    const tokens = words(hit.content);
    const distinct = new Set(tokens);
    const labels = new Set(identifiers(hit.content));
    const identifier = ids.some((id) => labels.has(id)) ? 0.45 : 0;
    const exactPhrase =
      phrase && ` ${tokens.join(' ')} `.includes(phrase) ? 0.3 : 0;
    const coverage = unique.length
      ? (0.15 * unique.filter((word) => distinct.has(word)).length) /
        unique.length
      : 0;
    return { hit, lexical: identifier + exactPhrase + coverage };
  });
  const seen = new Set<string>();
  const ordered: RetrievalHit[] = [];
  function boost(item: (typeof pending)[number]) {
    return cap * (item.lexical + (seen.has(item.hit.documentId) ? 0 : 0.1));
  }
  while (pending.length) {
    pending.sort(
      (a, b) =>
        (b.hit.rrfScore ?? 0) + boost(b) - ((a.hit.rrfScore ?? 0) + boost(a)) ||
        compare(a.hit, b.hit),
    );
    const next = pending.shift()!;
    ordered.push({ ...next.hit, rerankBoost: boost(next) });
    seen.add(next.hit.documentId);
  }
  return ordered;
}
