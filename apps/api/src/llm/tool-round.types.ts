import type { TokenUsage } from './llm.types';

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: object;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export type ToolResult =
  | { callId: string; ok: true; value: object }
  | { callId: string; ok: false; code: string };

export interface ToolTurn {
  calls: ToolCall[];
  // Only the same provider adapter consumes this verified native message.
  continuation: object;
}

export interface ToolRoundRequest {
  system: string;
  question: string;
  definitions: ToolDefinition[];
  exchanges: { turn: ToolTurn; results: ToolResult[] }[];
  allowCalls: boolean;
  maxOutputTokens: number;
}

export type ToolRound =
  | { kind: 'calls'; turn: ToolTurn; usage: TokenUsage | null }
  | { kind: 'final'; json: string; usage: TokenUsage | null };
