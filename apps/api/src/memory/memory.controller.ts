import { GovernedAI } from '../security/security.interceptor';
import { CollectionAccess, UserAccess } from '../auth/access.service';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiSecurity, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { z } from 'zod';
import {
  COLLECTIONS_AUTH_SCHEME,
  CollectionsApiKeyGuard,
} from '../collections/collections-api-key.guard';
import { MemoryService } from './memory.service';

const selection = z.strictObject({ collectionId: z.uuid() });
const start = z.strictObject({
  idempotencyKey: z.uuid(),
  workflow: z.record(z.string(), z.unknown()),
});
const offset = z.coerce.number().int().min(0).max(200).default(0);
const cursor = z
  .string()
  .regex(/^[1-9]\d{0,18}$/)
  .transform(BigInt)
  .refine((n) => n <= 9223372036854775807n)
  .optional();
const sessionHeader = 'x-memory-session';

function parse<T>(schema: z.ZodType<T>, value: unknown) {
  const result = schema.safeParse(value);
  if (!result.success)
    throw new BadRequestException({ code: 'invalid_memory_request' });
  return result.data;
}

async function cancellable<T>(
  response: Response,
  run: (signal: AbortSignal) => Promise<T>,
) {
  const stop = new AbortController();
  const cancel = () => {
    if (!response.writableEnded) stop.abort();
  };
  response.once('close', cancel);
  if (response.destroyed) stop.abort();
  try {
    return await run(stop.signal);
  } finally {
    response.off('close', cancel);
  }
}

@ApiTags('memory')
@ApiSecurity(COLLECTIONS_AUTH_SCHEME)
@UseGuards(CollectionsApiKeyGuard)
@Controller('memory')
export class MemoryController {
  constructor(private readonly memory: MemoryService) {}

  @Post('sessions')
  @CollectionAccess('read', 'body')
  createSession(
    @Req() request: Request,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    return this.memory.createSession(
      request,
      parse(selection, body).collectionId,
    );
  }

  @Delete('sessions/current')
  @UserAccess()
  @HttpCode(204)
  async revoke(
    @Req() request: Request,
    @Headers(sessionHeader) credential?: string,
  ) {
    await this.memory.revoke(await this.memory.session(request, credential));
  }

  @Post('conversations')
  @UserAccess()
  async createConversation(
    @Req() request: Request,
    @Headers(sessionHeader) credential?: string,
  ) {
    return this.memory.createConversation(
      await this.memory.session(request, credential),
    );
  }

  @Get('conversations')
  @UserAccess()
  async conversations(
    @Req() request: Request,
    @Query('offset') page: unknown,
    @Headers(sessionHeader) credential?: string,
  ) {
    return this.memory.list(
      await this.memory.session(request, credential),
      parse(offset, page),
    );
  }

  @Get('conversations/:id/messages')
  @UserAccess()
  async history(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('id', ParseUUIDPipe) id: string,
    @Query('before') before: unknown,
    @Headers(sessionHeader) credential?: string,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    return this.memory.history(
      await this.memory.session(request, credential),
      id,
      parse(cursor, before),
    );
  }

  @Delete('conversations/:id')
  @UserAccess()
  @HttpCode(204)
  async remove(
    @Req() request: Request,
    @Param('id', ParseUUIDPipe) id: string,
    @Headers(sessionHeader) credential?: string,
  ) {
    await this.memory.remove(
      await this.memory.session(request, credential),
      id,
    );
  }

  @Post('conversations/:id/executions')
  @GovernedAI('memory')
  @UserAccess()
  @HttpCode(200)
  async start(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Body() body: unknown,
    @Param('id', ParseUUIDPipe) id: string,
    @Headers(sessionHeader) credential?: string,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    const session = await this.memory.session(request, credential);
    const input = parse(start, body);
    return cancellable(response, (signal) =>
      this.memory.start(
        request,
        session,
        id,
        input.idempotencyKey,
        input.workflow,
        signal,
      ),
    );
  }

  @Get('conversations/:id/executions/:execution')
  @UserAccess()
  async status(
    @Req() request: Request,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('execution', ParseUUIDPipe) execution: string,
    @Headers(sessionHeader) credential?: string,
  ) {
    return this.memory.inspect(
      await this.memory.session(request, credential),
      id,
      execution,
    );
  }

  @Post('conversations/:id/executions/:execution/resume')
  @GovernedAI('memory')
  @UserAccess()
  @HttpCode(200)
  async resume(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('execution', ParseUUIDPipe) execution: string,
    @Headers(sessionHeader) credential?: string,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    const session = await this.memory.session(request, credential);
    return cancellable(response, (signal) =>
      this.memory.resume(request, session, id, execution, signal),
    );
  }
}
