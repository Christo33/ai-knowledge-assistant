import { Module } from '@nestjs/common';
import { CollectionsApiKeyGuard } from '../collections/collections-api-key.guard';
import { LlmModule } from '../llm/llm.module';
import { PrismaModule } from '../prisma.module';
import { RetrievalModule } from '../retrieval/retrieval.module';
import { SecurityModule } from '../security/security.module';
import { StreamController } from './stream.controller';
import { StreamService } from './stream.service';

@Module({
  imports: [PrismaModule, RetrievalModule, LlmModule, SecurityModule],
  controllers: [StreamController],
  providers: [StreamService, CollectionsApiKeyGuard],
})
export class StreamModule {}
