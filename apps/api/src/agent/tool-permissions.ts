import { Injectable, UnauthorizedException } from '@nestjs/common';
import { isCollectionApiAuthenticated } from '../collections/collections-api-key.guard';
import { DocumentsService } from '../documents/documents.service';

export type ToolPermission =
  'knowledge:read' | 'ticket:read' | 'arithmetic:calculate';
export interface ToolPrincipal {
  collectionId: string;
  permissions: ReadonlySet<ToolPermission>;
}

@Injectable()
export class ToolPermissions {
  constructor(private readonly documents: DocumentsService) {}

  async principal(
    request: object,
    collectionId: string,
    signal: AbortSignal,
  ): Promise<ToolPrincipal> {
    if (!isCollectionApiAuthenticated(request))
      throw new UnauthorizedException();
    return this.trustedCollection(collectionId, signal);
  }

  async trustedCollection(
    collectionId: string,
    signal: AbortSignal,
  ): Promise<ToolPrincipal> {
    signal.throwIfAborted();
    await this.documents.requireCollection(collectionId);
    signal.throwIfAborted();
    return {
      collectionId: collectionId.toLowerCase(),
      permissions: new Set([
        'knowledge:read',
        'ticket:read',
        'arithmetic:calculate',
      ]),
    };
  }

  permits(
    principal: ToolPrincipal,
    rule: { access: 'read' | 'write'; permission: ToolPermission },
  ) {
    return rule.access === 'read' && principal.permissions.has(rule.permission);
  }
}
