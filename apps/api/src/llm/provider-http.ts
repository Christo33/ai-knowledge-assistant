import {
  reconcileProviderUsage,
  SecurityFault,
} from '../security/security.service';
import { LlmError, TokenUsage } from './llm.types';

const MAX_RESPONSE_BYTES = 128 * 1024;
const TRANSIENT_STATUSES = new Set([429, 500, 502, 503, 504]);

export function retryAfterMs(value: string | null, now = Date.now()): number {
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? 0 : Math.max(0, date - now);
}

export async function postJson(
  fetcher: typeof fetch,
  url: string,
  headers: Record<string, string>,
  body: object,
  signal: AbortSignal,
  maxResponseBytes = MAX_RESPONSE_BYTES,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetcher(url, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if (error instanceof SecurityFault)
      throw new LlmError(
        error.code === 'security_quota' ? 'rate_limit' : 'outbound_policy',
      );
    throw new LlmError(signal.aborted ? 'timeout' : 'upstream_transient');
  }

  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    if (response.status === 401 || response.status === 403)
      throw new LlmError('upstream_auth');
    if (TRANSIENT_STATUSES.has(response.status)) {
      throw new LlmError(
        'upstream_transient',
        retryAfterMs(response.headers.get('retry-after')),
      );
    }
    throw new LlmError('upstream_rejected');
  }

  const reader = response.body?.getReader();
  if (!reader) throw new LlmError('invalid_output');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let length = 0;
  let text = '';
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > maxResponseBytes) throw new LlmError('invalid_output');
      text += decoder.decode(chunk.value, { stream: true });
    }
    const value: unknown = JSON.parse(text + decoder.decode());
    await reconcileProviderUsage(response, value);
    return value;
  } catch {
    throw new LlmError(signal.aborted ? 'timeout' : 'invalid_output');
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

export function normalizeUsage(
  fields: Record<keyof TokenUsage, unknown>,
): TokenUsage | null {
  const usage: TokenUsage = {};
  for (const field of Object.keys(fields) as (keyof TokenUsage)[]) {
    const value = fields[field];
    if (
      typeof value === 'number' &&
      Number.isSafeInteger(value) &&
      value >= 0
    ) {
      usage[field] = value;
    }
  }
  return Object.keys(usage).length ? usage : null;
}
