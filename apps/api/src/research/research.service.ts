import { Injectable } from '@nestjs/common';
import { setTimeout as wait } from 'node:timers/promises';
import { LlmLimits } from '../llm/llm-limits';
import { SearchError, SearchProviderRegistry } from './search-provider';

@Injectable()
export class ResearchService {
  private readonly limits = new LlmLimits(25);

  constructor(private readonly providers: SearchProviderRegistry) {}

  async search(query: string, parent: AbortSignal) {
    const provider = this.providers.active();
    if (!provider) throw new SearchError('research_unavailable');
    const signal = AbortSignal.any([parent, AbortSignal.timeout(15_000)]);
    return this.limits.withSlot(async () => {
      for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted();
        this.limits.recordAttempt();
        try {
          return await provider.search(query, 5, signal);
        } catch (error) {
          if (signal.aborted) throw new SearchError('tool_timeout');
          if (
            !(error instanceof SearchError) ||
            error.code !== 'research_transient' ||
            attempt ||
            (error.retryAfterMs ?? 0) > 500
          )
            throw error;
          await wait(Math.max(100, error.retryAfterMs ?? 0), undefined, {
            signal,
          });
        }
      }
    });
  }
}
