import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Observable, Subscription } from 'rxjs';
import { z } from 'zod';
import { identities } from '../auth/auth.service';
import { hasCredential, suspicious } from './content';
import {
  securityContext,
  SecurityFault,
  SecurityService,
} from './security.service';

const governed = Symbol('governed_ai');
type ScopeSource = 'body' | 'params' | 'none' | 'memory';
export const GovernedAI = (source: ScopeSource) =>
  SetMetadata(governed, source);

@Injectable()
export class SecurityInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly security: SecurityService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler) {
    const source = this.reflector.get<ScopeSource>(
      governed,
      context.getHandler(),
    );
    if (!source) return next.handle();
    const request = context.switchToHttp().getRequest<{
      body?: Record<string, unknown>;
      params?: Record<string, unknown>;
      headers: Record<string, string | string[] | undefined>;
    }>();
    const actor = identities.get(request);
    const candidate =
      source === 'body' || source === 'params'
        ? request[source]?.collectionId
        : undefined;
    const collection = z.uuid().safeParse(candidate);
    const rawQuery = request.body?.webResearchQuery;
    const scope = actor
      ? this.security.scoped(
          actor,
          collection.success ? collection.data : undefined,
          request.headers['x-allow-collection-inference'] === 'true',
          typeof rawQuery === 'string' && rawQuery.length <= 500
            ? rawQuery.trim()
            : undefined,
        )
      : undefined;

    return new Observable((subscriber) => {
      let subscription: Subscription | undefined;
      const enter = async () => {
        const data = JSON.stringify(request.body ?? {});
        if (hasCredential(data)) {
          await this.security.audit('credential_blocked', scope);
          throw new SecurityFault('credential_payload');
        }
        if (scope && source !== 'memory') await this.security.admit(scope);
        if (scope && suspicious(data))
          await this.security.audit('suspicious_input', scope);
        if (!subscriber.closed)
          subscription = next.handle().subscribe(subscriber);
      };
      const operation = scope ? securityContext.run(scope, enter) : enter();
      void operation.catch((error: unknown) => subscriber.error(error));
      return () => subscription?.unsubscribe();
    });
  }
}
