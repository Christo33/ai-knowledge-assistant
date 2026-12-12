import {
  CollectionAccess,
  evaluationProfile,
  PlatformAccess,
  UserAccess,
} from '../auth/access.service';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiParam,
  ApiSecurity,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { identities } from '../auth/auth.service';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import {
  CollectionResponse,
  CreateCollectionDto,
  ListCollectionsDto,
  UpdateCollectionDto,
} from './collection.dto';
import {
  COLLECTIONS_AUTH_SCHEME,
  CollectionsApiKeyGuard,
} from './collections-api-key.guard';

@ApiTags('collections')
@ApiSecurity(COLLECTIONS_AUTH_SCHEME)
@ApiUnauthorizedResponse({ description: 'Missing or invalid authentication' })
@ApiBadRequestResponse({ description: 'Invalid input' })
@UseGuards(CollectionsApiKeyGuard)
@Controller('collections')
export class CollectionsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  @UserAccess()
  @ApiOkResponse({ type: [CollectionResponse] })
  list(@Query() { limit, offset }: ListCollectionsDto, @Req() request: object) {
    const actor = identities.get(request);
    return this.prisma.knowledgeCollection.findMany({
      where: {
        evaluationOnly: evaluationProfile() ? undefined : false,
        memberships: actor ? { some: { userId: actor.id } } : undefined,
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
      skip: offset,
    });
  }

  @Get(':id')
  @CollectionAccess('read', 'params', 'id')
  @ApiParam({ name: 'id', schema: { type: 'string', format: 'uuid' } })
  @ApiOkResponse({ type: CollectionResponse })
  @ApiNotFoundResponse({ description: 'Collection not found' })
  async get(@Param('id', ParseUUIDPipe) id: string) {
    const collection = await this.prisma.knowledgeCollection.findFirst({
      where: { id, evaluationOnly: evaluationProfile() ? undefined : false },
    });
    if (!collection) throw new NotFoundException('Collection not found');
    return collection;
  }

  @Post()
  @PlatformAccess()
  @ApiCreatedResponse({ type: CollectionResponse })
  @ApiConflictResponse({ description: 'Collection name already exists' })
  async create(@Body() dto: CreateCollectionDto) {
    try {
      return await this.prisma.knowledgeCollection.create({ data: dto });
    } catch (error) {
      rethrowWriteError(error);
    }
  }

  @Patch(':id')
  @CollectionAccess('manage', 'params', 'id')
  @ApiParam({ name: 'id', schema: { type: 'string', format: 'uuid' } })
  @ApiOkResponse({ type: CollectionResponse })
  @ApiNotFoundResponse({ description: 'Collection not found' })
  @ApiConflictResponse({ description: 'Collection name already exists' })
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCollectionDto,
  ) {
    if (dto.name === undefined && dto.description === undefined) {
      throw new BadRequestException('Provide at least one field to update');
    }
    try {
      return await this.prisma.knowledgeCollection.update({
        where: { id },
        data: dto,
      });
    } catch (error) {
      rethrowWriteError(error);
    }
  }
}

function rethrowWriteError(error: unknown): never {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2002')
      throw new ConflictException('Collection name already exists');
    if (error.code === 'P2025')
      throw new NotFoundException('Collection not found');
  }
  throw error;
}
