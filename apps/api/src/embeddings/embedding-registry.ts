import { EmbeddingConfig } from './embedding-config';
import {
  EmbeddingError,
  EmbeddingIdentity,
  EmbeddingProvider,
} from './embedding-types';
import { GeminiEmbeddingProvider } from './gemini-embedding.provider';

export class EmbeddingRegistry {
  private readonly adapters = new Map<string, EmbeddingProvider>();

  constructor(
    readonly config: EmbeddingConfig,
    fetcher: typeof fetch,
  ) {
    if (config.apiKey)
      this.adapters.set(
        'gemini',
        new GeminiEmbeddingProvider(config.apiKey, fetcher),
      );
  }

  identity(provider: string, name: string, version: string) {
    const model = this.config.models.find(
      (entry) =>
        entry.provider === provider &&
        entry.name === name &&
        entry.version === version,
    );
    if (!model) throw new EmbeddingError('disabled');
    return model;
  }

  adapter(model: EmbeddingIdentity): EmbeddingProvider {
    const configured = this.identity(model.provider, model.name, model.version);
    const adapter = this.adapters.get(model.provider);
    if (
      !adapter ||
      configured.dimensions !== model.dimensions ||
      configured.taskMode !== model.taskMode
    ) {
      throw new EmbeddingError('disabled');
    }
    return adapter;
  }
}
