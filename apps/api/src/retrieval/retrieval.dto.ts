import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsIn,
  IsNumber,
  Max,
  Min,
  ValidateIf,
} from 'class-validator';
import { RETRIEVAL_MODES, RetrievalMode } from './retrieval.types';

export class RetrievalParametersDto {
  @ApiPropertyOptional({ enum: RETRIEVAL_MODES, default: 'vector' })
  @IsIn(RETRIEVAL_MODES)
  mode: RetrievalMode = 'vector';

  @ApiPropertyOptional({
    default: false,
    description: 'Opt in to server-enabled hybrid reranking',
  })
  @ValidateIf((_dto, value) => value !== undefined)
  @IsBoolean()
  rerank?: boolean;

  @ApiPropertyOptional({
    minimum: -1,
    maximum: 1,
    description: 'Optional stricter cosine threshold for vector candidates',
  })
  @ValidateIf((_dto, value) => value !== undefined)
  @IsNumber()
  @Min(-1)
  @Max(1)
  minSimilarity?: number;
}
