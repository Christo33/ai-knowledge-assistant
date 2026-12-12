import { hasCredential } from '../security/content';
import { randomBytes } from 'node:crypto';
import type { EvidenceHit } from '../embeddings/semantic-search.service';
import { estimateInputTokens } from '../llm/llm.service';
import { MAX_OUTPUT_TOKENS } from '../llm/llm.types';
import type { RetrievalHit } from '../retrieval/retrieval.types';
import { RAG_OUTPUT_FORMAT, RAG_PROMPT } from './rag-prompt';

export interface Citation {
  sourceId: string;
  collectionId: string;
  documentId: string;
  chunkId: string;
  chunkIndex: number;
  filename: string;
  format: string;
  page?: number;
  start: number;
  end: number;
  similarity?: number;
  retrieval?: RetrievalHit['methods'];
}

type ContextHit = EvidenceHit | RetrievalHit;

export interface ContextSource<T extends ContextHit = ContextHit> {
  citation: Citation;
  excerpt: string;
  hit: T;
}

function normalize(text: string) {
  return text.toLowerCase().replace(/\s+/gu, ' ').trim();
}

export function safeFilename(filename: string) {
  return /[\p{Cc}\p{Cf}/\\]/u.test(filename) ? 'document' : filename;
}

function uncoveredExcerpt(hit: ContextHit, selected: ContextSource[]) {
  const text = Array.from(hit.content);
  let start = hit.start;
  let end = start + text.length;
  for (const source of selected) {
    const old = source.citation;
    if (old.documentId !== hit.documentId) continue;
    const sharedStart = Math.max(start, old.start);
    const sharedEnd = Math.min(end, old.end);
    if (sharedStart >= sharedEnd) continue;
    const shared = text
      .slice(sharedStart - hit.start, sharedEnd - hit.start)
      .join('');
    const prior = Array.from(source.excerpt)
      .slice(sharedStart - old.start, sharedEnd - old.start)
      .join('');
    if (shared !== prior) continue;
    // Keep the longer contiguous uncovered portion. Offsets still address the original chunk.
    if (sharedStart - start >= end - sharedEnd) end = sharedStart;
    else start = sharedEnd;
  }
  return {
    start,
    end,
    excerpt: text.slice(start - hit.start, end - hit.start).join(''),
  };
}

function duplicate(text: string, selected: ContextSource[]) {
  return selected.some((source) => {
    const prior = normalize(source.excerpt);
    const [shorter, longer] =
      text.length <= prior.length ? [text, prior] : [prior, text];
    return (
      shorter === longer ||
      (shorter.length >= 0.8 * longer.length && longer.includes(shorter))
    );
  });
}

function message(question: string, sources: ContextSource[]) {
  return JSON.stringify({
    question,
    sources: sources.map(({ citation, excerpt }) => ({
      sourceId: citation.sourceId,
      page: citation.page,
      excerpt,
    })),
  });
}

export function assembleContext<T extends ContextHit>(
  question: string,
  hits: T[],
  contextTokens: number,
  modelContextTokens: number,
  nonce = randomBytes(6).toString('hex'),
) {
  const sources: ContextSource<T>[] = [];
  const request = {
    system: RAG_PROMPT.system,
    user: message(question, []),
    maxOutputTokens: MAX_OUTPUT_TOKENS,
    responseFormat: RAG_OUTPUT_FORMAT,
  };
  const baseBytes = Buffer.byteLength(request.user, 'utf8');
  if (
    estimateInputTokens(request) + request.maxOutputTokens >
    modelContextTokens
  ) {
    return { sources, request, contextTokens: 0 };
  }

  for (const hit of hits) {
    const { start, end, excerpt } = uncoveredExcerpt(hit, sources);
    if (hasCredential(excerpt) || hasCredential(hit.filename)) continue;
    const normalized = normalize(excerpt);
    if (!normalized || duplicate(normalized, sources)) continue;
    const source: ContextSource<T> = {
      hit,
      excerpt,
      citation: {
        sourceId: `s_${nonce}_${sources.length + 1}`,
        collectionId: hit.collectionId,
        documentId: hit.documentId,
        chunkId: `${hit.documentId}:${hit.chunkIndex}`,
        chunkIndex: hit.chunkIndex,
        filename: safeFilename(hit.filename),
        format: hit.format,
        page: hit.page,
        start,
        end,
        similarity: 'score' in hit ? hit.score : hit.methods.vector?.score,
        retrieval:
          'methods' in hit &&
          (hit.methods.keyword || hit.rrfScore !== undefined)
            ? hit.methods
            : undefined,
      },
    };
    const user = message(question, [...sources, source]);
    // UTF-8 bytes conservatively bound characters and estimate tokens, including JSON metadata.
    if (
      Buffer.byteLength(user, 'utf8') - baseBytes > contextTokens ||
      estimateInputTokens({ ...request, user }) + request.maxOutputTokens >
        modelContextTokens
    )
      break;
    sources.push(source);
    request.user = user;
  }
  return {
    sources,
    request,
    contextTokens: Buffer.byteLength(request.user, 'utf8') - baseBytes,
  };
}
