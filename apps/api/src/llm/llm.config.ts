import { MAX_OUTPUT_TOKENS, ProviderId } from './llm.types';

interface ModelConfig {
  apiKey: string;
  model: string;
  contextTokens: number;
  toolsEnabled: boolean;
}

export type ProviderConfig =
  | (ModelConfig & { id: 'gemini' })
  | (ModelConfig & { id: 'groq'; outputMode: 'json_schema' | 'json_object' });

export interface LlmConfig {
  providers: ProviderConfig[];
  timeoutMs: number;
}

function positiveInteger(value: string | undefined): number | undefined {
  if (!value || !/^[1-9][0-9]*$/.test(value)) return;
  const number = Number(value);
  if (Number.isSafeInteger(number)) return number;
}

function modelConfig(
  env: NodeJS.ProcessEnv,
  id: ProviderId,
): ModelConfig | undefined {
  const prefix = id.toUpperCase();
  const apiKey = env[prefix + '_API_KEY'];
  const model = env[prefix + '_MODEL'];
  const contextTokens = positiveInteger(env[prefix + '_CONTEXT_TOKENS']);
  const modelPattern =
    id === 'gemini' ? /^[\w.-]{1,128}$/ : /^[\w.-]+(?:\/[\w.-]+)*$/;
  if (
    !apiKey ||
    !/^[!-~]+$/.test(apiKey) ||
    !model ||
    model.length > 128 ||
    !modelPattern.test(model) ||
    !contextTokens ||
    contextTokens <= MAX_OUTPUT_TOKENS + 256
  )
    return;
  return {
    apiKey,
    model,
    contextTokens,
    toolsEnabled: env[prefix + '_TOOL_CALLING_ENABLED'] === 'true',
  };
}

export function readLlmConfig(env: NodeJS.ProcessEnv): LlmConfig {
  const providers: ProviderConfig[] = [];
  const gemini = modelConfig(env, 'gemini');
  const groq = modelConfig(env, 'groq');
  const outputMode = env.GROQ_OUTPUT_MODE || 'json_object';
  if (gemini) providers.push({ id: 'gemini', ...gemini });
  if (groq && (outputMode === 'json_object' || outputMode === 'json_schema')) {
    providers.push({ id: 'groq', ...groq, outputMode });
  }
  const timeout = positiveInteger(env.LLM_TIMEOUT_MS);
  return {
    providers,
    timeoutMs: timeout && timeout <= 120_000 ? timeout : 30_000,
  };
}
