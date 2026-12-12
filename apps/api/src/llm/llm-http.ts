import { LlmErrorCode } from './llm.types';

export const llmErrors: Record<LlmErrorCode, readonly [number, string]> = {
  disabled: [503, 'Requested provider is unavailable'],
  context_limit: [400, 'Prompt exceeds the configured model context budget'],
  concurrency_limit: [429, 'Too many concurrent generation requests'],
  rate_limit: [429, 'Generation rate limit reached'],
  budget_exhausted: [429, 'Workflow generation budget exhausted'],
  timeout: [504, 'Generation deadline exceeded'],
  outbound_policy: [503, 'Outbound provider operation unavailable'],
  upstream_auth: [503, 'Provider credentials were rejected'],
  upstream_rejected: [502, 'Provider rejected the generation request'],
  upstream_transient: [503, 'Provider is temporarily unavailable'],
  invalid_output: [502, 'Provider returned invalid or incomplete output'],
  invalid_citation: [502, 'Provider returned unsupported citations'],
  tool_calling_unsupported: [
    422,
    'Native tool calling is not enabled for this provider model',
  ],
  internal: [500, 'Generation failed'],
};
