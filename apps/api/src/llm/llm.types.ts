export const PROVIDERS = ['gemini', 'groq'] as const;
export type ProviderId = (typeof PROVIDERS)[number];

export const MAX_INPUT_CHARACTERS = 8000;
export const MAX_OUTPUT_TOKENS = 512;

export interface GenerationRequest {
  system: string;
  user: string;
  maxOutputTokens: number;
}

export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  reasoningTokens?: number;
}

export interface ProviderResult {
  json: string;
  usage: TokenUsage | null;
}

export interface LlmProvider {
  id: ProviderId;
  model: string;
  contextTokens: number;
  generate(
    request: GenerationRequest,
    signal: AbortSignal,
  ): Promise<ProviderResult>;
}

export type LlmErrorCode =
  | 'disabled'
  | 'context_limit'
  | 'concurrency_limit'
  | 'rate_limit'
  | 'timeout'
  | 'upstream_auth'
  | 'upstream_rejected'
  | 'upstream_transient'
  | 'invalid_output'
  | 'internal';

export class LlmError extends Error {
  constructor(
    readonly code: LlmErrorCode,
    readonly retryAfterMs = 0,
  ) {
    super(code);
  }
}
