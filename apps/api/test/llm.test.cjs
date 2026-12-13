require('reflect-metadata');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { ValidationPipe } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { LlmModule } = require('../dist/llm/llm.module');
const { LlmLimits } = require('../dist/llm/llm-limits');
const { retryAfterMs } = require('../dist/llm/provider-http');
const { SecurityService } = require('../dist/security/security.service');

const httpFetch = global.fetch;
const localKey = 'a'.repeat(64);
const geminiConfig = {
  GEMINI_API_KEY: 'fixture-gemini-key',
  GEMINI_MODEL: 'fixture-gemini-model',
  GEMINI_CONTEXT_TOKENS: '16000',
};
const groqConfig = {
  GROQ_API_KEY: 'fixture-groq-key',
  GROQ_MODEL: 'fixture/groq-model',
  GROQ_CONTEXT_TOKENS: '16000',
  GROQ_OUTPUT_MODE: 'json_schema',
};
const output = { answer: 'Fixture answer', limitations: ['Mock response'] };

function geminiResponse(answer = JSON.stringify(output), usage) {
  return Response.json({
    candidates: [
      { finishReason: 'STOP', content: { parts: [{ text: answer }] } },
    ],
    usageMetadata: usage,
  });
}

async function createApp(t, config, mockFetch) {
  const env = { ...process.env };
  for (const name of [
    ...Object.keys(geminiConfig),
    ...Object.keys(groqConfig),
    'LLM_TIMEOUT_MS',
  ]) {
    delete process.env[name];
  }
  Object.assign(process.env, {
    COLLECTIONS_API_KEY: localKey,
    NODE_ENV: 'verification',
    AUTH_LEGACY_LOCAL_VERIFICATION: 'true',
    ...config,
  });
  const previousKey = env.COLLECTIONS_API_KEY;
  t.after(() => {
    if (previousKey === undefined) delete process.env.COLLECTIONS_API_KEY;
    else process.env.COLLECTIONS_API_KEY = previousKey;
    for (const name of ['NODE_ENV', 'AUTH_LEGACY_LOCAL_VERIFICATION']) {
      if (env[name] === undefined) delete process.env[name];
      else process.env[name] = env[name];
    }
  });
  global.fetch = mockFetch;
  // Adapter fixtures inject their transport here. The PostgreSQL security
  // integration suite verifies the real P15/P17 authorization boundary.
  const guardedFetch = SecurityService.prototype.fetch;
  SecurityService.prototype.fetch = () => mockFetch;
  let app;
  try {
    app = await NestFactory.create(LlmModule, { logger: false });
  } finally {
    global.fetch = httpFetch;
    SecurityService.prototype.fetch = guardedFetch;
    for (const name of [
      ...Object.keys(geminiConfig),
      ...Object.keys(groqConfig),
      'LLM_TIMEOUT_MS',
    ]) {
      if (env[name] === undefined) delete process.env[name];
      else process.env[name] = env[name];
    }
  }
  t.after(() => app.close());
  app.setGlobalPrefix('api');
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
    }),
  );
  await app.listen(0, '127.0.0.1');
  const url = (await app.getUrl()) + '/api/ai/generate';

  return (
    body = { provider: 'gemini', prompt: 'Fixture prompt' },
    key = localKey,
  ) =>
    httpFetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(key && { 'x-api-key': key }),
      },
      body: JSON.stringify(body),
    });
}

test('HTTP guard, DTO validation, disabled provider, and model context rejection', async (t) => {
  let outbound = 0;
  const call = await createApp(
    t,
    {
      ...geminiConfig,
      GEMINI_CONTEXT_TOKENS: '1400',
      GROQ_MODEL: 'incomplete-model',
    },
    () => {
      outbound++;
      throw new Error('Unexpected provider call');
    },
  );
  assert.equal((await call(undefined, '')).status, 401);
  assert.equal((await call(undefined, 'b'.repeat(64))).status, 401);
  for (const body of [
    { provider: 'unknown', prompt: 'hello' },
    { provider: 'gemini', prompt: 1 },
    { provider: 'gemini', prompt: '   ' },
    { provider: 'gemini', prompt: ' '.repeat(8000) + 'x' },
    { provider: 'gemini', prompt: 'hello', model: 'not-allowed' },
  ]) {
    assert.equal((await call(body)).status, 400);
  }
  assert.equal(
    (await call({ provider: 'gemini', prompt: 'あ'.repeat(1100) })).status,
    400,
  );
  const disabled = await call({ provider: 'groq', prompt: 'hello' });
  assert.equal(disabled.status, 503);
  assert.equal((await disabled.json()).code, 'disabled');
  const savedKey = process.env.COLLECTIONS_API_KEY;
  delete process.env.COLLECTIONS_API_KEY;
  try {
    assert.equal((await call()).status, 401);
  } finally {
    process.env.COLLECTIONS_API_KEY = savedKey;
  }
  assert.equal(outbound, 0);
});

test('provider routing, separate prompt roles, structured format, and provider-only usage', async (t) => {
  const calls = [];
  const call = await createApp(
    t,
    { ...geminiConfig, ...groqConfig },
    (url, init) => {
      calls.push({ url, init, body: JSON.parse(init.body) });
      if (url.includes('googleapis.com')) {
        return geminiResponse(undefined, {
          promptTokenCount: 11,
          candidatesTokenCount: 7,
          thoughtsTokenCount: 2,
          totalTokenCount: 20,
        });
      }
      return Response.json({
        choices: [
          {
            finish_reason: 'stop',
            message: { content: JSON.stringify(output) },
          },
        ],
      });
    },
  );

  const response = await call({
    provider: 'gemini',
    prompt: '  private fixture  ',
  });
  assert.equal(response.status, 200);
  const gemini = await response.json();
  assert.deepEqual(gemini, {
    ...output,
    metadata: {
      provider: 'gemini',
      model: 'fixture-gemini-model',
      promptVersion: 'general-answer-v1',
      latencyMs: gemini.metadata.latencyMs,
      usage: {
        inputTokens: 11,
        outputTokens: 7,
        reasoningTokens: 2,
        totalTokens: 20,
      },
    },
  });
  assert.ok(gemini.metadata.latencyMs >= 0);
  const groqResponse = await call({
    provider: 'groq',
    prompt: 'private fixture',
  });
  assert.equal(groqResponse.status, 200);
  const groq = await groqResponse.json();
  assert.equal(groq.metadata.provider, 'groq');
  assert.equal(groq.metadata.usage, null);
  assert.equal(calls.length, 2);
  assert.equal(
    calls[0].url,
    'https://generativelanguage.googleapis.com/v1beta/models/fixture-gemini-model:generateContent',
  );
  assert.equal(
    calls[0].init.headers['x-goog-api-key'],
    geminiConfig.GEMINI_API_KEY,
  );
  assert.equal(calls[0].init.redirect, 'error');
  assert.equal(calls[0].body.contents[0].parts[0].text, 'private fixture');
  assert.ok(
    !calls[0].body.systemInstruction.parts[0].text.includes('private fixture'),
  );
  assert.equal(calls[0].body.generationConfig.maxOutputTokens, 512);
  assert.equal(
    calls[0].body.generationConfig.responseMimeType,
    'application/json',
  );
  assert.deepEqual(calls[0].body.generationConfig.responseJsonSchema.required, [
    'answer',
    'limitations',
  ]);
  assert.equal(calls[1].url, 'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(
    calls[1].init.headers.Authorization,
    'Bearer ' + groqConfig.GROQ_API_KEY,
  );
  assert.equal(calls[1].body.model, groqConfig.GROQ_MODEL);
  assert.equal(calls[1].body.max_completion_tokens, 512);
  assert.deepEqual(
    calls[1].body.messages.map((message) => message.role),
    ['system', 'user'],
  );
  assert.equal(calls[1].body.messages[1].content, 'private fixture');
  assert.equal(calls[1].body.response_format.json_schema.strict, true);
  assert.doesNotMatch(
    JSON.stringify([gemini, groq]),
    /fixture-(gemini|groq)-key|private fixture/,
  );
});

test('bad output, rejected credentials and malformed upstream requests never retry or leak upstream bodies', async (t) => {
  const responses = [
    geminiResponse('not JSON'),
    geminiResponse(JSON.stringify({ ...output, usage: { inputTokens: 1234 } })),
    new Response('untrusted upstream detail', { status: 401 }),
    new Response('untrusted upstream detail', { status: 400 }),
    new Response('x'.repeat(130 * 1024), { status: 200 }),
  ];
  const call = await createApp(t, { ...geminiConfig, ...groqConfig }, (url) => {
    assert.ok(url.includes('googleapis.com'));
    return responses.shift();
  });
  for (const [expected, code] of [
    [502, 'invalid_output'],
    [502, 'invalid_output'],
    [503, 'upstream_auth'],
    [502, 'upstream_rejected'],
    [502, 'invalid_output'],
  ]) {
    const response = await call();
    assert.equal(response.status, expected);
    const body = await response.json();
    assert.equal(body.code, code);
    assert.doesNotMatch(JSON.stringify(body), /untrusted upstream detail|1234/);
  }
  assert.equal(responses.length, 0);
});

test('one bounded retry respects Retry-After and consumes rate budget', async (t) => {
  const stamps = [];
  const call = await createApp(t, geminiConfig, () => {
    stamps.push(performance.now());
    return stamps.length === 1
      ? new Response(null, { status: 429, headers: { 'Retry-After': '1' } })
      : geminiResponse();
  });
  assert.equal((await call()).status, 200);
  assert.equal(stamps.length, 2);
  assert.ok(stamps[1] - stamps[0] >= 990);
  for (let i = 0; i < 3; i++) assert.equal((await call()).status, 200);
  assert.equal((await call()).status, 429);
  assert.equal(stamps.length, 5);
  assert.equal(
    retryAfterMs(
      'Thu, 01 Jan 2026 00:00:05 GMT',
      Date.parse('2026-01-01T00:00:00Z'),
    ),
    5000,
  );
});

test('no retry when Retry-After exceeds the total deadline and no third attempt', async (t) => {
  const responses = [
    new Response(null, { status: 429, headers: { 'Retry-After': '60' } }),
    new Response(null, { status: 503 }),
    new Response(null, { status: 503 }),
  ];
  const call = await createApp(
    t,
    { ...geminiConfig, LLM_TIMEOUT_MS: '2000' },
    () => responses.shift(),
  );
  assert.equal((await call()).status, 503);
  assert.equal(responses.length, 2);
  assert.equal((await call()).status, 503);
  assert.equal(responses.length, 0);
});

test('overall deadline aborts in-flight provider requests and releases concurrency slots', async (t) => {
  let inflight = 0;
  let calls = 0;
  const call = await createApp(
    t,
    { ...geminiConfig, LLM_TIMEOUT_MS: '500' },
    (_url, { signal }) => {
      calls++;
      if (calls === 3) return geminiResponse();
      inflight++;
      return new Promise((_, reject) =>
        signal.addEventListener(
          'abort',
          () => {
            inflight--;
            reject(signal.reason);
          },
          { once: true },
        ),
      );
    },
  );
  const first = call();
  const second = call();
  for (let i = 0; inflight < 2 && i < 25; i++) await delay(5);
  assert.equal(inflight, 2);
  const busy = await call();
  assert.equal(busy.status, 429);
  assert.equal((await busy.json()).code, 'concurrency_limit');
  assert.equal((await first).status, 504);
  assert.equal((await second).status, 504);
  assert.equal(inflight, 0);
  assert.equal((await call()).status, 200);
  assert.equal(calls, 3);
});

test('daily and minute rate limits use rolling windows', () => {
  const limits = new LlmLimits();
  for (let minute = 0; minute < 10; minute++) {
    for (let request = 0; request < 5; request++)
      limits.recordAttempt(minute * 60_000);
  }
  assert.throws(() => limits.recordAttempt(10 * 60_000), {
    code: 'rate_limit',
  });
  limits.recordAttempt(24 * 60 * 60_000);
});
