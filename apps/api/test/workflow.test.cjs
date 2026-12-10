const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');
const { test } = require('node:test');
const { WorkflowService } = require('../dist/workflows/workflow.service');
const {
  workflowInput,
  workflowLimits,
} = require('../dist/workflows/workflow.schema');
const { ToolDispatcher } = require('../dist/agent/tool-dispatcher');
const { ToolPermissions } = require('../dist/agent/tool-permissions');
const { LlmError } = require('../dist/llm/llm.types');

const base = { collectionId: randomUUID(), question: 'test workflow request' };
const calculate = {
  name: 'calculate',
  arguments: { operation: 'add', left: 1, right: 2 },
};
function harness({ dispatch, classify, rag, contextTokens } = {}) {
  const calls = [];
  const service = new WorkflowService(
    {
      principal: async (_request, collectionId) => ({
        collectionId,
        permissions: new Set(),
      }),
    },
    {
      approve: (principal, query, remoteTool) => ({
        ...principal,
        researchQuery: query,
        remoteTool,
      }),
    },
    {
      dispatch: async (call, principal, signal, seen) => {
        calls.push(call.name);
        if (dispatch) return dispatch(call, principal, signal, seen);
        return {
          tool: call.name,
          result: {
            callId: call.id,
            ok: true,
            value:
              call.name === 'search_knowledge'
                ? { mode: 'keyword', requestedMode: 'keyword', degraded: null }
                : {},
          },
          evidence: [],
        };
      },
    },
    {
      contextTokens: contextTokens ?? (() => 16_000),
      generateStructured: async (
        _provider,
        _input,
        _version,
        parse,
        signal,
        options,
      ) => {
        assert.equal(options.retry, false);
        assert.equal(options.countTokens, false);
        options.reserveAttempt();
        return { output: parse(await classify(signal)) };
      },
    },
    { ask: rag },
  );
  service.onModuleInit();
  return {
    service,
    calls,
    run: (options, signal = AbortSignal.timeout(2000)) =>
      service.run({}, workflowInput.parse({ ...base, ...options }), signal),
  };
}

test('compiled graph uses explicit conditional edges and reports genuine partial outcomes', async () => {
  const runner = harness({
    dispatch: async (call) =>
      call.name === 'search_web'
        ? {
            result: {
              callId: call.id,
              ok: false,
              code: 'research_unavailable',
            },
            evidence: [],
          }
        : {
            tool: call.name,
            result: {
              callId: call.id,
              ok: true,
              value: {
                mode: 'keyword',
                requestedMode: 'keyword',
                degraded: null,
              },
            },
            evidence: [],
          },
  });
  const result = await runner.run({
    workflow: 'combined',
    webResearchQuery: 'public lookup',
    action: calculate,
  });
  assert.equal(result.status, 'partial');
  assert.equal(result.routing, 'explicit');
  assert.deepEqual(result.plan, ['knowledge', 'research', 'action']);
  assert.deepEqual(runner.calls, [
    'search_knowledge',
    'search_web',
    'calculate',
  ]);
  assert.deepEqual(result.budgets, { nodes: 5, llmCalls: 0, toolCalls: 3 });
  assert.deepEqual(result.errors, ['research_unavailable']);
  assert.equal((await runner.run({ workflow: 'research' })).status, 'blocked');
  assert.equal(runner.calls.length, 3);
});

test('state stays isolated between concurrent requests and the third receives bounded admission', async () => {
  const runner = harness({
    dispatch: async (call, principal) => {
      await wait(50);
      return {
        tool: call.name,
        result: { callId: call.id, ok: true, value: {} },
        evidence: [
          {
            citation: {
              kind: 'calculation',
              sourceId: 's_123456789abc_1',
              result: principal.collectionId === base.collectionId ? 3 : 4,
            },
            excerpt: 'arithmetic result',
          },
        ],
      };
    },
  });
  const other = randomUUID();
  const [first, second, third] = await Promise.all([
    runner.run({ workflow: 'action', action: calculate }),
    runner.run({ workflow: 'action', collectionId: other, action: calculate }),
    runner.run({ workflow: 'action', action: calculate }),
  ]);
  assert.notEqual(first.requestId, second.requestId);
  assert.equal(first.citations[0].result, 3);
  assert.equal(second.citations[0].result, 4);
  assert.equal(third.status, 'blocked');
  assert.deepEqual(third.errors, ['concurrency_limit']);
});

test('semantic classification validates the enum, counts its one attempt and never accepts a plan', async (t) => {
  const previous = process.env.WORKFLOW_EXTERNAL_AI_ENABLED;
  process.env.WORKFLOW_EXTERNAL_AI_ENABLED = 'true';
  t.after(() => {
    if (previous === undefined) delete process.env.WORKFLOW_EXTERNAL_AI_ENABLED;
    else process.env.WORKFLOW_EXTERNAL_AI_ENABLED = previous;
  });
  const valid = harness({ classify: async () => '{"intent":"knowledge"}' });
  const success = await valid.run({ workflow: 'auto', provider: 'groq' });
  assert.equal(success.routing, 'semantic');
  assert.equal(success.budgets.llmCalls, 1);
  assert.deepEqual(valid.calls, ['search_knowledge']);
  const forged = harness({
    classify: async () => '{"intent":"action","plan":["delete_ticket"]}',
  });
  const fail = await forged.run({
    workflow: 'auto',
    provider: 'groq',
    action: calculate,
  });
  assert.equal(fail.status, 'failed');
  assert.deepEqual(fail.errors, ['invalid_output']);
  assert.deepEqual(forged.calls, []);
  const absent = harness({
    classify: async () => {
      throw new LlmError('disabled');
    },
  });
  assert.deepEqual(
    (await absent.run({ workflow: 'auto', provider: 'groq' })).errors,
    ['disabled'],
  );
  const unavailableRag = harness({
    contextTokens: () => {
      throw new LlmError('disabled');
    },
  });
  assert.equal(
    (
      await unavailableRag.run({
        provider: 'groq',
        knowledge: { answer: true },
      })
    ).status,
    'blocked',
  );
});

test('shared dispatcher denies writes and DTO rejects unapproved operation names and extra fields', async () => {
  let executed = false;
  const dispatcher = new ToolDispatcher(
    {
      get: () => ({
        access: 'write',
        permission: 'ticket:read',
        definition: { name: 'get_ticket' },
        prepare: () => {
          executed = true;
        },
      }),
    },
    new ToolPermissions({}),
  );
  const runner = harness({
    dispatch: (call, principal, signal, seen) =>
      dispatcher.dispatch(
        call,
        { ...principal, permissions: new Set(['ticket:read']) },
        signal,
        seen,
      ),
  });
  const denied = await runner.run({
    workflow: 'action',
    action: { name: 'get_ticket', arguments: {} },
  });
  assert.deepEqual(denied.errors, ['permission_denied']);
  assert.equal(executed, false);
  assert.equal(
    workflowInput.safeParse({
      ...base,
      action: { name: 'delete_ticket', arguments: {} },
    }).success,
    false,
  );
  assert.equal(
    workflowInput.safeParse({ ...base, role: 'admin' }).success,
    false,
  );
});

test('budget exhaustion prevents tool execution and cancellation is propagated to the in-flight operation', async () => {
  const runner = harness();
  const original = workflowLimits.toolCalls;
  try {
    workflowLimits.toolCalls = 0;
    const capped = await runner.run({ workflow: 'action', action: calculate });
    assert.equal(capped.status, 'failed');
    assert.deepEqual(capped.errors, ['budget_exhausted']);
    assert.deepEqual(runner.calls, []);
  } finally {
    workflowLimits.toolCalls = original;
  }

  const controller = new AbortController();
  let observed = false;
  const slow = harness({
    dispatch: async (_call, _principal, signal) => {
      queueMicrotask(() => controller.abort());
      await wait(1000, undefined, { signal }).catch(() => {
        observed = signal.aborted;
      });
      signal.throwIfAborted();
    },
  });
  const cancelled = await slow.run(
    { workflow: 'action', action: calculate },
    controller.signal,
  );
  assert.equal(cancelled.status, 'cancelled');
  assert.deepEqual(cancelled.citations, []);
  await wait(5);
  assert.equal(observed, true);
});

test('foreign, stale and fabricated evidence fails validation and a later request recovers', async () => {
  let outcome = 'foreign';
  const runner = harness({
    dispatch: async (call, principal) => {
      const citation = {
        kind: 'document',
        sourceId: 's_123456789abc_1',
        collectionId:
          outcome === 'foreign' ? randomUUID() : principal.collectionId,
        documentId: randomUUID(),
        filename: 'fixture.txt',
        format: 'TXT',
        sizeBytes: 7,
        status: 'SUCCEEDED',
      };
      return {
        tool: call.name,
        result: {
          callId: outcome === 'fabricated' ? randomUUID() : call.id,
          ok: true,
          value: {},
        },
        evidence: [{ citation, excerpt: 'fixture' }],
        current: async () => outcome !== 'stale',
      };
    },
  });
  for (const [next, code] of [
    ['foreign', 'invalid_citation'],
    ['stale', 'stale_context'],
    ['fabricated', 'invalid_tool_receipt'],
  ]) {
    outcome = next;
    const invalid = await runner.run({
      workflow: 'action',
      action: { name: 'list_documents', arguments: {} },
    });
    assert.equal(invalid.status, 'failed');
    assert.deepEqual(invalid.errors, [code]);
    assert.deepEqual(invalid.evidence, []);
  }
  outcome = 'valid';
  const recovered = await runner.run({
    workflow: 'action',
    action: { name: 'list_documents', arguments: {} },
  });
  assert.equal(recovered.status, 'completed');
  assert.equal(recovered.citations.length, 1);
});
