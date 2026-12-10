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
import { LlmService } from './llm.service';
import {
  LlmError,
  LlmErrorCode,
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

const errors: Record<LlmErrorCode, readonly [number, string]> = {
  disabled: [503, 'Requested provider is unavailable'],
  context_limit: [400, 'Prompt exceeds the configured model context budget'],
  concurrency_limit: [429, 'Too many concurrent generation requests'],
  rate_limit: [429, 'Generation rate limit reached'],
  timeout: [504, 'Generation deadline exceeded'],
  upstream_auth: [503, 'Provider credentials were rejected'],
  upstream_rejected: [502, 'Provider rejected the generation request'],
  upstream_transient: [503, 'Provider is temporarily unavailable'],
  invalid_output: [502, 'Provider returned invalid or incomplete output'],
  internal: [500, 'Generation failed'],
};

@ApiTags('ai')
@ApiSecurity(COLLECTIONS_AUTH_SCHEME)
@UseGuards(CollectionsApiKeyGuard)
@Controller('ai')
export class LlmController {
  constructor(private readonly llm: LlmService) {}

  @Post('generate')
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
      const [statusCode, message] = errors[error.code];
      throw new HttpException(
        { statusCode, message, code: error.code },
        statusCode,
      );
    }
  }
}
