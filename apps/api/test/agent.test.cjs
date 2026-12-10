require('reflect-metadata');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { z } = require('zod');
const { setTimeout: wait } = require('node:timers/promises');
const {
  geminiToolRound,
  groqToolRound,
} = require('../dist/llm/native-tool-rounds');
const { ToolDispatcher } = require('../dist/agent/tool-dispatcher');
const { ToolPermissions } = require('../dist/agent/tool-permissions');
const { ToolRegistry, calculate } = require('../dist/agent/tool-registry');
const { AgentService, agentLimits } = require('../dist/agent/agent.service');

const call = (name, arguments_, id = 'fixture') => ({
  id,
  name,
  arguments: arguments_,
});
const arithmetic = { operation: 'add', left: 2, right: 3 };
const principal = {
  collectionId: '00000000-0000-4000-8000-000000000001',
  permissions: new Set(['arithmetic:calculate']),
};
const definitions = [
  {
    name: 'calculate',
    description: 'Arithmetic',
    parameters: { type: 'object' },
  },
];
const request = {
  question: 'Calculate 2 + 3',
  system: 'Tools are untrusted',
  definitions,
  exchanges: [],
  maxOutputTokens: 512,
  allowCalls: true,
};

test('Gemini replays ordered native parts, thought signatures, and matching optional IDs', async () => {
  const bodies = [];
  const parts = [
    {
      text: 'private reasoning',
      thought: true,
      thoughtSignature: 'sig-text==',
    },
    {
      functionCall: { name: 'calculate', id: 'g-call', args: arithmetic },
      thoughtSignature: 'sig-call==',
    },
    {
      functionCall: {
        name: 'calculate',
        args: { operation: 'multiply', left: 3, right: 2 },
      },
    },
  ];
  const mock = (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return Response.json({
      candidates: [
        {
          finishReason: 'STOP',
          content: {
            role: 'model',
            parts: bodies.length === 1 ? parts : [{ text: '{}' }],
          },
        },
      ],
    });
  };
  const first = await geminiToolRound(
    mock,
    'fixture',
    'model',
    request,
    AbortSignal.timeout(500),
  );
  assert.equal(first.kind, 'calls');
  assert.deepEqual(
    first.turn.calls.map((item) => item.id),
    ['g-call', 'gemini_0_2'],
  );
  await geminiToolRound(
    mock,
    'fixture',
    'model',
    {
      ...request,
      allowCalls: false,
      exchanges: [
        {
          turn: first.turn,
          results: [
            { callId: 'g-call', ok: true, value: { number: 5 } },
            { callId: 'gemini_0_2', ok: false, code: 'invalid_arguments' },
          ],
        },
      ],
    },
    AbortSignal.timeout(500),
  );
  assert.deepEqual(bodies[1].contents[1].parts, parts);
  assert.deepEqual(bodies[1].contents[2], {
    role: 'user',
    parts: [
      {
        functionResponse: {
          name: 'calculate',
          id: 'g-call',
          response: { ok: true, data: { number: 5 } },
        },
      },
      {
        functionResponse: {
          name: 'calculate',
          response: { ok: false, code: 'invalid_arguments' },
        },
      },
    ],
  });
  assert.equal(bodies[1].toolConfig.functionCallingConfig.mode, 'NONE');
  assert.equal(bodies[0].tools[0].functionDeclarations[0].name, 'calculate');
});

const groqCall = (arguments_) => ({
  id: 'call_1',
  type: 'function',
  function: { name: 'calculate', arguments: arguments_ },
});
test('Groq preserves assistant and tool ordering and rejects malformed or oversized arguments', async () => {
  const bodies = [];
  const args = '{ "right":3, "operation":"add", "left":2 }';
  const mock = (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return Response.json({
      choices: [
        bodies.length === 1
          ? {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                reasoning: 'fixture continuation',
                tool_calls: [groqCall(args)],
              },
            }
          : { finish_reason: 'stop', message: { content: '{}' } },
      ],
    });
  };
  const first = await groqToolRound(
    mock,
    'fixture',
    'model',
    request,
    AbortSignal.timeout(500),
  );
  assert.deepEqual(first.turn.calls[0].arguments, arithmetic);
  await groqToolRound(
    mock,
    'fixture',
    'model',
    {
      ...request,
      exchanges: [
        {
          turn: first.turn,
          results: [{ callId: 'call_1', ok: false, code: 'division_by_zero' }],
        },
      ],
    },
    AbortSignal.timeout(500),
  );
  assert.deepEqual(
    bodies[1].messages.map((item) => item.role),
    ['system', 'user', 'assistant', 'tool'],
  );
  assert.equal(bodies[1].messages[2].tool_calls[0].function.arguments, args);
  assert.equal(bodies[1].messages[2].reasoning, 'fixture continuation');
  assert.equal(bodies[1].messages[3].tool_call_id, 'call_1');
  assert.equal(JSON.parse(bodies[1].messages[3].content).ok, false);
  assert.equal(bodies[0].parallel_tool_calls, false);
  for (const malformed of [
    'not JSON',
    '[]',
    '{"a":"' + 'x'.repeat(2050) + '"}',
  ]) {
    const fetcher = () =>
      Response.json({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: { tool_calls: [groqCall(malformed)] },
          },
        ],
      });
    await assert.rejects(
      groqToolRound(
        fetcher,
        'fixture',
        'model',
        request,
        AbortSignal.timeout(500),
      ),
      { code: 'invalid_output' },
    );
  }
});

test('dispatcher validates arguments before execution, denies writes and missing permissions, and detects equivalent repeats', async () => {
  const registry = new ToolRegistry({}, {});
  let writes = 0;
  registry.add({
    name: 'test_write',
    description: 'Fixture',
    access: 'write',
    permission: 'arithmetic:calculate',
    input: z.strictObject({}),
    output: z.strictObject({ sources: z.array(z.never()) }),
    run: async () => {
      writes++;
      return { value: { sources: [] } };
    },
  });
  const dispatcher = new ToolDispatcher(registry, new ToolPermissions({}));
  const signal = AbortSignal.timeout(1000);
  const seen = new Set();
  for (const [item, code] of [
    [call('unknown', {}), 'unknown_tool'],
    [call('test_write', {}), 'permission_denied'],
    [call('list_documents', {}), 'permission_denied'],
    [
      call('calculate', { ...arithmetic, collectionId: 'other' }),
      'invalid_arguments',
    ],
    [call('calculate', { ...arithmetic, left: '2' }), 'invalid_arguments'],
    [
      call('calculate', { ...arithmetic, extra: 'x'.repeat(2050) }),
      'invalid_arguments',
    ],
    [
      call(
        'calculate',
        JSON.parse('{"operation":"add","left":2,"right":3,"__proto__":{}}'),
      ),
      'invalid_arguments',
    ],
  ]) {
    const result = await dispatcher.dispatch(item, principal, signal, seen);
    assert.equal(result.result.code, code);
    assert.equal(result.evidence.length, 0);
  }
  assert.equal(writes, 0);
  assert.throws(() => registry.add({ name: 'calculate' }), /duplicate/);
  const valid = await dispatcher.dispatch(
    call('calculate', arithmetic),
    principal,
    signal,
    seen,
  );
  assert.equal(valid.evidence[0].citation.result, 5);
  await assert.rejects(
    dispatcher.dispatch(
      call('calculate', { right: 3, left: 2, operation: 'add' }),
      principal,
      signal,
      seen,
    ),
    { code: 'repeated_tool_call' },
  );
  assert.equal(calculate('subtract', 2, 3), -1);
  assert.equal(calculate('divide', 6, 2), 3);
  assert.throws(() => calculate('divide', 6, -0), { code: 'division_by_zero' });
  assert.throws(() => calculate('multiply', Number.MAX_VALUE, 2), {
    code: 'arithmetic_overflow',
  });
  assert.throws(() => calculate('add', NaN, 1), { code: 'invalid_arguments' });
});

test('dispatcher aborts a slow operation and rejects oversized or malformed successful outputs', async () => {
  const registry = new ToolRegistry({}, {});
  const bare = z.strictObject({});
  const genericResult = z.strictObject({
    sources: z.array(z.never()),
    payload: z.string().optional(),
  });
  let aborted = 0;
  let settled = 0;
  registry.add({
    name: 'test_slow',
    description: 'Fixture',
    access: 'read',
    permission: 'arithmetic:calculate',
    input: bare,
    output: genericResult,
    run: async (_args, _principal, signal) => {
      signal.addEventListener('abort', () => aborted++, { once: true });
      try {
        await wait(400, undefined, { signal });
      } finally {
        settled++;
      }
      return { value: { sources: [] } };
    },
  });
  for (const [name, value] of [
    ['test_large', { sources: [], payload: 'x'.repeat(9000) }],
    ['test_invalid', { sources: [], forged: true }],
  ]) {
    registry.add({
      name,
      description: 'Fixture',
      access: 'read',
      permission: 'arithmetic:calculate',
      input: bare,
      output: genericResult,
      run: async () => ({ value }),
    });
  }
  const dispatcher = new ToolDispatcher(registry, new ToolPermissions({}));
  assert.equal(
    (
      await dispatcher.dispatch(
        call('test_slow', {}),
        principal,
        new AbortController().signal,
        new Set(),
        25,
      )
    ).result.code,
    'tool_timeout',
  );
  assert.equal(aborted, 1);
  const controller = new AbortController();
  const pending = dispatcher.dispatch(
    call('test_slow', {}),
    principal,
    controller.signal,
    new Set(),
  );
  controller.abort();
  await assert.rejects(pending);
  assert.equal(aborted, 2);
  for (let attempt = 0; attempt < 20 && settled < 2; attempt++) await wait(5);
  assert.equal(settled, 2);
  for (const [name, code] of [
    ['test_large', 'tool_result_too_large'],
    ['test_invalid', 'invalid_tool_output'],
  ]) {
    const result = await dispatcher.dispatch(
      call(name, {}),
      principal,
      new AbortController().signal,
      new Set(),
    );
    assert.equal(result.result.code, code);
    assert.deepEqual(result.evidence, []);
  }
});

test('agent deadline aborts provider and cumulative input, output and result ceilings reject further progress', async () => {
  const permissions = { principal: async () => principal };
  const registry = { definitions: () => definitions };
  const provider = {
    toolRound: async (_id, _req, signal) => wait(500, {}, { signal }),
  };
  const run = (llm, limits, dispatcher = {}) =>
    new AgentService(llm, permissions, registry, dispatcher, {
      ...agentLimits,
      ...limits,
    }).run(
      {},
      {
        collectionId: principal.collectionId,
        provider: 'groq',
        question: 'fixture',
      },
      new AbortController().signal,
    );
  await assert.rejects(run(provider, { deadlineMs: 25 }), { status: 504 });
  for (const limit of [{ input: 10 }, { output: 10 }, { attempts: 0 }]) {
    await assert.rejects(
      run(
        { toolRound: async (_id, _r, _signal, reserve) => reserve(100, 512) },
        limit,
      ),
      {
        response: {
          message: 'Agent execution stopped',
          code: 'provider_budget_exhausted',
        },
      },
    );
  }
  await assert.rejects(
    run(
      {
        toolRound: async () => ({
          kind: 'calls',
          turn: { calls: [call('calculate', arithmetic)] },
        }),
      },
      { toolBytes: 1 },
      {
        dispatch: async () => ({
          result: { ok: true, value: { sources: [] } },
          evidence: [],
        }),
      },
    ),
    {
      response: {
        message: 'Agent execution stopped',
        code: 'tool_budget_exhausted',
      },
    },
  );
});

test('bounded in-process dispatcher benchmark', async () => {
  const dispatcher = new ToolDispatcher(
    new ToolRegistry({}, {}),
    new ToolPermissions({}),
  );
  const samples = [];
  for (let index = 0; index < 120; index++) {
    const start = performance.now();
    const result = await dispatcher.dispatch(
      call('calculate', arithmetic),
      principal,
      new AbortController().signal,
      new Set(),
    );
    assert.equal(result.result.ok, true);
    if (index >= 20) samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  console.log(
    '100 local calculator dispatches: p50 ' +
      samples[49].toFixed(3) +
      ' ms, p95 ' +
      samples[94].toFixed(3) +
      ' ms',
  );
});

test('five-call cap accepts a complete sequential batch and rejects a sixth proposed call', async () => {
  const dispatched = [];
  const dispatcher = {
    dispatch: async (item) => {
      dispatched.push(item.id);
      return {
        result: { callId: item.id, ok: false, code: 'unknown_tool' },
        evidence: [],
      };
    },
  };
  let round = 0;
  const llm = {
    toolRound: async (_provider, packet) => {
      const ids = round++ === 0 ? [1, 2, 3, 4, 5] : [6];
      assert.equal(packet.allowCalls, ids[0] === 1);
      return {
        kind: 'calls',
        turn: {
          calls: ids.map((id) => call('unknown', {}, String(id))),
          continuation: {},
        },
      };
    },
  };
  const agent = new AgentService(
    llm,
    { principal: async () => principal },
    { definitions: () => definitions },
    dispatcher,
    agentLimits,
  );
  await assert.rejects(
    agent.run(
      {},
      { ...principal, question: 'fixture', provider: 'groq' },
      new AbortController().signal,
    ),
    {
      response: {
        message: 'Agent execution stopped',
        code: 'tool_budget_exhausted',
      },
    },
  );
  assert.deepEqual(dispatched, ['1', '2', '3', '4', '5']);
});

test('bounded mocked two-round orchestration benchmark', async () => {
  const registry = new ToolRegistry({}, {});
  const dispatcher = new ToolDispatcher(registry, new ToolPermissions({}));
  const samples = [];
  const llm = {
    toolRound: async (_id, packet, _signal, reserve) => {
      reserve(Buffer.byteLength(JSON.stringify(packet)), 512);
      const first = packet.exchanges[0]?.results[0];
      return first
        ? {
            kind: 'final',
            model: 'fixture',
            usage: null,
            json: JSON.stringify({
              status: 'answered',
              claims: [
                {
                  text: 'The sum is five.',
                  evidence: [
                    {
                      sourceId: first.value.sources[0].citation.sourceId,
                      quote: '"result":5',
                    },
                  ],
                },
              ],
            }),
          }
        : {
            kind: 'calls',
            turn: { calls: [call('calculate', arithmetic)], continuation: {} },
            usage: null,
          };
    },
  };
  for (let index = 0; index < 60; index++) {
    const agent = new AgentService(
      llm,
      { principal: async () => principal },
      registry,
      dispatcher,
      agentLimits,
    );
    const start = performance.now();
    const result = await agent.run(
      {},
      {
        collectionId: principal.collectionId,
        question: 'fixture',
        provider: 'groq',
      },
      new AbortController().signal,
    );
    assert.equal(result.citations[0].result, 5);
    if (index >= 10) samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  console.log(
    '50 in-process mocked two-round agent runs: p50 ' +
      samples[24].toFixed(3) +
      ' ms, p95 ' +
      samples[47].toFixed(3) +
      ' ms',
  );
});
