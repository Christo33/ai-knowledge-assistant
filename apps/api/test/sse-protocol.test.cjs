const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { readSse } = require('../dist/streaming/sse-parser');
const { encodeEvent } = require('../dist/streaming/stream-events');
const { decodeNative, nativeResponse } = require('../dist/llm/native-stream');

const encoder = new TextEncoder();
const frames = (...packets) =>
  packets
    .map(
      (packet) =>
        'data: ' +
        (typeof packet === 'string' ? packet : JSON.stringify(packet)) +
        '\n\n',
    )
    .join('');
const body = (text, split = 7) =>
  new ReadableStream({
    start(controller) {
      const bytes = encoder.encode(text);
      for (let i = 0; i < bytes.length; i += split)
        controller.enqueue(bytes.slice(i, i + split));
      controller.close();
    },
  });
const signal = () => new AbortController().signal;
async function collect(stream) {
  const out = [];
  for await (const value of stream) out.push(value);
  return out;
}

test('incremental UTF-8, mixed frame boundaries, multiline data and comments', async () => {
  const text =
    ': keepalive\r\nevent: custom\r\ndata: 🧪\r\ndata: second\r\n\r\ndata: next\n\n';
  const data = await collect(readSse(body(text, 1), signal()));
  assert.deepEqual(
    data.map((item) => [item.event, item.data]),
    [
      ['custom', '🧪\nsecond'],
      ['message', 'next'],
    ],
  );
  await assert.rejects(
    collect(readSse(body('data: unclosed'), signal())),
    /incomplete/,
  );
  await assert.rejects(
    collect(
      readSse(body('data: ' + 'a'.repeat(128)), signal(), {
        frame: 64,
        total: 4096,
      }),
    ),
    /frame_limit/,
  );
  await assert.rejects(
    collect(
      readSse(body('data: ' + 'a'.repeat(128)), signal(), {
        frame: 256,
        total: 64,
      }),
    ),
    /total_limit/,
  );
  await assert.rejects(
    collect(
      readSse(
        new ReadableStream({
          start(c) {
            c.enqueue(Uint8Array.of(0xff));
            c.close();
          },
        }),
        signal(),
      ),
    ),
  );
});

test('native Groq completion and usage fixtures, no hidden reasoning or tool execution', async () => {
  const stream = frames(
    {
      choices: [
        { index: 0, delta: { content: '{"answer":"é', reasoning: 'internal' } },
      ],
    },
    {
      choices: [
        {
          index: 0,
          delta: { content: '🧪","limitations":[]}' },
          finish_reason: 'stop',
        },
      ],
      x_groq: {
        usage: {
          prompt_tokens: 17,
          completion_tokens: 9,
          total_tokens: 26,
          completion_tokens_details: { reasoning_tokens: 2 },
        },
      },
    },
    '[DONE]',
  );
  const result = await decodeNative('groq', body(stream, 1), signal());
  assert.deepEqual(result.usage, {
    inputTokens: 17,
    outputTokens: 9,
    totalTokens: 26,
    reasoningTokens: 2,
  });
  assert.deepEqual(JSON.parse(result.json), { answer: 'é🧪', limitations: [] });
  assert.ok(!result.deltas.join('').includes('internal'));
  await assert.rejects(
    decodeNative(
      'groq',
      body(stream.replace('data: [DONE]\n\n', '')),
      signal(),
    ),
  );
  await assert.rejects(
    decodeNative(
      'groq',
      body(
        frames(
          { choices: [{ index: 0, delta: { tool_calls: [{}] } }] },
          '[DONE]',
        ),
      ),
      signal(),
    ),
  );
  await assert.rejects(decodeNative('groq', body(frames('[DONE]')), signal()));
});

test('Gemini completion, safety, malformed JSON and missing usage fixtures', async () => {
  const stopped = frames({
    candidates: [
      {
        content: {
          parts: [
            { text: 'private thought', thought: true },
            { text: '{"answer":"test","limitations":[]}' },
          ],
        },
        finishReason: 'STOP',
      },
    ],
  });
  const result = await decodeNative('gemini', body(stopped), signal());
  assert.equal(result.usage, null);
  assert.equal(result.json, '{"answer":"test","limitations":[]}');
  await assert.rejects(
    decodeNative(
      'gemini',
      body(frames({ promptFeedback: { blockReason: 'SAFETY' } })),
      signal(),
    ),
  );
  await assert.rejects(
    decodeNative('gemini', body('data: badJSON\n\n'), signal()),
  );
  await assert.rejects(
    decodeNative(
      'gemini',
      body(stopped.replace('STOP', 'MAX_TOKENS')),
      signal(),
    ),
  );
});

test('abort propagates to a controlled provider reader, with no retries', async () => {
  const abort = new AbortController();
  let requests = 0,
    cancellations = 0;
  const plan = {
    url: 'https://example.test/provider-fixture',
    headers: {},
    body: {},
    fetcher: async (_url, init) => {
      requests++;
      assert.ok(init.signal instanceof AbortSignal);
      return new Response(
        new ReadableStream({
          cancel() {
            cancellations++;
          },
        }),
        { headers: { 'Content-Type': 'text/event-stream' } },
      );
    },
  };
  const pending = nativeResponse('groq', plan, abort.signal);
  setTimeout(() => abort.abort(), 30);
  await assert.rejects(pending, { code: 'timeout' });
  assert.equal(requests, 1);
  assert.equal(cancellations, 1);
});

test('emission rejects invalid IDs and payloads and escapes line injection', () => {
  const id = randomUUID();
  const result = {
    mode: 'generation',
    output: { answer: 'hello\n\nid: fake', limitations: [] },
    usage: null,
  };
  const frame = encodeEvent({ type: 'completed', result }, id, id, id);
  assert.equal(frame.split('\n').length, 5);
  assert.throws(() =>
    encodeEvent(
      { type: 'completed', result },
      id,
      id,
      'malicious\nevent: completed',
    ),
  );
  assert.throws(() =>
    encodeEvent({ type: 'completed', result }, id, id, id, 100),
  );
});

test('bounded Node writable backpressure aborts without accumulating frames', async () => {
  const { PassThrough } = require('node:stream');
  const {
    StreamService,
    streamLimits,
  } = require('../dist/streaming/stream.service');
  const { setTimeout } = require('node:timers/promises');
  const service = new StreamService(undefined, undefined);
  const sink = new PassThrough({ highWaterMark: 1 });
  const controller = new AbortController();
  const peer = {
    id: randomUUID(),
    streamId: randomUUID(),
    response: sink,
    controller,
    writing: false,
    bytesSent: 0,
  };
  const started = performance.now();
  const keepAlive = setTimeout(streamLimits.drainMs + 50, undefined, {
    ref: true,
  });
  await assert.rejects(service.write(peer, { type: 'started' }));
  assert.equal(controller.signal.reason, 'slow_client');
  assert.ok(
    sink.writableLength <= 8192 &&
      performance.now() - started < streamLimits.drainMs + 500,
  );
  assert.equal(sink.listenerCount('drain'), 0);
  sink.destroy();
  await keepAlive;
});
