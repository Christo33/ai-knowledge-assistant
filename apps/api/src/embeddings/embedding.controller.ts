import { GovernedAI } from '../security/security.interceptor';
import { CollectionAccess, PlatformAccess } from '../auth/access.service';
import {
  ArgumentsHost,
  Body,
  Catch,
  Controller,
  ExceptionFilter,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import {
  ApiProperty,
  ApiPropertyOptional,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';
import {
  IsIn,
  IsInt,
  IsNumber,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import type { Response } from 'express';
import {
  COLLECTIONS_AUTH_SCHEME,
  CollectionsApiKeyGuard,
} from '../collections/collections-api-key.guard';
import { EmbeddingIndexService } from './embedding-index.service';
import { EmbeddingError, MAX_QUERY_CHARACTERS } from './embedding-types';
import { SemanticSearchService } from './semantic-search.service';

class RegisterModelDto {
  @ApiProperty({ enum: ['gemini'] })
  @IsIn(['gemini'])
  provider!: string;

  @ApiProperty()
  @Matches(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)
  name!: string;

  @ApiProperty()
  @Matches(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)
  version!: string;
}

class ReindexDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  modelId!: string;
}

class ThresholdDto {
  @ApiProperty({ minimum: -1, maximum: 1 })
  @IsNumber()
  @Min(-1)
  @Max(1)
  threshold!: number;
}

class SearchDto {
  @ApiProperty({ maxLength: MAX_QUERY_CHARACTERS })
  @IsString()
  @Matches(/\S/u)
  @MaxLength(MAX_QUERY_CHARACTERS)
  query!: string;

  @ApiPropertyOptional({ default: 5, minimum: 1, maximum: 20 })
  @IsInt()
  @Min(1)
  @Max(20)
  topK = 5;
}

@Catch(EmbeddingError)
class EmbeddingFilter implements ExceptionFilter {
  catch(error: EmbeddingError, host: ArgumentsHost) {
    const unavailable = [
      'disabled',
      'upstream_auth',
      'upstream_transient',
    ].includes(error.code);
    const statusCode = unavailable ? 503 : error.code === 'timeout' ? 504 : 502;
    const message = unavailable
      ? 'Embedding provider is unavailable'
      : error.code === 'timeout'
        ? 'Embedding request timed out'
        : 'Embedding provider returned unusable output';
    host
      .switchToHttp()
      .getResponse<Response>()
      .status(statusCode)
      .json({ statusCode, message, code: error.code });
  }
}

@ApiTags('embeddings')
@ApiSecurity(COLLECTIONS_AUTH_SCHEME)
@UseGuards(CollectionsApiKeyGuard)
@UseFilters(EmbeddingFilter)
@Controller('embedding-models')
export class EmbeddingModelsController {
  constructor(private readonly index: EmbeddingIndexService) {}

  @Post()
  @PlatformAccess()
  @HttpCode(200)
  register(@Body() dto: RegisterModelDto) {
    return this.index.register(dto.provider, dto.name, dto.version);
  }
}

@ApiTags('embeddings')
@ApiSecurity(COLLECTIONS_AUTH_SCHEME)
@UseGuards(CollectionsApiKeyGuard)
@UseFilters(EmbeddingFilter)
@Controller('collections/:collectionId')
export class CollectionEmbeddingsController {
  constructor(
    private readonly index: EmbeddingIndexService,
    private readonly semantic: SemanticSearchService,
  ) {}

  @Get('embedding-index')
  @CollectionAccess()
  status(@Param('collectionId', ParseUUIDPipe) collectionId: string) {
    return this.index.status(collectionId);
  }

  @Post('embedding-index/reindex')
  @GovernedAI('params')
  @CollectionAccess('documents')
  @HttpCode(202)
  reindex(
    @Param('collectionId', ParseUUIDPipe) collectionId: string,
    @Body() dto: ReindexDto,
  ) {
    return this.index.reindex(collectionId, dto.modelId);
  }

  @Post('embedding-index/activate')
  @CollectionAccess('manage')
  @HttpCode(200)
  activate(@Param('collectionId', ParseUUIDPipe) collectionId: string) {
    return this.index.switchModel(collectionId, 'activate');
  }

  @Post('embedding-index/rollback')
  @CollectionAccess('manage')
  @HttpCode(200)
  rollback(@Param('collectionId', ParseUUIDPipe) collectionId: string) {
    return this.index.switchModel(collectionId, 'rollback');
  }

  @Post('embedding-index/cancel')
  @CollectionAccess('documents')
  @HttpCode(200)
  cancel(@Param('collectionId', ParseUUIDPipe) collectionId: string) {
    return this.index.cancelReplacement(collectionId);
  }

  @Post('embedding-index/cleanup')
  @CollectionAccess('manage')
  @HttpCode(200)
  cleanup(@Param('collectionId', ParseUUIDPipe) collectionId: string) {
    return this.index.cleanup(collectionId);
  }

  @Patch('embedding-index')
  @CollectionAccess('manage')
  configure(
    @Param('collectionId', ParseUUIDPipe) collectionId: string,
    @Body() dto: ThresholdDto,
  ) {
    return this.index.threshold(collectionId, dto.threshold);
  }

  @Post('semantic-search')
  @GovernedAI('params')
  @CollectionAccess()
  @HttpCode(200)
  search(
    @Param('collectionId', ParseUUIDPipe) collectionId: string,
    @Body() dto: SearchDto,
  ) {
    return this.semantic.search(collectionId, dto.query.trim(), dto.topK);
  }
}
