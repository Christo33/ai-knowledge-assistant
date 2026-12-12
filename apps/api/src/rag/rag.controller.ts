import { GovernedAI } from '../security/security.interceptor';
import { CollectionAccess } from '../auth/access.service';
import {
  Body,
  Controller,
  HttpCode,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiOperation,
  ApiProperty,
  ApiPropertyOptional,
  ApiResponse,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';
import {
  IsIn,
  IsInt,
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
import { MAX_QUERY_CHARACTERS } from '../embeddings/embedding-types';
import { PROVIDERS, ProviderId } from '../llm/llm.types';
import { RetrievalParametersDto } from '../retrieval/retrieval.dto';
import { RagQuestion, RagService } from './rag.service';

class AskRagDto extends RetrievalParametersDto implements RagQuestion {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  collectionId!: string;

  @ApiProperty({ enum: PROVIDERS })
  @IsIn(PROVIDERS)
  provider!: ProviderId;

  @ApiProperty({ minLength: 1, maxLength: MAX_QUERY_CHARACTERS })
  @IsString()
  @Matches(/\S/u)
  @MaxLength(MAX_QUERY_CHARACTERS)
  question!: string;

  @ApiPropertyOptional({ default: 8, minimum: 1, maximum: 20 })
  @IsInt()
  @Min(1)
  @Max(20)
  topK = 8;
}

@ApiTags('rag')
@ApiSecurity(COLLECTIONS_AUTH_SCHEME)
@UseGuards(CollectionsApiKeyGuard)
@Controller('rag')
export class RagController {
  constructor(private readonly rag: RagService) {}

  @Post('ask')
  @GovernedAI('body')
  @CollectionAccess('read', 'body')
  @HttpCode(200)
  @ApiOperation({ summary: 'Answer from current, collection-scoped evidence' })
  @ApiResponse({
    status: 200,
    description: 'Validated cited answer or insufficient-evidence response',
  })
  @ApiResponse({
    status: 409,
    description: 'No active embedding model or evidence changed',
  })
  @ApiResponse({
    status: 429,
    description: 'Request or provider attempt limit reached',
  })
  @ApiResponse({
    status: 502,
    description: 'Provider failure, malformed output or unsupported citations',
  })
  @ApiResponse({ status: 503, description: 'Provider unavailable' })
  @ApiResponse({ status: 504, description: 'Deadline exceeded' })
  async ask(
    @Body() dto: AskRagDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    const disconnect = new AbortController();
    const close = () => {
      if (!response.writableEnded) disconnect.abort();
    };
    response.once('close', close);
    if (response.destroyed) disconnect.abort();
    try {
      return await this.rag.ask(
        { ...dto, question: dto.question.trim() },
        disconnect.signal,
      );
    } finally {
      response.off('close', close);
    }
  }
}
