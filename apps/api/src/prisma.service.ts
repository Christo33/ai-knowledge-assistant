import { observed } from './observability/telemetry';
import {
  Injectable,
  OnApplicationShutdown,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

function tracedClient(connectionString: string): PrismaClient {
  return new PrismaClient({
    adapter: new PrismaPg({ connectionString, max: 5 }),
  }).$extends({
    query: {
      $allOperations: ({ args, query }) =>
        observed('postgres', () => query(args)),
    },
  }) as unknown as PrismaClient; // The query-only extension preserves the client and transaction API.
}

@Injectable()
export class PrismaService implements OnApplicationShutdown {
  private client?: ReturnType<typeof tracedClient>;

  get db() {
    if (!this.client) {
      const connectionString = process.env.DATABASE_URL;
      if (!connectionString) {
        throw new ServiceUnavailableException(
          'Collection database is not configured',
        );
      }

      this.client = tracedClient(connectionString);
    }
    return this.client;
  }

  get knowledgeCollection() {
    return this.db.knowledgeCollection;
  }

  async onApplicationShutdown() {
    await this.client?.$disconnect();
  }
}
