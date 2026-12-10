import {
  Injectable,
  OnModuleDestroy,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

@Injectable()
export class PrismaService implements OnModuleDestroy {
  private client?: PrismaClient;

  get knowledgeCollection() {
    if (!this.client) {
      const connectionString = process.env.DATABASE_URL;
      if (!connectionString) {
        throw new ServiceUnavailableException(
          'Collection database is not configured',
        );
      }

      this.client = new PrismaClient({
        adapter: new PrismaPg({ connectionString, max: 5 }),
      });
    }
    return this.client.knowledgeCollection;
  }

  async onModuleDestroy() {
    await this.client?.$disconnect();
  }
}
