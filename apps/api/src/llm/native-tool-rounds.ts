import { z } from 'zod';
import { LlmError } from './llm.types';
import { normalizeUsage, postJson } from './provider-http';
import type {
  ToolResult,
  ToolRound,
  ToolRoundRequest,
} from './tool-round.types';

const name = z.string().regex(/^[\w.:-]{1,64}$/);
const id = z.string().regex(/^[\w.:-]{1,128}$/);
const args = z.custom<Record<string, unknown>>(
  (value) =>
    value !== null && typeof value === 'object' && !Array.isArray(value),
);
const text = z.string().max(8192);
const geminiPart = z
  .looseObject({
    text: text.optional(),
    thought: z.boolean().optional(),
    thoughtSignature: z.string().max(24000).optional(),
    functionCall: z
      .strictObject({ id: id.optional(), name, args: args.optional() })
      .optional(),
  })
  .refine(
    (p) =>
      p.text !== undefined ||
      p.functionCall !== undefined ||
      p.thoughtSignature !== undefined,
  );
const geminiMessage = z.object({
  role: z.literal('model').optional(),
  parts: z.array(geminiPart).min(1).max(20),
});
const geminiEnvelope = z.object({
  candidates: z
    .array(
      z.object({ finishReason: z.literal('STOP'), content: geminiMessage }),
    )
    .length(1),
  usageMetadata: z
    .object({
      promptTokenCount: z.unknown(),
      candidatesTokenCount: z.unknown(),
      totalTokenCount: z.unknown(),
      thoughtsTokenCount: z.unknown(),
    })
    .nullish(),
});
const groqMessage = z.object({
  role: z.literal('assistant').optional(),
  content: text.nullish(),
  reasoning: text.nullish(),
  tool_calls: z
    .array(
      z.strictObject({
        id,
        type: z.literal('function'),
        function: z.strictObject({ name, arguments: z.string().max(2048) }),
      }),
    )
    .max(5)
    .optional(),
});
const groqEnvelope = z.object({
  choices: z
    .array(
      z.object({
        finish_reason: z.enum(['stop', 'tool_calls']),
        message: groqMessage,
      }),
    )
    .length(1),
  usage: z
    .object({
      prompt_tokens: z.unknown(),
      completion_tokens: z.unknown(),
      total_tokens: z.unknown(),
      completion_tokens_details: z
        .object({ reasoning_tokens: z.unknown() })
        .nullish(),
    })
    .nullish(),
});

function checked<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new LlmError('invalid_output');
  return parsed.data;
}

function checkBytes(value: string, limit: number) {
  if (Buffer.byteLength(value) > limit) throw new LlmError('invalid_output');
}

function wireResult(result: ToolResult) {
  return result.ok
    ? { ok: true, data: result.value }
    : { ok: false, code: result.code };
}

function checkResultOrder(results: ToolResult[], callIds: string[]) {
  if (
    results.length !== callIds.length ||
    results.some((result, index) => result.callId !== callIds[index])
  ) {
    throw new LlmError('invalid_output');
  }
}

export async function geminiToolRound(
  fetcher: typeof fetch,
  key: string,
  model: string,
  request: ToolRoundRequest,
  signal: AbortSignal,
): Promise<ToolRound> {
  const contents: object[] = [
    { role: 'user', parts: [{ text: request.question }] },
  ];
  for (const { turn, results } of request.exchanges) {
    const message = checked(geminiMessage, turn.continuation);
    const calls = message.parts.flatMap((part) => part.functionCall ?? []);
    checkResultOrder(
      results,
      calls.map((call, part) => call.id ?? turn.calls[part]?.id ?? ''),
    );
    contents.push(message, {
      role: 'user',
      parts: calls.map((call, index) => ({
        functionResponse: {
          id: call.id,
          name: call.name,
          response: wireResult(results[index]),
        },
      })),
    });
  }
  const value = await postJson(
    fetcher,
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    { 'x-goog-api-key': key },
    {
      systemInstruction: { parts: [{ text: request.system }] },
      contents,
      tools: [
        {
          functionDeclarations: request.definitions.map((definition) => ({
            name: definition.name,
            description: definition.description,
            parametersJsonSchema: definition.parameters,
          })),
        },
      ],
      toolConfig: {
        functionCallingConfig: { mode: request.allowCalls ? 'AUTO' : 'NONE' },
      },
      generationConfig: { maxOutputTokens: request.maxOutputTokens },
    },
    signal,
  );
  const response = checked(geminiEnvelope, value);
  const rawUsage = response.usageMetadata;
  const usage = normalizeUsage({
    inputTokens: rawUsage?.promptTokenCount,
    outputTokens: rawUsage?.candidatesTokenCount,
    totalTokens: rawUsage?.totalTokenCount,
    reasoningTokens: rawUsage?.thoughtsTokenCount,
  });
  if ((usage?.outputTokens ?? 0) > request.maxOutputTokens)
    throw new LlmError('invalid_output');
  const content = response.candidates[0].content;
  const calls = content.parts.flatMap((part, index) => {
    if (!part.functionCall) return [];
    const call = part.functionCall;
    const parameters = call.args ?? {};
    checkBytes(JSON.stringify(parameters), 2048);
    return [
      {
        id: call.id ?? `gemini_${request.exchanges.length}_${index}`,
        name: call.name,
        arguments: parameters,
      },
    ];
  });
  if (!calls.length) {
    const json = content.parts
      .filter((part) => !part.thought)
      .map((part) => part.text ?? '')
      .join('');
    checkBytes(json, 8192);
    return { kind: 'final', json, usage };
  }
  if (calls.length > 5) throw new LlmError('invalid_output');
  checkBytes(JSON.stringify(content), 24576);
  return {
    kind: 'calls',
    turn: { calls, continuation: { ...content, role: 'model' } },
    usage,
  };
}

export async function groqToolRound(
  fetcher: typeof fetch,
  key: string,
  model: string,
  request: ToolRoundRequest,
  signal: AbortSignal,
): Promise<ToolRound> {
  const messages: object[] = [
    { role: 'system', content: request.system },
    { role: 'user', content: request.question },
  ];
  for (const { turn, results } of request.exchanges) {
    const assistant = checked(groqMessage, turn.continuation);
    checkResultOrder(
      results,
      (assistant.tool_calls ?? []).map((call) => call.id),
    );
    messages.push(
      assistant,
      ...results.map((result) => ({
        role: 'tool',
        tool_call_id: result.callId,
        content: JSON.stringify(wireResult(result)),
      })),
    );
  }
  const value = await postJson(
    fetcher,
    'https://api.groq.com/openai/v1/chat/completions',
    { Authorization: `Bearer ${key}` },
    {
      model,
      messages,
      max_completion_tokens: request.maxOutputTokens,
      tools: request.definitions.map((definition) => ({
        type: 'function',
        function: definition,
      })),
      tool_choice: request.allowCalls ? 'auto' : 'none',
      parallel_tool_calls: false,
    },
    signal,
  );
  const response = checked(groqEnvelope, value);
  const rawUsage = response.usage;
  const usage = normalizeUsage({
    inputTokens: rawUsage?.prompt_tokens,
    outputTokens: rawUsage?.completion_tokens,
    totalTokens: rawUsage?.total_tokens,
    reasoningTokens: rawUsage?.completion_tokens_details?.reasoning_tokens,
  });
  if ((usage?.outputTokens ?? 0) > request.maxOutputTokens)
    throw new LlmError('invalid_output');
  const { message, finish_reason: finish } = response.choices[0];
  const calls = message.tool_calls ?? [];
  if (finish === 'stop' && !calls.length && message.content) {
    checkBytes(message.content, 8192);
    return { kind: 'final', json: message.content, usage };
  }
  if (finish !== 'tool_calls' || !calls.length)
    throw new LlmError('invalid_output');
  const normalized = calls.map((call) => {
    checkBytes(call.function.arguments, 2048);
    let parameters: unknown;
    try {
      parameters = JSON.parse(call.function.arguments);
    } catch {
      throw new LlmError('invalid_output');
    }
    return {
      id: call.id,
      name: call.function.name,
      arguments: checked(args, parameters),
    };
  });
  checkBytes(JSON.stringify(message), 24576);
  return {
    kind: 'calls',
    turn: {
      calls: normalized,
      continuation: { ...message, role: 'assistant' },
    },
    usage,
  };
}
