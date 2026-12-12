import { GovernedAI } from '../security/security.interceptor';
import { UserAccess } from '../auth/access.service';
import {
  Body,
  Controller,
  HttpCode,
  HttpException,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiResponse,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';
import { IsIn, IsString, Matches, MaxLength } from 'class-validator';
import {
  COLLECTIONS_AUTH_SCHEME,
  CollectionsApiKeyGuard,
} from '../collections/collections-api-key.guard';
import { llmErrors } from './llm-http';
import { LlmService } from './llm.service';
import {
  LlmError,
  MAX_INPUT_CHARACTERS,
  PROVIDERS,
  ProviderId,
} from './llm.types';

class GenerateDto {
  @ApiProperty({ enum: PROVIDERS })
  @IsIn(PROVIDERS)
  provider!: ProviderId;

  @ApiProperty({ minLength: 1, maxLength: MAX_INPUT_CHARACTERS })
  @IsString()
  @Matches(/\S/u)
  @MaxLength(MAX_INPUT_CHARACTERS)
  prompt!: string;
}

@ApiTags('ai')
@ApiSecurity(COLLECTIONS_AUTH_SCHEME)
@UseGuards(CollectionsApiKeyGuard)
@Controller('ai')
export class LlmController {
  constructor(private readonly llm: LlmService) {}

  @Post('generate')
  @GovernedAI('none')
  @UserAccess()
  @HttpCode(200)
  @ApiOperation({
    summary: 'Generate a general answer using a configured provider',
  })
  @ApiOkResponse({
    schema: {
      type: 'object',
      required: ['answer', 'limitations', 'metadata'],
      properties: {
        answer: { type: 'string' },
        limitations: { type: 'array', items: { type: 'string' } },
        metadata: {
          type: 'object',
          required: [
            'provider',
            'model',
            'promptVersion',
            'usage',
            'latencyMs',
          ],
          properties: {
            provider: { type: 'string', enum: [...PROVIDERS] },
            model: { type: 'string' },
            promptVersion: { type: 'string' },
            latencyMs: { type: 'integer' },
            usage: {
              type: 'object',
              nullable: true,
              description:
                'Provider-reported token counts. Unreported counts are omitted.',
              properties: {
                inputTokens: { type: 'integer' },
                outputTokens: { type: 'integer' },
                totalTokens: { type: 'integer' },
                reasoningTokens: { type: 'integer' },
              },
            },
          },
        },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: 'Invalid input or model context budget exceeded',
  })
  @ApiResponse({ status: 401, description: 'Missing or invalid API key' })
  @ApiResponse({
    status: 429,
    description: 'Local concurrency or request rate exceeded',
  })
  @ApiResponse({
    status: 502,
    description: 'Provider rejected the request or returned invalid output',
  })
  @ApiResponse({ status: 503, description: 'Provider unavailable' })
  @ApiResponse({ status: 504, description: 'Generation deadline exceeded' })
  async generate(@Body() dto: GenerateDto) {
    try {
      return await this.llm.generate(dto.provider, dto.prompt.trim());
    } catch (error) {
      if (!(error instanceof LlmError)) throw error;
      const [statusCode, message] = llmErrors[error.code];
      throw new HttpException(
        { statusCode, message, code: error.code },
        statusCode,
      );
    }
  }
}
