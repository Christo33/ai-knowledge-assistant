import { AuthModule } from '../auth/auth.module';
import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma.module';
import { WorkflowModule } from '../workflows/workflow.module';
import { CheckpointStore } from './checkpoint.store';
import { MemoryController } from './memory.controller';
import { MemoryService } from './memory.service';

@Module({
  imports: [PrismaModule, WorkflowModule, AuthModule],
  exports: [MemoryService, CheckpointStore],
  controllers: [MemoryController],
  providers: [MemoryService, CheckpointStore],
})
export class MemoryModule {}
