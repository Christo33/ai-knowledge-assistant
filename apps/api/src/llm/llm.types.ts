import type { NativePlan } from './native-stream';
import type { ToolRound, ToolRoundRequest } from './tool-round.types';

export const PROVIDERS = ['gemini', 'groq'] as const;
export type ProviderId = (typeof PROVIDERS)[number];

export const MAX_INPUT_CHARACTERS = 8000;
export const MAX_OUTPUT_TOKENS = 512;

export interface GenerationRequest {
  system: string;
  user: string;
  maxOutputTokens: number;
  responseFormat?: { name: string; schema: object };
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
  toolsEnabled?: boolean;
  prepareStream?(request: GenerationRequest): NativePlan;
  toolRound?(
    request: ToolRoundRequest,
    signal: AbortSignal,
  ): Promise<ToolRound>;
  generate(
    request: GenerationRequest,
    signal: AbortSignal,
  ): Promise<ProviderResult>;
  countInputTokens?(
    request: GenerationRequest,
    signal: AbortSignal,
  ): Promise<number>;
}

export type LlmErrorCode =
  | 'disabled'
  | 'context_limit'
  | 'concurrency_limit'
  | 'rate_limit'
  | 'budget_exhausted'
  | 'timeout'
  | 'outbound_policy'
  | 'upstream_auth'
  | 'upstream_rejected'
  | 'upstream_transient'
  | 'invalid_output'
  | 'invalid_citation'
  | 'tool_calling_unsupported'
  | 'internal';

export class LlmError extends Error {
  constructor(
    readonly code: LlmErrorCode,
    readonly retryAfterMs = 0,
  ) {
    super(code);
  }
}
