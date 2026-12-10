import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';

export const COLLECTIONS_API_KEY_HEADER = 'x-api-key';
export const COLLECTIONS_AUTH_SCHEME = 'collections-api-key';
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

@Injectable()
export class CollectionsApiKeyGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<{
      headers: Record<string, string | string[] | undefined>;
    }>();
    authenticateCollectionRequest(request);
    return true;
  }
}
