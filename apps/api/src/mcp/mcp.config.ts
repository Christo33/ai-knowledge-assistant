import { z } from 'zod';

export const MCP_REQUEST_BYTES = 32 * 1024;
export const MCP_RESULT_BYTES = 8 * 1024;

export interface McpScope {
  collectionId: string;
  toolTimeoutMs: number;
}

export function readMcpScope(env: NodeJS.ProcessEnv): McpScope {
  const id = z.uuid().safeParse(env.MCP_COLLECTION_ID);
  if (!id.success)
    throw new Error('MCP_COLLECTION_ID must be a configured collection UUID');
  const toolTimeoutMs = Number(env.MCP_TOOL_TIMEOUT_MS ?? 10_000);
  if (
    !Number.isInteger(toolTimeoutMs) ||
    toolTimeoutMs < 1 ||
    toolTimeoutMs > 10_000
  ) {
    throw new Error('MCP_TOOL_TIMEOUT_MS must be between 1 and 10000');
  }
  return { collectionId: id.data.toLowerCase(), toolTimeoutMs };
}
