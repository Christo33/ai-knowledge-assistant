import { invalidate } from '../realtime/events';
import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DocumentJobStatus, Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { lockEmbeddingCollection } from '../embeddings/embedding-sql';
import { PrismaService } from '../prisma.service';
import { MAX_ATTEMPTS } from './ingestion-limits';
import { validateUpload } from './upload-validation';

const metadata = {
  id: true,
  collectionId: true,
  filename: true,
  format: true,
  sizeBytes: true,
  sha256: true,
  createdAt: true,
  job: {
    select: { status: true, attempts: true, updatedAt: true, errorCode: true },
  },
  _count: { select: { chunks: true } },
} satisfies Prisma.DocumentSelect;

@Injectable()
export class DocumentsService {
  constructor(private readonly prisma: PrismaService) {}

  async requireCollection(collectionId: string) {
    const collection = await this.prisma.knowledgeCollection.findUnique({
      where: { id: collectionId },
      select: { id: true },
    });
    if (!collection) throw new NotFoundException('Collection not found');
  }

  async create(collectionId: string, file: Express.Multer.File | undefined) {
    const upload = validateUpload(file);
    await this.requireCollection(collectionId);
    const sha256 = createHash('sha256').update(upload.payload).digest('hex');
    try {
      const document = await this.prisma.db.document.create({
        data: {
          ...upload,
          payload: Uint8Array.from(upload.payload),
          collectionId,
          sha256,
          sizeBytes: upload.payload.length,
          job: { create: {} },
        },
        select: metadata,
      });
      invalidate({
        resource: 'document',
        resourceId: document.id,
        collectionId,
      });
      return document;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        if (error.code === 'P2002')
          throw new ConflictException(
            'Document already exists in this collection',
          );
        if (error.code === 'P2003')
          throw new NotFoundException('Collection not found');
      }
      throw error;
    }
  }

  async list(collectionId: string, limit: number, offset: number) {
    await this.requireCollection(collectionId);
    return this.prisma.db.document.findMany({
      where: { collectionId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: offset,
      take: limit,
      select: metadata,
    });
  }

  async get(collectionId: string, id: string) {
    const document = await this.prisma.db.document.findUnique({
      where: { id, collectionId },
      select: metadata,
    });
    if (!document) throw new NotFoundException('Document not found');
    return document;
  }

  async completedExcerpts(
    collectionId: string,
    id: string,
    from: number,
    limit: number,
  ) {
    const row = await this.prisma.db.document.findFirst({
      where: { id, collectionId, job: { status: 'SUCCEEDED' } },
      select: {
        id: true,
        filename: true,
        format: true,
        chunks: {
          where: { position: { gte: from } },
          orderBy: { position: 'asc' },
          take: limit,
          select: {
            position: true,
            start: true,
            content: true,
            contentHash: true,
          },
        },
      },
    });
    if (!row) throw new NotFoundException('Completed document not found');
    return row;
  }

  async retry(collectionId: string, id: string) {
    const updated = await this.prisma.db.documentProcessingJob.updateMany({
      where: {
        documentId: id,
        document: { collectionId },
        status: 'FAILED',
        attempts: { lt: MAX_ATTEMPTS },
      },
      data: { status: 'QUEUED', errorCode: null, availableAt: new Date() },
    });
    const document = await this.get(collectionId, id);
    if (updated.count === 0)
      throw new ConflictException('Document has no eligible retry');
    invalidate({ resource: 'document', resourceId: id, collectionId });
    return document;
  }

  async delete(collectionId: string, id: string) {
    await this.prisma.db.$transaction(async (tx) => {
      const [job] = await tx.$queryRaw<{ status: DocumentJobStatus }[]>`
        SELECT job.status::text AS status
        FROM document_processing_jobs job JOIN documents doc ON doc.id = job.document_id
        WHERE doc.id = ${id}::uuid AND doc.collection_id = ${collectionId}::uuid
        FOR UPDATE OF job
      `;
      if (!job) throw new NotFoundException('Document not found');
      if (job.status === 'RUNNING')
        throw new ConflictException('Document is processing');
      await lockEmbeddingCollection(tx, collectionId);
      const embedding = await tx.embeddingJob.findFirst({
        where: {
          collectionId,
          documentId: id,
          status: 'RUNNING',
          leaseUntil: { gt: new Date() },
        },
        select: { documentId: true },
      });
      if (embedding)
        throw new ConflictException('Document embedding is processing');
      await tx.document.delete({
        where: { id, collectionId },
        select: { id: true },
      });
    });
    invalidate({ resource: 'document', resourceId: id, collectionId });
    invalidate({
      resource: 'embedding',
      resourceId: collectionId,
      collectionId,
    });
  }
}
