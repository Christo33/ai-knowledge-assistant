import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Header,
  Headers,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import type { TLSSocket } from 'node:tls';
import {
  AccessService,
  actorOf,
  CollectionAccess,
} from '../auth/access.service';
import { AuthService } from '../auth/auth.service';
import {
  CollectionsApiKeyGuard,
  loopback,
} from '../collections/collections-api-key.guard';
import { RetrievalService } from '../retrieval/retrieval.service';
import { LlmService } from '../llm/llm.service';
import { hasCredential, suspicious } from '../security/content';
import { SecurityService, securityContext } from '../security/security.service';
import { StreamService, StreamWork } from './stream.service';
import { streamInput } from './stream-events';

function checkTransport(request: Request) {
  if (process.env.SSE_ENABLED !== 'true') throw new NotFoundException();
  if (request.originalUrl.includes('?'))
    throw new BadRequestException({ code: 'query_not_supported' });
  const origin =
    process.env.AUTH_BROWSER_ORIGIN ??
    process.env.WEB_ORIGIN ??
    'http://localhost:4201';
  let trusted: URL;
  try {
    trusted = new URL(origin);
  } catch {
    throw new ForbiddenException();
  }
  if (
    trusted.origin !== origin ||
    (request.headers.origin !== undefined && request.headers.origin !== origin)
  )
    throw new ForbiddenException();
  const local = loopback(request.socket.remoteAddress);
  if (trusted.protocol === 'https:') {
    if ((request.socket as TLSSocket).encrypted === true) return;
    if (
      process.env.REALTIME_TRUST_LOOPBACK_TLS_PROXY === 'true' &&
      local &&
      request.headers['x-forwarded-proto'] === 'https'
    )
      return;
  } else if (
    trusted.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(trusted.hostname) &&
    local &&
    !request.headers.forwarded &&
    !request.headers['x-forwarded-for'] &&
    !request.headers['x-forwarded-proto']
  )
    return;
  throw new ForbiddenException();
}

@Controller('streams')
@UseGuards(CollectionsApiKeyGuard)
export class StreamController {
  constructor(
    private readonly streams: StreamService,
    private readonly auth: AuthService,
    private readonly access: AccessService,
    private readonly retrieval: RetrievalService,
    private readonly llm: LlmService,
    private readonly security: SecurityService,
  ) {}

  @Post(':collectionId')
  @CollectionAccess('read')
  async start(
    @Req() req: Request,
    @Res() res: Response,
    @Body() raw: unknown,
    @Param('collectionId', ParseUUIDPipe) collectionId: string,
    @Headers('x-execution-key') key: string | undefined,
  ) {
    checkTransport(req);
    if (
      !key ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(
        key,
      )
    )
      throw new BadRequestException({ code: 'invalid_execution_key' });
    if (
      req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !==
      'application/json'
    )
      throw new BadRequestException({ code: 'invalid_content_type' });
    const serialized = JSON.stringify(raw ?? null);
    if (Buffer.byteLength(serialized) > 8192)
      throw new BadRequestException({ code: 'request_too_large' });
    const parsed = streamInput.safeParse(raw);
    if (!parsed.success)
      throw new BadRequestException({ code: 'invalid_stream_request' });
    const input = parsed.data;
    const actor = actorOf(req);
    const { expires } = await this.auth.identifyAccess(
      req.headers.authorization,
    );
    const scope = this.security.scoped(
      actor,
      collectionId,
      req.headers['x-allow-collection-inference'] === 'true',
    );
    if (hasCredential(serialized)) {
      await this.security.audit('credential_blocked', scope);
      throw new BadRequestException({ code: 'credential_payload' });
    }
    let work: StreamWork;
    if (input.mode === 'keyword') {
      work = async (signal) => {
        const result = await this.retrieval.retrieveLimited(
          collectionId,
          input.query,
          { mode: 'keyword', topK: 5, minimum: () => -1, signal },
        );
        signal.throwIfAborted();
        return {
          result: {
            mode: 'keyword',
            sources: result.hits.map((hit) => ({
              documentId: hit.documentId,
              chunkIndex: hit.chunkIndex,
            })),
          },
        };
      };
    } else {
      if (process.env.AI_EXTERNAL_FREE_VERIFIED !== 'true')
        throw new ServiceUnavailableException({ code: 'provider_blocked' });
      let plan;
      try {
        plan = this.llm.prepareNative(input.provider, input.prompt);
      } catch {
        throw new ServiceUnavailableException({ code: 'provider_unavailable' });
      }
      await this.security.authorize(
        scope,
        'inference',
        plan.url,
        JSON.stringify(plan.body),
      );
      work = async (signal) => {
        const { output, usage, deltas } = await this.llm.native(
          input.provider,
          plan,
          signal,
        );
        return { result: { mode: 'generation', output, usage }, deltas };
      };
    }
    return securityContext.run(scope, () =>
      this.streams.start(
        actor,
        expires,
        collectionId,
        key.toLowerCase(),
        input.mode,
        res,
        work,
        async () => {
          await this.access.collection(actor, collectionId, 'read');
          await this.security.admit(scope);
          if (suspicious(serialized))
            await this.security.audit('suspicious_input', scope);
        },
      ),
    );
  }

  @Get(':collectionId/:key')
  @Header('Cache-Control', 'no-store')
  @CollectionAccess('read')
  status(
    @Req() req: Request,
    @Param('collectionId', ParseUUIDPipe) collectionId: string,
    @Param('key', ParseUUIDPipe) key: string,
  ) {
    checkTransport(req);
    return this.streams.status(actorOf(req), collectionId, key);
  }

  @Delete(':collectionId/:key')
  @Header('Cache-Control', 'no-store')
  @CollectionAccess('read')
  cancel(
    @Req() req: Request,
    @Param('collectionId', ParseUUIDPipe) collectionId: string,
    @Param('key', ParseUUIDPipe) key: string,
  ) {
    checkTransport(req);
    return this.streams.cancel(actorOf(req), collectionId, key);
  }
}
