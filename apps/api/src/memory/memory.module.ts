import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma.module';
import { WorkflowModule } from '../workflows/workflow.module';
import { CheckpointStore } from './checkpoint.store';
import { MemoryController } from './memory.controller';
import { MemoryService } from './memory.service';

@Module({
  imports: [PrismaModule, WorkflowModule],
  exports: [MemoryService, CheckpointStore],
  controllers: [MemoryController],
  providers: [MemoryService, CheckpointStore],
})
export class MemoryModule {}
