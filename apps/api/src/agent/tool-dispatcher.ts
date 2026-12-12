import { hasCredential, suspicious } from '../security/content';
import { securityContext } from '../security/security.service';
import { Injectable, NotFoundException } from '@nestjs/common';
import { EmbeddingError } from '../embeddings/embedding-types';
import { LlmLimits } from '../llm/llm-limits';
import { LlmError } from '../llm/llm.types';
import type { ToolCall, ToolResult } from '../llm/tool-round.types';
import { ToolPermissions, ToolPrincipal } from './tool-permissions';
import { AgentEvidence, ToolFailure, ToolRegistry } from './tool-registry';

export interface DispatchResult {
  result: ToolResult;
  tool?: string;
  evidence: AgentEvidence[];
  current?: (signal: AbortSignal) => Promise<boolean>;
}

const forbidden = new Set([
  'collectionId',
  'role',
  'roles',
  'userId',
  'permissions',
  '__proto__',
  'constructor',
  'prototype',
]);

@Injectable()
export class ToolDispatcher {
  private readonly active = new LlmLimits();
  constructor(
    private readonly registry: ToolRegistry,
    private readonly permissions: ToolPermissions,
  ) {}

  async dispatch(
    call: ToolCall,
    principal: ToolPrincipal,
    signal: AbortSignal,
    seen: Set<string>,
    timeoutMs?: number,
  ): Promise<DispatchResult> {
    const tool = this.registry.get(call.name);
    const failure = (code: string): DispatchResult => ({
      result: { callId: call.id, ok: false, code },
      tool: tool?.definition.name,
      evidence: [],
    });
    signal.throwIfAborted();
    if (principal.recheck) {
      await principal.recheck();
      signal.throwIfAborted();
    }
    if (!tool) return failure('unknown_tool');
    if (!this.permissions.permits(principal, tool))
      return failure('permission_denied');
    if (
      Object.keys(call.arguments).some((key) => forbidden.has(key)) ||
      Buffer.byteLength(JSON.stringify(call.arguments)) > 2048
    )
      return failure('invalid_arguments');

    if (hasCredential(JSON.stringify(call.arguments)))
      return failure('credential_payload');
    let prepared;
    try {
      prepared = tool.prepare(call.arguments);
    } catch {
      return failure('invalid_arguments');
    }
    if (seen.has(prepared.fingerprint))
      throw new ToolFailure('repeated_tool_call');
    seen.add(prepared.fingerprint);
    const deadline = AbortSignal.any([
      signal,
      AbortSignal.timeout(
        Math.min(timeoutMs ?? Infinity, tool.timeoutMs ?? 10_000),
      ),
    ]);
    let abort!: () => void;
    const aborted = new Promise<never>((_resolve, reject) => {
      abort = () => reject(new ToolFailure('tool_timeout'));
    });
    deadline.addEventListener('abort', abort, { once: true });
    try {
      const { value, current } = await Promise.race([
        this.active.withSlot(() => prepared.run(principal, deadline)),
        aborted,
      ]);
      deadline.throwIfAborted();
      const encoded = JSON.stringify(value);
      if (hasCredential(encoded)) return failure('credential_payload');
      if (
        value.sources.some(
          ({ citation }) =>
            'collectionId' in citation &&
            citation.collectionId !== principal.collectionId,
        )
      )
        return failure('invalid_provenance');
      const scope = securityContext.getStore();
      if (scope && suspicious(encoded))
        await scope.service.audit('suspicious_evidence', scope);
      const result = { callId: call.id, ok: true as const, value };
      if (Buffer.byteLength(JSON.stringify(result)) > 8192)
        return failure('tool_result_too_large');
      return {
        result,
        tool: tool.definition.name,
        evidence: value.sources,
        current,
      };
    } catch (error) {
      signal.throwIfAborted();
      if (deadline.aborted) return failure('tool_timeout');
      if (error instanceof ToolFailure) return failure(error.code);
      if (error instanceof NotFoundException)
        return failure('resource_not_found');
      if (
        error instanceof LlmError &&
        ['rate_limit', 'concurrency_limit'].includes(error.code)
      )
        return failure(error.code);
      if (error instanceof EmbeddingError)
        return failure('retrieval_provider_failed');
      return failure('tool_failed');
    } finally {
      deadline.removeEventListener('abort', abort);
    }
  }
}
