import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { EmbeddingRegistry } from './embedding-registry';
import {
  appliesTo,
  enqueueMissing,
  lockEmbeddingCollection,
  missingChunks,
} from './embedding-sql';

const ROLLBACK_WINDOW_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class EmbeddingIndexService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: EmbeddingRegistry,
  ) {}

  async register(provider: string, name: string, version: string) {
    const model = this.registry.identity(provider, name, version);
    const registered = await this.prisma.db.embeddingModel.upsert({
      where: { provider_name_version: { provider, name, version } },
      create: model,
      update: {},
    });
    this.registry.adapter(registered);
    return registered;
  }

  private async requireCollection(
    tx: Prisma.TransactionClient,
    collectionId: string,
  ) {
    if (
      !(await tx.knowledgeCollection.findUnique({
        where: { id: collectionId },
        select: { id: true },
      }))
    ) {
      throw new NotFoundException('Collection not found');
    }
  }

  async status(collectionId: string) {
    const db = this.prisma.db;
    await this.requireCollection(db, collectionId);
    const settings = await db.collectionEmbeddingSettings.findUnique({
      where: { collectionId },
    });
    const ids = [
      ...new Set(
        [
          settings?.activeModelId,
          settings?.targetModelId,
          settings?.previousModelId,
        ].filter((id) => id != null),
      ),
    ];
    const models = await Promise.all(
      ids.map(async (modelId) => ({
        modelId,
        missingChunks: await missingChunks(db, collectionId, modelId),
        jobs: await db.embeddingJob.groupBy({
          by: ['status'],
          where: { collectionId, modelId },
          _count: true,
        }),
      })),
    );
    return { settings, models };
  }

  async reindex(collectionId: string, modelId: string) {
    return this.prisma.db.$transaction(async (tx) => {
      await lockEmbeddingCollection(tx, collectionId);
      await this.requireCollection(tx, collectionId);
      const model = await tx.embeddingModel.findUnique({
        where: { id: modelId },
      });
      if (!model) throw new NotFoundException('Model not found');
      this.registry.adapter(model);
      const settings = await tx.collectionEmbeddingSettings.findUnique({
        where: { collectionId },
      });
      const previous =
        settings?.rollbackUntil && settings.rollbackUntil > new Date()
          ? settings.previousModelId
          : null;
      if (modelId !== settings?.activeModelId && modelId !== previous) {
        if (settings?.targetModelId && settings.targetModelId !== modelId) {
          throw new ConflictException(
            'A different replacement model is already indexing',
          );
        }
        await tx.collectionEmbeddingSettings.upsert({
          where: { collectionId },
          create: { collectionId, targetModelId: modelId },
          update: { targetModelId: modelId },
        });
      }
      await enqueueMissing(tx, collectionId, { modelId });
      return {
        modelId,
        missingChunks: await missingChunks(tx, collectionId, modelId),
      };
    });
  }

  switchModel(collectionId: string, action: 'activate' | 'rollback') {
    return this.prisma.db.$transaction(async (tx) => {
      await lockEmbeddingCollection(tx, collectionId);
      await this.requireCollection(tx, collectionId);
      const settings = await tx.collectionEmbeddingSettings.findUnique({
        where: { collectionId },
        include: { targetModel: true, previousModel: true },
      });
      if (
        action === 'rollback' &&
        (!settings?.rollbackUntil ||
          settings.rollbackUntil <= new Date() ||
          settings.targetModelId)
      ) {
        throw new ConflictException('Rollback is unavailable');
      }
      const next =
        action === 'activate' ? settings?.targetModel : settings?.previousModel;
      if (!settings || !next)
        throw new ConflictException('No eligible model to switch to');
      this.registry.adapter(next);
      if (await missingChunks(tx, collectionId, next.id))
        throw new ConflictException('Model indexing is incomplete');
      const switched = await tx.collectionEmbeddingSettings.update({
        where: { collectionId },
        data: {
          activeModelId: next.id,
          targetModelId: null,
          previousModelId:
            action === 'activate' ? settings.activeModelId : null,
          rollbackUntil:
            action === 'activate' && settings.activeModelId
              ? new Date(Date.now() + ROLLBACK_WINDOW_MS)
              : null,
        },
      });
      await this.prune(tx, collectionId);
      return switched;
    });
  }

  async threshold(collectionId: string, similarityThreshold: number) {
    return this.prisma.db.$transaction(async (tx) => {
      await lockEmbeddingCollection(tx, collectionId);
      await this.requireCollection(tx, collectionId);
      return tx.collectionEmbeddingSettings.upsert({
        where: { collectionId },
        create: { collectionId, similarityThreshold },
        update: { similarityThreshold },
      });
    });
  }

  cleanup(collectionId: string) {
    return this.prisma.db.$transaction(async (tx) => {
      await lockEmbeddingCollection(tx, collectionId);
      await this.requireCollection(tx, collectionId);
      await tx.collectionEmbeddingSettings.updateMany({
        where: { collectionId, rollbackUntil: { lte: new Date() } },
        data: { rollbackUntil: null, previousModelId: null },
      });
      return this.prune(tx, collectionId);
    });
  }

  cancelReplacement(collectionId: string) {
    return this.prisma.db.$transaction(async (tx) => {
      await lockEmbeddingCollection(tx, collectionId);
      await this.requireCollection(tx, collectionId);
      await tx.collectionEmbeddingSettings.updateMany({
        where: { collectionId },
        data: { targetModelId: null },
      });
      return this.prune(tx, collectionId);
    });
  }

  private async prune(tx: Prisma.TransactionClient, collectionId: string) {
    const removedJobs = await tx.$executeRaw`
      DELETE FROM embedding_jobs j
      WHERE j.collection_id = ${collectionId}::uuid
        AND (j.status <> 'RUNNING' OR j.lease_until <= timezone('UTC', now()))
        AND NOT EXISTS (SELECT 1 FROM collection_embedding_settings s WHERE s.collection_id = j.collection_id
            AND ${appliesTo(Prisma.sql`j.model_id`)})
    `;
    const removedVectors = await tx.$executeRaw`
      DELETE FROM document_chunk_embeddings e
      WHERE e.collection_id = ${collectionId}::uuid
        AND NOT EXISTS (SELECT 1 FROM collection_embedding_settings s WHERE s.collection_id = e.collection_id
            AND ${appliesTo(Prisma.sql`e.model_id`)})
    `;
    return { removedJobs, removedVectors };
  }
}
