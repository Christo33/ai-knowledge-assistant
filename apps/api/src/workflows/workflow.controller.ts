import { GovernedAI } from '../security/security.interceptor';
import { CollectionAccess } from '../auth/access.service';
import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBody, ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import {
  COLLECTIONS_AUTH_SCHEME,
  CollectionsApiKeyGuard,
} from '../collections/collections-api-key.guard';
import { WorkflowService } from './workflow.service';
import { workflowInput } from './workflow.schema';

@ApiTags('workflows')
@ApiSecurity(COLLECTIONS_AUTH_SCHEME)
@UseGuards(CollectionsApiKeyGuard)
@Controller('workflows')
export class WorkflowController {
  constructor(private readonly workflows: WorkflowService) {}

  @Post('run')
  @GovernedAI('body')
  @CollectionAccess('read', 'body')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Run a bounded read-only workflow in an authorized collection',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['collectionId', 'question'],
      example: {
        collectionId: 'd2a75c66-4a1e-4db2-9540-b159aa24690b',
        question: 'Find the workstation onboarding guide',
        workflow: 'knowledge',
      },
    },
  })
  async run(
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const parsed = workflowInput.safeParse(body);
    if (!parsed.success)
      throw new BadRequestException({ code: 'invalid_workflow_request' });
    const stop = new AbortController();
    const cancel = () => {
      if (!response.writableEnded) stop.abort();
    };
    response.once('close', cancel);
    if (response.destroyed) stop.abort();
    try {
      return await this.workflows.run(request, parsed.data, stop.signal);
    } finally {
      response.off('close', cancel);
    }
  }
}
