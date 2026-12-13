import { useCallback, useEffect, useRef, useState } from 'react';
import { sharedAccessToken } from './access-token';

export type StreamInput =
  | { mode: 'keyword'; query: string }
  | { mode: 'generation'; provider: 'gemini' | 'groq'; prompt: string };
type Usage = Partial<
  Record<
    'inputTokens' | 'outputTokens' | 'totalTokens' | 'reasoningTokens',
    number
  >
>;
export type Result =
  | { mode: 'keyword'; sources: { documentId: string; chunkIndex: number }[] }
  | {
      mode: 'generation';
      output: { answer: string; limitations: string[] };
      usage: Usage | null;
    };
export type StreamState = {
  status:
    | 'idle'
    | 'opening'
    | 'running'
    | 'cancel_requested'
    | 'completed'
    | 'cancelled'
    | 'interrupted'
    | 'failed'
    | 'unavailable';
  key?: string;
  result?: Result;
};
interface Options {
  apiBase: string;
  collectionId: string;
  accessToken: () => Promise<string>;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const terminal = new Set(['completed', 'cancelled', 'interrupted', 'failed']);
type Wire = Record<string, unknown>;
function record(value: unknown): Wire {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw Error('invalid_stream_data');
  return value as Wire;
}
function validResult(value: unknown): Result {
  const result = record(value);
  if (
    result.mode === 'keyword' &&
    Array.isArray(result.sources) &&
    result.sources.length <= 5 &&
    result.sources.every((source) => {
      const item = record(source);
      return (
        typeof item.documentId === 'string' &&
        uuid.test(item.documentId) &&
        typeof item.chunkIndex === 'number' &&
        Number.isInteger(item.chunkIndex) &&
        item.chunkIndex >= 0
      );
    })
  )
    return result as unknown as Result;
  if (result.mode === 'generation') {
    const output = record(result.output);
    if (
      typeof output.answer === 'string' &&
      output.answer.length <= 6000 &&
      Array.isArray(output.limitations) &&
      output.limitations.length <= 12 &&
      output.limitations.every(
        (item) => typeof item === 'string' && item.length <= 1000,
      ) &&
      (result.usage === null ||
        Object.entries(record(result.usage)).every(
          ([key, value]) =>
            [
              'inputTokens',
              'outputTokens',
              'totalTokens',
              'reasoningTokens',
            ].includes(key) &&
            typeof value === 'number' &&
            Number.isSafeInteger(value) &&
            value >= 0,
        ))
    )
      return result as unknown as Result;
  }
  throw Error('invalid_stream_result');
}

export async function consumeStream(
  response: Response,
  signal: AbortSignal,
  emit: (state: StreamState) => void,
) {
  if (
    !response.body ||
    response.headers.get('content-type')?.split(';')[0] !== 'text/event-stream'
  )
    throw Error('unexpected_content_type');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const encoder = new TextEncoder();
  const seen = new Set<string>();
  let buffer = '',
    bytes = 0,
    execution = '',
    stream = '',
    last: StreamState | undefined;
  const abort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 65_536) throw Error('stream_limit');
      buffer += decoder.decode(chunk.value, { stream: true });
      let separator: RegExpExecArray | null;
      while ((separator = /\r?\n\r?\n/u.exec(buffer)) !== null) {
        const frame = buffer.slice(0, separator.index);
        buffer = buffer.slice(separator.index + separator[0].length);
        if (encoder.encode(frame).byteLength > 8192) throw Error('event_limit');
        let type = '',
          id = '';
        const lines: string[] = [];
        for (const line of frame.split(/\r?\n/u)) {
          if (line.startsWith('event: ')) type = line.slice(7);
          if (line.startsWith('id: ')) id = line.slice(4);
          if (line.startsWith('data: ')) lines.push(line.slice(6));
        }
        if (!lines.length) continue;
        if (!uuid.test(id)) throw Error('invalid_event_id');
        if (seen.has(id)) continue;
        if (seen.size >= 256) throw Error('event_limit');
        seen.add(id);
        const event = record(JSON.parse(lines.join('\n')));
        if (
          event.schemaVersion !== 1 ||
          event.type !== type ||
          typeof event.executionId !== 'string' ||
          !uuid.test(event.executionId) ||
          typeof event.streamId !== 'string' ||
          !uuid.test(event.streamId) ||
          (execution &&
            (event.executionId !== execution || event.streamId !== stream))
        )
          throw Error('invalid_event');
        execution = event.executionId;
        stream = event.streamId;
        if (last && terminal.has(last.status)) continue;
        if (type === 'started') last = { status: 'running' };
        else if (type === 'completed')
          last = { status: 'completed', result: validResult(event.result) };
        else if (type === 'cancelled') last = { status: 'cancelled' };
        else if (type === 'error')
          last = {
            status: event.code === 'interrupted' ? 'interrupted' : 'failed',
          };
        else if (
          type === 'heartbeat' ||
          type === 'usage' ||
          type === 'provider_delta'
        )
          continue;
        else throw Error('invalid_event_type');
        emit(last);
      }
      if (encoder.encode(buffer).byteLength > 8192) throw Error('event_limit');
    }
    if (buffer + decoder.decode() || !last || !terminal.has(last.status))
      throw Error('stream_interrupted');
    return last;
  } finally {
    signal.removeEventListener('abort', abort);
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    const abort = () => {
      clearTimeout(timer);
      reject(new Error('cancelled'));
    };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) {
      signal.removeEventListener('abort', abort);
      abort();
    }
  });
}

async function tokenWithin(get: Options['accessToken'], signal: AbortSignal) {
  const budget = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  let stop = () => {};
  const abort = new Promise<never>((_resolve, reject) => {
    stop = () => reject(Error('credentials_unavailable'));
    budget.addEventListener('abort', stop, { once: true });
    if (budget.aborted) stop();
  });
  try {
    return await Promise.race([sharedAccessToken(get), abort]);
  } finally {
    budget.removeEventListener('abort', stop);
  }
}

export async function recoverStream(
  statusUrl: string,
  getToken: Options['accessToken'],
  signal: AbortSignal,
): Promise<StreamState> {
  let state: StreamState = { status: 'unavailable' };
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt)
      await delay(800 * 2 ** attempt * (0.85 + Math.random() * 0.3), signal);
    signal.throwIfAborted();
    try {
      const token = await tokenWithin(getToken, signal);
      const response = await fetch(statusUrl, {
        headers: { Authorization: 'Bearer ' + token },
        signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
        redirect: 'error',
        cache: 'no-store',
      });
      if ([401, 403].includes(response.status))
        return { status: 'unavailable' };
      if (!response.ok) continue;
      const result = record(await response.json());
      if (result.status === 'completed')
        return { status: 'completed', result: validResult(result.result) };
      if (
        result.status === 'failed' ||
        result.status === 'cancelled' ||
        result.status === 'interrupted'
      )
        return { status: result.status };
      if (result.status === 'running' || result.status === 'cancel_requested')
        state = { status: result.status };
    } catch {
      signal.throwIfAborted();
    }
  }
  return state;
}

export function useExecutionStream({
  apiBase,
  collectionId,
  accessToken,
}: Options) {
  const [state, setState] = useState<StreamState>({ status: 'idle' });
  const view = useRef(0);
  const active = useRef<
    | {
        request: AbortController;
        recovery: AbortController;
        key: string;
      }
    | undefined
  >(undefined);
  const endpoint =
    apiBase.replace(/\/$/u, '') +
    '/streams/' +
    encodeURIComponent(collectionId);
  useEffect(() => {
    return () => {
      view.current++;
      active.current?.request.abort();
      active.current?.recovery.abort();
      active.current = undefined;
    };
  }, [endpoint, accessToken]);

  const start = useCallback(
    async (input: StreamInput, allowCollectionInference = false) => {
      if (active.current) return;
      const key = crypto.randomUUID();
      const request = new AbortController(),
        recovery = new AbortController();
      const current = { key, request, recovery };
      const generation = ++view.current;
      active.current = current;
      const update = (next: StreamState) => {
        if (generation === view.current) setState({ ...next, key });
      };
      update({ status: 'opening' });
      try {
        const signal = AbortSignal.any([
          request.signal,
          AbortSignal.timeout(65_000),
        ]);
        const token = await tokenWithin(accessToken, signal);
        const response = await fetch(endpoint, {
          method: 'POST',
          signal,
          redirect: 'error',
          cache: 'no-store',
          headers: {
            Authorization: 'Bearer ' + token,
            'Content-Type': 'application/json',
            'X-Execution-Key': key,
            ...(allowCollectionInference
              ? { 'X-Allow-Collection-Inference': 'true' }
              : {}),
          },
          body: JSON.stringify(input),
        });
        if (!response.ok && response.status !== 409) {
          update({ status: 'unavailable' });
          return;
        }
        if (response.status === 409) {
          update(
            await recoverStream(
              endpoint + '/' + key,
              accessToken,
              recovery.signal,
            ),
          );
          return;
        }
        await consumeStream(response, signal, update);
      } catch {
        if (generation === view.current && !recovery.signal.aborted) {
          try {
            update(
              await recoverStream(
                endpoint + '/' + key,
                accessToken,
                recovery.signal,
              ),
            );
          } catch {
            update({ status: 'unavailable' });
          }
        }
      } finally {
        if (active.current === current) active.current = undefined;
      }
    },
    [accessToken, endpoint],
  );

  const cancel = useCallback(async () => {
    const running = active.current;
    if (!running || running.request.signal.aborted) return;
    try {
      const token = await tokenWithin(accessToken, running.recovery.signal);
      await fetch(endpoint + '/' + running.key, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer ' + token },
        signal: AbortSignal.any([
          running.recovery.signal,
          AbortSignal.timeout(4000),
        ]),
        redirect: 'error',
      });
    } catch {
      /* Local abort still closes the stream. */
    } finally {
      running.request.abort();
    }
  }, [accessToken, endpoint]);
  const refreshStatus = useCallback(async () => {
    const key = state.key;
    if (!key || active.current || terminal.has(state.status)) return;
    const request = new AbortController(),
      recovery = new AbortController();
    const current = { key, request, recovery };
    active.current = current;
    const generation = ++view.current;
    try {
      const snapshot = await recoverStream(
        endpoint + '/' + key,
        accessToken,
        recovery.signal,
      );
      if (generation === view.current) setState({ ...snapshot, key });
    } catch {
      /* The view can disappear while an authenticated refresh is pending. */
    } finally {
      if (active.current === current) active.current = undefined;
    }
  }, [accessToken, endpoint, state.key, state.status]);
  return { state, start, cancel, refreshStatus };
}
