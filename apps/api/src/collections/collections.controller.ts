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
@ApiUnauthorizedResponse({ description: 'Missing or invalid API key' })
@ApiBadRequestResponse({ description: 'Invalid input' })
@UseGuards(CollectionsApiKeyGuard)
@Controller('collections')
export class CollectionsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  @ApiOkResponse({ type: [CollectionResponse] })
  list(@Query() { limit, offset }: ListCollectionsDto) {
    return this.prisma.knowledgeCollection.findMany({
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
      skip: offset,
    });
  }

  @Get(':id')
  @ApiParam({ name: 'id', schema: { type: 'string', format: 'uuid' } })
  @ApiOkResponse({ type: CollectionResponse })
  @ApiNotFoundResponse({ description: 'Collection not found' })
  async get(@Param('id', ParseUUIDPipe) id: string) {
    const collection = await this.prisma.knowledgeCollection.findUnique({
      where: { id },
    });
    if (!collection) throw new NotFoundException('Collection not found');
    return collection;
  }

  @Post()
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
