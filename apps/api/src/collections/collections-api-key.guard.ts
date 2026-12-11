import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { accessKey, AccessService } from '../auth/access.service';
import { timingSafeEqual } from 'node:crypto';

export const COLLECTIONS_API_KEY_HEADER = 'x-api-key';
export const COLLECTIONS_AUTH_SCHEME = 'authenticated-user';
const authenticatedRequests = new WeakSet<object>();
export function isCollectionApiAuthenticated(request: object) {
  return authenticatedRequests.has(request);
}

const strongKey = /^[0-9a-f]{64}$/;

export function isValidCollectionApiKey(
  supplied: string | string[] | undefined,
  expected = process.env.COLLECTIONS_API_KEY,
): boolean {
  return Boolean(
    expected &&
    strongKey.test(expected) &&
    typeof supplied === 'string' &&
    strongKey.test(supplied) &&
    timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(supplied, 'hex')),
  );
}

export function authenticateCollectionRequest(request: {
  headers: Record<string, string | string[] | undefined>;
}) {
  if (!isValidCollectionApiKey(request.headers[COLLECTIONS_API_KEY_HEADER]))
    throw new UnauthorizedException('A valid collection API key is required');
  authenticatedRequests.add(request);
}

export function legacyVerificationEnabled() {
  return (
    process.env.AUTH_LEGACY_LOCAL_VERIFICATION === 'true' &&
    process.env.NODE_ENV === 'verification'
  );
}
export function loopback(address?: string) {
  return (
    address === '127.0.0.1' ||
    address === '::1' ||
    address === '::ffff:127.0.0.1'
  );
}

@Injectable()
export class CollectionsApiKeyGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly access: AccessService,
  ) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<{
      headers: Record<string, string | string[] | undefined>;
      socket: { remoteAddress?: string; localAddress?: string };
    }>();
    if (
      legacyVerificationEnabled() &&
      request.headers.authorization === undefined &&
      loopback(request.socket.remoteAddress) &&
      loopback(request.socket.localAddress) &&
      !request.headers.forwarded &&
      !request.headers['x-forwarded-for']
    ) {
      authenticateCollectionRequest(request);
      return true;
    }
    await this.access.bind(
      request,
      this.reflector.get(accessKey, context.getHandler()),
    );
    return true;
  }
}
