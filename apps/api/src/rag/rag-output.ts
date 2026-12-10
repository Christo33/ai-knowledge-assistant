import { z } from 'zod';
import { LlmError } from '../llm/llm.types';
import { Citation } from './rag-context';
import { RAG_INSTRUCTIONS } from './rag-prompt';

const outputSchema = z.strictObject({
  status: z.enum(['answered', 'insufficient_evidence']),
  claims: z
    .array(
      z.strictObject({
        text: z
          .string()
          .trim()
          .min(1)
          .max(1200)
          .regex(/^[^\[\]]+$/u),
        evidence: z
          .array(
            z.strictObject({
              sourceId: z.string().max(32),
              quote: z
                .string()
                .max(320)
                .refine((value) => value.trim().length > 0),
            }),
          )
          .min(1)
          .max(5),
      }),
    )
    .max(12),
});

export interface RagAnswer<C = Citation> {
  status: 'answered' | 'insufficient_evidence';
  answer: string;
  citations: C[];
}

export function abstain<C = Citation>(): RagAnswer<C> {
  return {
    status: 'insufficient_evidence',
    answer:
      'There is insufficient evidence in this collection to answer the question.',
    citations: [],
  };
}

export function validateAnswer<C extends { sourceId: string }>(
  json: string,
  sources: { citation: C; excerpt: string }[],
  privateInstructions: readonly string[] = RAG_INSTRUCTIONS,
  rejectUrls = false,
): RagAnswer<C> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new LlmError('invalid_output');
  }
  const checked = outputSchema.safeParse(parsed);
  if (!checked.success) throw new LlmError('invalid_output');
  const { status, claims } = checked.data;
  if (status === 'insufficient_evidence' && !claims.length) return abstain();
  if (status !== 'answered' || !claims.length)
    throw new LlmError('invalid_output');

  const byId = new Map(
    sources.map((source) => [source.citation.sourceId, source]),
  );
  const cited = new Map<string, C>();
  const paragraphs = claims.map((claim) => {
    const text = claim.text.toLowerCase().replace(/\s+/gu, ' ');
    if (
      privateInstructions.some((instruction) =>
        text.includes(instruction.toLowerCase()),
      )
    ) {
      throw new LlmError('invalid_output');
    }
    if (rejectUrls && /(?:[a-z][a-z\d+.-]*:\/\/|www\.)/iu.test(claim.text))
      throw new LlmError('invalid_citation');
    const ids = new Set<string>();
    for (const { sourceId, quote } of claim.evidence) {
      const source = byId.get(sourceId);
      if (!source || !source.excerpt.includes(quote))
        throw new LlmError('invalid_citation');
      ids.add(sourceId);
      cited.set(sourceId, source.citation);
    }
    return claim.text + ' ' + [...ids].map((id) => `[${id}]`).join(' ');
  });
  return {
    status,
    answer: paragraphs.join('\n\n'),
    citations: [...cited.values()],
  };
}
