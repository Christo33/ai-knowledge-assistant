import {
  Body,
  Controller,
  HttpCode,
  HttpException,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiOperation,
  ApiProperty,
  ApiPropertyOptional,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';
import {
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
import {
  EmbeddingError,
  MAX_QUERY_CHARACTERS,
} from '../embeddings/embedding-types';
import { llmErrors } from '../llm/llm-http';
import { LlmLimits } from '../llm/llm-limits';
import { LlmError } from '../llm/llm.types';
import { RetrievalParametersDto } from './retrieval.dto';
import { RetrievalService } from './retrieval.service';
import { MAX_MERGED_CANDIDATES } from './retrieval.types';

class RetrievalSearchDto extends RetrievalParametersDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  collectionId!: string;

  @ApiProperty({ minLength: 1, maxLength: MAX_QUERY_CHARACTERS })
  @IsString()
  @Matches(/\S/u)
  @MaxLength(MAX_QUERY_CHARACTERS)
  query!: string;

  @ApiPropertyOptional({
    default: 20,
    minimum: 1,
    maximum: MAX_MERGED_CANDIDATES,
  })
  @IsInt()
  @Min(1)
  @Max(MAX_MERGED_CANDIDATES)
  topK = 20;
}

@ApiTags('retrieval')
@ApiSecurity(COLLECTIONS_AUTH_SCHEME)
@UseGuards(CollectionsApiKeyGuard)
@Controller('retrieval')
export class RetrievalController {
  private readonly requests = new LlmLimits();

  constructor(private readonly retrieval: RetrievalService) {}

  @Post('search')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Find ranked collection chunks by vector, keyword, or hybrid retrieval',
  })
  async search(
    @Body() dto: RetrievalSearchDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    const disconnect = new AbortController();
    const close = () => {
      if (!response.writableEnded) disconnect.abort();
    };
    response.once('close', close);
    if (response.destroyed) disconnect.abort();
    const signal = AbortSignal.any([
      AbortSignal.timeout(60_000),
      disconnect.signal,
    ]);
    try {
      return await this.requests.withSlot(async () => {
        this.requests.recordAttempt();
        const result = await this.retrieval.retrieve(
          dto.collectionId,
          dto.query.trim(),
          {
            ...dto,
            minimum: () => dto.minSimilarity ?? -1,
            signal,
          },
        );
        return {
          ...result,
          hits: result.hits.map((hit) => ({
            documentId: hit.documentId,
            collectionId: hit.collectionId,
            chunkIndex: hit.chunkIndex,
            filename: /[\p{Cc}\p{Cf}/\\]/u.test(hit.filename)
              ? 'document'
              : hit.filename,
            format: hit.format,
            start: hit.start,
            page: hit.page,
            content: hit.content,
            methods: hit.methods,
            rrfScore: hit.rrfScore,
            rerankBoost: hit.rerankBoost,
          })),
        };
      });
    } catch (error) {
      if (signal.aborted)
        throw new HttpException(
          { message: 'Retrieval deadline exceeded', code: 'timeout' },
          504,
        );
      if (error instanceof EmbeddingError) {
        const status =
          error.code === 'timeout'
            ? 504
            : ['disabled', 'upstream_auth', 'upstream_transient'].includes(
                  error.code,
                )
              ? 503
              : 502;
        throw new HttpException(
          {
            message: 'Embedding provider could not complete retrieval',
            code: error.code,
          },
          status,
        );
      }
      if (error instanceof LlmError) {
        const [status, message] = llmErrors[error.code];
        throw new HttpException({ message, code: error.code }, status);
      }
      throw error;
    } finally {
      response.off('close', close);
    }
  }
}
