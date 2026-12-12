import { GovernedAI } from '../security/security.interceptor';
import { CollectionAccess } from '../auth/access.service';
import {
  Body,
  Controller,
  HttpCode,
  HttpException,
  NotFoundException,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiSecurity, ApiTags } from '@nestjs/swagger';
import { IsString, IsUUID, Matches } from 'class-validator';
import type { Request, Response } from 'express';
import {
  COLLECTIONS_AUTH_SCHEME,
  CollectionsApiKeyGuard,
} from '../collections/collections-api-key.guard';
import { LlmLimits } from '../llm/llm-limits';
import { LlmError } from '../llm/llm.types';
import {
  McpClientManager,
  RemoteToolError,
} from '../mcp-client/mcp-client.manager';
import { ToolPermissions } from './tool-permissions';

class DiscoveryDto {
  @IsUUID()
  collectionId!: string;

  @IsString()
  @Matches(/^[a-z][a-z0-9]{0,11}$/)
  server!: string;
}

@ApiTags('agent')
@ApiSecurity(COLLECTIONS_AUTH_SCHEME)
@UseGuards(CollectionsApiKeyGuard)
@Controller('agent/mcp')
export class McpDiscoveryController {
  private readonly limits = new LlmLimits();

  constructor(
    private readonly manager: McpClientManager,
    private readonly permissions: ToolPermissions,
  ) {}

  @Post('tools')
  @GovernedAI('body')
  @CollectionAccess('read', 'body')
  @HttpCode(200)
  async tools(
    @Body() dto: DiscoveryDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const stop = new AbortController();
    const cancel = () => {
      if (!response.writableEnded) stop.abort();
    };
    response.once('close', cancel);
    if (response.destroyed) stop.abort();
    try {
      return await this.limits.withSlot(async () => {
        const principal = await this.permissions.principal(
          request,
          dto.collectionId,
          stop.signal,
        );
        const server = this.manager.servers.find(
          (candidate) =>
            candidate.id === dto.server &&
            candidate.collectionId === principal.collectionId,
        );
        if (!server)
          throw new NotFoundException({ code: 'remote_server_unavailable' });
        this.limits.recordAttempt();
        return { tools: await this.manager.discover(server, stop.signal) };
      });
    } catch (error) {
      if (error instanceof LlmError || error instanceof RemoteToolError) {
        const limited = ['rate_limit', 'concurrency_limit'].includes(
          error.code,
        );
        throw new HttpException({ code: error.code }, limited ? 429 : 503);
      }
      if (stop.signal.aborted)
        throw new HttpException({ code: 'timeout' }, 504);
      throw error;
    } finally {
      response.off('close', cancel);
    }
  }
}
