import { Module } from '@nestjs/common';
import { MemoryModule } from '../memory/memory.module';
import { PrismaModule } from '../prisma.module';
import { WorkflowModule } from '../workflows/workflow.module';
import { ApprovalService } from './approval.service';
import { LocalApprovalTransport } from './local-approval.transport';

@Module({
  imports: [PrismaModule, MemoryModule, WorkflowModule],
  providers: [ApprovalService, LocalApprovalTransport],
})
export class ApprovalModule {}
