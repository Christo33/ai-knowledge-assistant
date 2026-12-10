import { LlmError } from './llm.types';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

export class LlmLimits {
  private active = 0;
  private attempts: number[] = [];

  constructor(private readonly dailyLimit = 50) {}

  async withSlot<T>(run: () => Promise<T>): Promise<T> {
    if (this.active >= 2) throw new LlmError('concurrency_limit');
    this.active++;
    try {
      return await run();
    } finally {
      this.active--;
    }
  }

  recordAttempt(now = performance.now()): void {
    this.attempts = this.attempts.filter((at) => now - at < DAY_MS);
    if (
      this.attempts.length >= this.dailyLimit ||
      this.attempts.filter((at) => now - at < MINUTE_MS).length >= 5
    ) {
      throw new LlmError('rate_limit');
    }
    this.attempts.push(now);
  }
}
