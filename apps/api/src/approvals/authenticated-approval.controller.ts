import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  Headers,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import { actorOf, CollectionAccess, UserAccess } from '../auth/access.service';
import { CollectionsApiKeyGuard } from '../collections/collections-api-key.guard';
import { ApprovalService } from './approval.service';

@Controller()
@UseGuards(CollectionsApiKeyGuard)
export class AuthenticatedApprovalController {
  constructor(private readonly approvals: ApprovalService) {}

  @Post('memory/conversations/:id/ticket-proposals')
  @Header('Cache-Control', 'no-store')
  @UserAccess()
  propose(
    @Req() request: object,
    @Param('id', ParseUUIDPipe) id: string,
    @Headers('x-memory-session') token: string | undefined,
    @Body() body: unknown,
  ) {
    actorOf(request);
    if (!token) throw new UnauthorizedException();
    return this.approvals.propose(request, token, id, body, true);
  }

  @Get('memory/conversations/:id/ticket-proposals')
  @Header('Cache-Control', 'no-store')
  @UserAccess()
  own(
    @Req() request: object,
    @Param('id', ParseUUIDPipe) id: string,
    @Headers('x-memory-session') token: string | undefined,
    @Query('offset') input: unknown,
  ) {
    actorOf(request);
    if (!token) throw new UnauthorizedException();
    const offset = z.coerce
      .number()
      .int()
      .min(0)
      .max(1000)
      .default(0)
      .safeParse(input);
    if (!offset.success) throw new BadRequestException();
    return this.approvals.list(request, token, id, offset.data, true);
  }

  @Get('collections/:collectionId/ticket-approvals')
  @Header('Cache-Control', 'no-store')
  @CollectionAccess('approve')
  list(
    @Req() request: object,
    @Param('collectionId', ParseUUIDPipe) id: string,
    @Query('offset') input: unknown,
  ) {
    const offset = z.coerce
      .number()
      .int()
      .min(0)
      .max(1000)
      .default(0)
      .safeParse(input);
    if (!offset.success) throw new BadRequestException();
    return this.approvals.reviewList(actorOf(request), id, offset.data);
  }

  @Post('collections/:collectionId/ticket-approvals/:approvalId/decision')
  @Header('Cache-Control', 'no-store')
  @CollectionAccess('approve')
  decide(
    @Req() request: object,
    @Param('collectionId', ParseUUIDPipe) collection: string,
    @Param('approvalId', ParseUUIDPipe) approval: string,
    @Body() input: unknown,
  ) {
    const parsed = z
      .strictObject({ decision: z.enum(['approve', 'reject', 'revoke']) })
      .safeParse(input);
    if (!parsed.success) throw new BadRequestException();
    return this.approvals.review(
      actorOf(request),
      collection,
      approval,
      parsed.data.decision,
    );
  }
}
