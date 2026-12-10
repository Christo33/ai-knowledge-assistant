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

@Injectable()
export class CollectionsApiKeyGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const expected = process.env.COLLECTIONS_API_KEY;
    const request = context.switchToHttp().getRequest<{
      headers: Record<string, string | string[] | undefined>;
    }>();
    const supplied = request.headers[COLLECTIONS_API_KEY_HEADER];

    if (
      !expected ||
      !strongKey.test(expected) ||
      typeof supplied !== 'string' ||
      !strongKey.test(supplied) ||
      !timingSafeEqual(
        Buffer.from(expected, 'hex'),
        Buffer.from(supplied, 'hex'),
      )
    ) {
      throw new UnauthorizedException('A valid collection API key is required');
    }

    authenticatedRequests.add(request);
    return true;
  }
}
