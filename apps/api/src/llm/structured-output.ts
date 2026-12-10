import { z } from 'zod';
import { LlmError } from './llm.types';

export const answerJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    answer: { type: 'string' },
    limitations: { type: 'array', items: { type: 'string' } },
  },
  required: ['answer', 'limitations'],
};

const answerSchema = z.strictObject({
  answer: z.string().trim().min(1).max(6000),
  limitations: z.array(z.string().trim().min(1).max(1000)).max(12),
});

export type StructuredAnswer = z.infer<typeof answerSchema>;

export function parseAnswer(json: string): StructuredAnswer {
  let decoded: unknown;
  try {
    decoded = JSON.parse(json);
  } catch {
    throw new LlmError('invalid_output');
  }
  const result = answerSchema.safeParse(decoded);
  if (!result.success) throw new LlmError('invalid_output');
  return result.data;
}
