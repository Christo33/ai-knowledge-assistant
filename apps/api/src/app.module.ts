import { Module } from '@nestjs/common';
import { CollectionsApiKeyGuard } from './collections/collections-api-key.guard';
import { CollectionsController } from './collections/collections.controller';
import { HealthController } from './health.controller';
import { LlmModule } from './llm/llm.module';
import { PrismaService } from './prisma.service';

@Module({
  imports: [LlmModule],
  controllers: [HealthController, CollectionsController],
  providers: [PrismaService, CollectionsApiKeyGuard],
})
export class AppModule {}
