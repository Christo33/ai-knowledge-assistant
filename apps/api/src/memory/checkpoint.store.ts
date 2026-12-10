import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Pool } from 'pg';

interface CheckpointScope {
  threadId: string;
  reserve: (bytes: number, checkpoint: boolean) => Promise<void>;
}

export const checkpointScope = new AsyncLocalStorage<CheckpointScope>();

class BoundedSaver extends PostgresSaver {
  private async reserve(
    config: { configurable?: Record<string, unknown> },
    value: unknown,
    checkpoint: boolean,
  ) {
    const scope = checkpointScope.getStore();
    if (!scope || config.configurable?.thread_id !== scope.threadId)
      throw new Error('Checkpoint ownership required');
    const bytes = Buffer.byteLength(JSON.stringify(value));
    if (bytes > 128 * 1024) throw new Error('Checkpoint payload limit');
    await scope.reserve(bytes, checkpoint);
  }

  override async put(...args: Parameters<PostgresSaver['put']>) {
    await this.reserve(args[0], [args[1], args[2], args[3]], true);
    return super.put(...args);
  }

  override async putWrites(...args: Parameters<PostgresSaver['putWrites']>) {
    await this.reserve(args[0], args[1], false);
    return super.putWrites(...args);
  }
}

@Injectable()
export class CheckpointStore implements OnApplicationShutdown {
  private readonly pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 2,
    connectionTimeoutMillis: 3000,
    idleTimeoutMillis: 10000,
    statement_timeout: 5000,
  });
  readonly saver = new BoundedSaver(this.pool, undefined, {
    schema: 'workflow_checkpoints',
  });
  private ready?: Promise<void>;

  setup() {
    this.ready ??= this.saver.setup().catch((error: unknown) => {
      this.ready = undefined;
      throw error;
    });
    return this.ready;
  }

  async onApplicationShutdown() {
    await this.saver.end();
  }
}
