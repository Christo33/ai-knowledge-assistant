import {
  Body,
  Controller,
  HttpCode,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiOperation,
  ApiProperty,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';
import { IsIn, IsString, IsUUID, Matches, MaxLength } from 'class-validator';
import type { Request, Response } from 'express';
import {
  COLLECTIONS_AUTH_SCHEME,
  CollectionsApiKeyGuard,
} from '../collections/collections-api-key.guard';
import { PROVIDERS, ProviderId } from '../llm/llm.types';
import { AgentService } from './agent.service';

class AgentRunDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  collectionId!: string;

  @ApiProperty({ enum: PROVIDERS })
  @IsIn(PROVIDERS)
  provider!: ProviderId;

  @ApiProperty({ minLength: 1, maxLength: 2000 })
  @IsString()
  @Matches(/\S/u)
  @MaxLength(2000)
  question!: string;
}

@ApiTags('agent')
@ApiSecurity(COLLECTIONS_AUTH_SCHEME)
@UseGuards(CollectionsApiKeyGuard)
@Controller('agent')
export class AgentController {
  constructor(private readonly agent: AgentService) {}

  @Post('run')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Answer with bounded, collection-scoped read-only tools',
  })
  async run(
    @Body() dto: AgentRunDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const disconnect = new AbortController();
    const close = () => {
      if (!response.writableEnded) disconnect.abort();
    };
    response.once('close', close);
    if (response.destroyed) disconnect.abort();
    try {
      return await this.agent.run(
        request,
        { ...dto, question: dto.question.trim() },
        disconnect.signal,
      );
    } finally {
      response.off('close', close);
    }
  }
}
