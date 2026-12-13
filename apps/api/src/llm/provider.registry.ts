import { GeminiProvider } from './gemini.provider';
import { GroqProvider } from './groq.provider';
import { LlmConfig } from './llm.config';
import { LlmError, LlmProvider, ProviderId } from './llm.types';

export class ProviderRegistry {
  private readonly providers = new Map<ProviderId, LlmProvider>();
  readonly timeoutMs: number;

  constructor(
    config: LlmConfig,
    fetcher: typeof fetch,
    streamFetcher = fetcher,
  ) {
    this.timeoutMs = config.timeoutMs;
    for (const entry of config.providers) {
      const provider =
        entry.id === 'gemini'
          ? new GeminiProvider(entry, fetcher, streamFetcher)
          : new GroqProvider(entry, fetcher, streamFetcher);
      this.providers.set(entry.id, provider);
    }
  }

  get(id: ProviderId): LlmProvider {
    const provider = this.providers.get(id);
    if (!provider) throw new LlmError('disabled');
    return provider;
  }
}
