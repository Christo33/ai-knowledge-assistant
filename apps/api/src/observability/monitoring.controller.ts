import { Prisma } from '@prisma/client';
import { utcWindow } from './finance';
import {
  BadRequestException,
  Controller,
  Get,
  Param,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import {
  actorOf,
  CollectionAccess,
  PlatformAccess,
  UserAccess,
} from '../auth/access.service';
import { CollectionsApiKeyGuard } from '../collections/collections-api-key.guard';
import { PrismaService } from '../prisma.service';
import { snapshot } from './telemetry';

const page = z.object({
  days: z.coerce.number().int().min(1).max(31).default(7),
  offset: z.coerce.number().int().min(0).max(1000).default(0),
});
const usageFields = {
  id: true,
  requestId: true,
  provider: true,
  model: true,
  status: true,
  createdAt: true,
  inputTokens: true,
  outputTokens: true,
  totalTokens: true,
  cachedTokens: true,
  reasoningTokens: true,
  usageSource: true,
  priceId: true,
  reservedCost: true,
  estimatedCost: true,
} as const;

@ApiTags('monitoring')
@ApiBearerAuth('authenticated-user')
@Controller('monitoring')
@UseGuards(CollectionsApiKeyGuard)
export class MonitoringController {
  constructor(private readonly prisma: PrismaService) {}

  @Get('operations')
  @PlatformAccess()
  @ApiOperation({ summary: 'Read bounded process and operation metrics' })
  operations(@Req() request: object) {
    actorOf(request);
    return snapshot();
  }

  @Get('usage')
  @UserAccess()
  @ApiOperation({
    summary: 'Read only the signed-in user’s usage and cost estimates',
  })
  own(@Req() request: object, @Query() query: unknown) {
    return this.usage({ userId: actorOf(request).id }, query);
  }

  @Get('collections/:collectionId/usage')
  @CollectionAccess('manage')
  @ApiOperation({
    summary: 'Read usage and cost estimates for a managed collection',
  })
  collection(
    @Req() request: object,
    @Param('collectionId') collectionId: string,
    @Query() query: unknown,
  ) {
    actorOf(request);
    return this.usage({ collectionId }, query);
  }

  @Get('collections/:collectionId/budgets')
  @CollectionAccess('manage')
  @ApiOperation({
    summary: 'Read collection budget policies and recent warnings',
  })
  budgets(@Req() request: object, @Param('collectionId') scope: string) {
    actorOf(request);
    return this.readBudgets(scope);
  }

  @Get('budgets')
  @PlatformAccess()
  @ApiOperation({ summary: 'Read global budget policies and recent warnings' })
  globalBudgets(@Req() request: object) {
    actorOf(request);
    return this.readBudgets('global');
  }

  private async readBudgets(scope: string) {
    const db = this.prisma.db;
    const [policies, warnings, [clock]] = await Promise.all([
      db.monetaryPolicy.findMany({
        where: { scope },
        orderBy: { period: 'asc' },
        take: 2,
      }),
      db.monetaryWarning.findMany({
        where: { scope },
        orderBy: [{ startsAt: 'desc' }, { threshold: 'desc' }],
        take: 30,
        select: {
          period: true,
          startsAt: true,
          threshold: true,
          createdAt: true,
        },
      }),
      db.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`,
    ]);
    const location =
      scope === 'global'
        ? Prisma.empty
        : Prisma.sql`AND "collectionId"=${scope}::uuid`;
    const windows = await Promise.all(
      policies.map(async ({ period, limit }) => {
        const startsAt = utcWindow(clock.now, period);
        const [totals] = await db.$queryRaw<
          {
            reserved: Prisma.Decimal | null;
            estimatedConsumed: Prisma.Decimal | null;
            uncertain: Prisma.Decimal | null;
            unknownCount: number;
          }[]
        >`
        SELECT sum("reservedCost") FILTER (WHERE status IN ('reserved','attempted')) AS reserved,
          sum("estimatedCost") FILTER (WHERE status='completed') AS "estimatedConsumed",
          sum("reservedCost") FILTER (WHERE status='uncertain' OR status='completed' AND "estimatedCost" IS NULL) AS uncertain,
          count(*) FILTER (WHERE "reservedCost" IS NULL)::int AS "unknownCount"
        FROM security_reservations WHERE "createdAt">=${startsAt} AND status<>'released' ${location}`;
        return { period, limit, startsAt, ...totals };
      }),
    );
    return {
      currency: 'USD',
      timezone: 'UTC',
      policies: windows,
      warnings,
      verifiedBilled: null,
    };
  }

  private async usage(
    scope: { userId: string } | { collectionId: string },
    query: unknown,
  ) {
    const parsed = page.safeParse(query);
    if (!parsed.success)
      throw new BadRequestException('Invalid monitoring range');
    const { days, offset } = parsed.data;
    const from = new Date(Date.now() - days * 86_400_000);
    const rows = await this.prisma.db.securityReservation.findMany({
      where: { ...scope, createdAt: { gte: from } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: usageFields,
      skip: offset,
      take: 51,
    });
    return {
      from,
      currency: 'USD',
      verifiedBilled: null,
      nextOffset:
        rows.length > 50 && offset < 1000 ? Math.min(offset + 50, 1000) : null,
      rows: rows
        .slice(0, 50)
        .map(({ reservedCost, estimatedCost, ...row }) => ({
          ...row,
          estimatedCost,
          reservedCost:
            row.status === 'reserved' || row.status === 'attempted'
              ? reservedCost
              : null,
          uncertainCost:
            row.status === 'uncertain' ||
            (row.status === 'completed' && !estimatedCost)
              ? reservedCost
              : null,
        })),
    };
  }
}
