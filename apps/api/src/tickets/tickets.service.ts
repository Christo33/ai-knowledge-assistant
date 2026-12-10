import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';

const metadata = {
  id: true,
  collectionId: true,
  number: true,
  title: true,
  status: true,
  priority: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.SupportTicketSelect;

@Injectable()
export class TicketsService {
  constructor(private readonly prisma: PrismaService) {}

  list(collectionId: string, limit: number, offset: number) {
    return this.prisma.db.supportTicket.findMany({
      where: { collectionId },
      skip: offset,
      take: limit,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: metadata,
    });
  }

  async get(collectionId: string, number: string) {
    const row = await this.prisma.db.supportTicket.findUnique({
      where: { collectionId_number: { collectionId, number } },
      select: { ...metadata, description: true },
    });
    if (!row) throw new NotFoundException('Ticket not found');
    return row;
  }
}
