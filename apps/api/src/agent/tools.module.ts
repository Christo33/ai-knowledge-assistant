import { Module } from '@nestjs/common';
import { DocumentsModule } from '../documents/documents.module';
import { PrismaModule } from '../prisma.module';
import { RetrievalModule } from '../retrieval/retrieval.module';
import { TicketsService } from '../tickets/tickets.service';
import { ToolDispatcher } from './tool-dispatcher';
import { ToolPermissions } from './tool-permissions';
import { ToolRegistry } from './tool-registry';

@Module({
  imports: [DocumentsModule, RetrievalModule, PrismaModule],
  providers: [ToolRegistry, ToolDispatcher, ToolPermissions, TicketsService],
  exports: [ToolRegistry, ToolDispatcher, ToolPermissions],
})
export class ToolsModule {}
