import { SecurityModule } from '../security/security.module';
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { PrismaModule } from '../prisma.module';
import { CollectionsApiKeyGuard } from '../collections/collections-api-key.guard';
import { EvaluationController } from './evaluation.controller';
import { EvaluationService } from './evaluation.service';

@Module({
  imports: [AuthModule, PrismaModule, SecurityModule],
  controllers: [EvaluationController],
  providers: [EvaluationService, CollectionsApiKeyGuard],
})
export class EvaluationModule {}
