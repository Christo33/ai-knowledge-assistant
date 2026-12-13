export interface SseFrame {
  event: string;
  id?: string;
  data: string;
}

export async function* readSse(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  limits = { frame: 65_536, total: 524_288 },
  received?: () => void,
): AsyncGenerator<SseFrame> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '',
    data: string[] = [],
    event = 'message';
  let id: string | undefined;
  let size = 0,
    total = 0;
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
      received?.();
      total += chunk.value.byteLength;
      if (total > limits.total) throw new Error('sse_total_limit');
      buffer += decoder.decode(chunk.value, { stream: true });
      let end: number;
      while ((end = buffer.search(/[\r\n]/u)) >= 0) {
        if (buffer[end] === '\r' && end === buffer.length - 1) break;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(
          end + (buffer.slice(end, end + 2) === '\r\n' ? 2 : 1),
        );
        size += Buffer.byteLength(line) + 1;
        if (size > limits.frame) throw new Error('sse_frame_limit');
        if (!line) {
          if (data.length) yield { event, id, data: data.join('\n') };
          data = [];
          event = 'message';
          id = undefined;
          size = 0;
          continue;
        }
        if (line.startsWith(':')) continue;
        const separator = line.indexOf(':');
        const key = separator === -1 ? line : line.slice(0, separator);
        const value =
          separator === -1 ? '' : line.slice(separator + 1).replace(/^ /u, '');
        if (key === 'data') data.push(value);
        if (key === 'event') event = value;
        if (key === 'id' && !value.includes('\0')) id = value;
      }
      if (size + Buffer.byteLength(buffer) > limits.frame)
        throw new Error('sse_frame_limit');
    }
    buffer += decoder.decode();
    // A trailing CR can close a blank event line.
    if (buffer === '\r' && data.length) {
      yield { event, id, data: data.join('\n') };
      return;
    }
    if (buffer || data.length) throw new Error('sse_incomplete');
  } finally {
    signal.removeEventListener('abort', abort);
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
