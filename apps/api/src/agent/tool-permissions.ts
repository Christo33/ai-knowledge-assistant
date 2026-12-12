import { Injectable, UnauthorizedException } from '@nestjs/common';
import { isCollectionApiAuthenticated } from '../collections/collections-api-key.guard';
import { identities } from '../auth/auth.service';
import { recheckCollection } from '../auth/access.service';
import { DocumentsService } from '../documents/documents.service';

export type ToolPermission =
  | 'knowledge:read'
  | 'ticket:read'
  | 'arithmetic:calculate'
  | 'research:external'
  | 'mcp:remote';
export interface ToolPrincipal {
  collectionId: string;
  permissions: ReadonlySet<ToolPermission>;
  allowedTools?: ReadonlySet<string>;
  recheck?: () => Promise<void>;
  researchQuery?: string;
  remoteTool?: { name: string; arguments: Record<string, unknown> };
}

export type ToolAccess =
  'read' | 'compute' | 'external_read' | 'write' | 'unsupported';

interface ToolRule {
  access: ToolAccess;
  permission: ToolPermission;
  definition: { name: string };
}

@Injectable()
export class ToolPermissions {
  constructor(private readonly documents: DocumentsService) {}

  async principal(
    request: object,
    collectionId: string,
    signal: AbortSignal,
  ): Promise<ToolPrincipal> {
    if (!isCollectionApiAuthenticated(request) && !identities.has(request))
      throw new UnauthorizedException();
    await recheckCollection(request, collectionId);
    const principal = await this.trustedCollection(collectionId, signal);
    return {
      ...principal,
      recheck: () => recheckCollection(request, collectionId),
    };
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

  permits(principal: ToolPrincipal, rule: ToolRule) {
    return permitsTool(principal, rule);
  }
}

export function permitsTool(principal: ToolPrincipal, rule: ToolRule) {
  return (
    (rule.access === 'read' ||
      rule.access === 'compute' ||
      rule.access === 'external_read') &&
    (!principal.allowedTools ||
      principal.allowedTools.has(rule.definition.name)) &&
    principal.permissions.has(rule.permission) &&
    (rule.permission !== 'mcp:remote' ||
      principal.remoteTool?.name === rule.definition.name) &&
    (rule.permission !== 'research:external' ||
      Boolean(principal.researchQuery))
  );
}
