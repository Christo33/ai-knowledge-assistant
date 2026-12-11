import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import {
  CollectionsApiKeyGuard,
  loopback,
} from '../collections/collections-api-key.guard';
import {
  AccessService,
  actorOf,
  PlatformAccess,
  roles,
  UserAccess,
} from './access.service';
import { AuthService } from './auth.service';
import { email, password } from './credentials';

function parse<T>(schema: z.ZodType<T>, data: unknown) {
  const result = schema.safeParse(data);
  if (!result.success)
    throw new BadRequestException({ code: 'invalid_auth_request' });
  return result.data;
}

const login = z.strictObject({ email, password });
const passwordChange = z.strictObject({
  currentPassword: password,
  newPassword: password,
});
const offset = z.coerce.number().int().min(0).max(1000).default(0);
const cookieName = 'aka_refresh';
function csrf(req: Request) {
  const expected = process.env.AUTH_BROWSER_ORIGIN;
  if (
    !expected ||
    req.headers.origin !== expected ||
    req.headers['x-auth-csrf'] !== '1'
  )
    throw new ForbiddenException({ code: 'csrf_denied' });
  let origin: URL;
  try {
    origin = new URL(expected);
  } catch {
    throw new ForbiddenException();
  }
  if (origin.origin !== expected || origin.username || origin.password)
    throw new ForbiddenException();
  if (origin.protocol === 'https:') return true;
  if (
    process.env.AUTH_LOOPBACK_INSECURE !== 'true' ||
    origin.protocol !== 'http:' ||
    !['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname) ||
    !loopback(req.socket.remoteAddress) ||
    !loopback(req.socket.localAddress) ||
    req.headers.forwarded ||
    req.headers['x-forwarded-for']
  )
    throw new ForbiddenException();
  return false;
}

function cookie(req: Request) {
  const matches =
    req.headers.cookie
      ?.split(';')
      .map((part) => part.trim())
      .filter((part) => part.startsWith(cookieName + '=')) ?? [];
  return matches.length === 1 ? matches[0].slice(cookieName.length + 1) : '';
}

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly access: AccessService,
  ) {}

  private response(
    res: Response,
    secure: boolean,
    issued: Awaited<ReturnType<AuthService['login']>>,
  ) {
    const { refresh, refreshExpires, ...result } = issued;
    res.cookie(cookieName, refresh, {
      httpOnly: true,
      secure,
      sameSite: 'strict',
      path: '/api/auth',
      expires: refreshExpires,
    });
    return result;
  }

  @Post('login')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async login(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() body: unknown,
  ) {
    const secure = csrf(req);
    const input = parse(login, body);
    return this.response(
      res,
      secure,
      await this.auth.login(
        input.email,
        input.password,
        req.socket.remoteAddress ?? 'unknown',
      ),
    );
  }

  @Post('refresh')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async refresh(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const secure = csrf(req);
    return this.response(res, secure, await this.auth.refresh(cookie(req)));
  }

  @Get('me')
  @Header('Cache-Control', 'no-store')
  @UseGuards(CollectionsApiKeyGuard)
  @UserAccess()
  me(@Req() req: Request) {
    return actorOf(req);
  }

  @Post('logout')
  @HttpCode(204)
  @UseGuards(CollectionsApiKeyGuard)
  @UserAccess()
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const secure = csrf(req);
    const actor = actorOf(req);
    await this.auth.logout(actor, actor.sessionId, 'logout');
    res.clearCookie(cookieName, {
      httpOnly: true,
      secure,
      sameSite: 'strict',
      path: '/api/auth',
    });
  }

  @Post('logout-all')
  @HttpCode(204)
  @UseGuards(CollectionsApiKeyGuard)
  @UserAccess()
  logoutAll(@Req() req: Request) {
    return this.auth.logout(actorOf(req), undefined, 'logout_all');
  }

  @Delete('sessions/:id')
  @HttpCode(204)
  @UseGuards(CollectionsApiKeyGuard)
  @UserAccess()
  revoke(@Req() req: Request, @Param('id', ParseUUIDPipe) id: string) {
    return this.auth.logout(actorOf(req), id, 'session_revoked');
  }

  @Post('change-password')
  @HttpCode(204)
  @UseGuards(CollectionsApiKeyGuard)
  @UserAccess()
  change(@Req() req: Request, @Body() body: unknown) {
    const input = parse(passwordChange, body);
    return this.auth.changePassword(
      actorOf(req),
      input.currentPassword,
      input.newPassword,
    );
  }

  @Post('users')
  @UseGuards(CollectionsApiKeyGuard)
  @PlatformAccess()
  provision(@Req() req: Request, @Body() body: unknown) {
    const input = parse(login, body);
    return this.auth.provision(actorOf(req), input.email, input.password);
  }

  @Post('users/:id/disable')
  @HttpCode(204)
  @UseGuards(CollectionsApiKeyGuard)
  @PlatformAccess()
  disable(@Req() req: Request, @Param('id', ParseUUIDPipe) id: string) {
    return this.auth.disable(actorOf(req), id);
  }

  @Put('collections/:collection/first-admin/:user')
  @UseGuards(CollectionsApiKeyGuard)
  @PlatformAccess()
  firstAdmin(
    @Req() req: Request,
    @Param('collection', ParseUUIDPipe) id: string,
    @Param('user', ParseUUIDPipe) user: string,
  ) {
    return this.access.setMember(actorOf(req), id, user, 'admin', true);
  }

  @Get('collections/:collection/members')
  @UseGuards(CollectionsApiKeyGuard)
  @UserAccess()
  members(
    @Req() req: Request,
    @Param('collection', ParseUUIDPipe) id: string,
    @Query('offset') page: unknown,
  ) {
    return this.access.members(actorOf(req), id, parse(offset, page));
  }

  @Put('collections/:collection/members/:user')
  @UseGuards(CollectionsApiKeyGuard)
  @UserAccess()
  member(
    @Req() req: Request,
    @Param('collection', ParseUUIDPipe) id: string,
    @Param('user', ParseUUIDPipe) user: string,
    @Body() body: unknown,
  ) {
    return this.access.setMember(
      actorOf(req),
      id,
      user,
      parse(z.strictObject({ role: roles.nullable() }), body).role,
    );
  }

  @Post('collections/:collection/mcp-credentials')
  @Header('Cache-Control', 'no-store')
  @UseGuards(CollectionsApiKeyGuard)
  @UserAccess()
  issueMcp(
    @Req() req: Request,
    @Param('collection', ParseUUIDPipe) id: string,
  ) {
    return this.access.issueMcp(actorOf(req), id);
  }

  @Delete('collections/:collection/mcp-credentials/:credential')
  @HttpCode(204)
  @UseGuards(CollectionsApiKeyGuard)
  @UserAccess()
  revokeMcp(
    @Req() req: Request,
    @Param('collection', ParseUUIDPipe) id: string,
    @Param('credential', ParseUUIDPipe) credential: string,
  ) {
    return this.access.revokeMcp(actorOf(req), id, credential);
  }
}
