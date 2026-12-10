import { isAbsolute } from 'node:path';
import { z } from 'zod';

const envName = z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/);
const approval = z.strictObject({
  name: z.string().regex(/^[a-zA-Z0-9_-]{1,40}$/),
  description: z.string().trim().min(1).max(160),
  access: z.literal('read'),
  idempotent: z.boolean().default(false),
});
const common = {
  id: z.string().regex(/^[a-z][a-z0-9]{0,11}$/),
  collectionId: z.uuid().transform((value) => value.toLowerCase()),
  tools: z.array(approval).min(1).max(30),
};
const config = z
  .array(
    z.discriminatedUnion('transport', [
      z.strictObject({
        ...common,
        transport: z.literal('http'),
        url: z.string().max(512).url(),
        localDevelopment: z.boolean().default(false),
        apiKeyEnv: envName.optional(),
      }),
      z.strictObject({
        ...common,
        transport: z.literal('stdio'),
        command: z.string().max(512).refine(isAbsolute),
        args: z.array(z.string().max(512)).max(16).default([]),
        env: z.array(envName).max(8).default([]),
      }),
    ]),
  )
  .max(3);

type Config = z.output<typeof config>[number];
export type ApprovedServer =
  | (Extract<Config, { transport: 'http' }> & {
      endpoint: URL;
      apiKey?: string;
    })
  | (Extract<Config, { transport: 'stdio' }> & {
      variables: Record<string, string>;
    });

export function readServers(env: NodeJS.ProcessEnv): ApprovedServer[] {
  if (env.MCP_CLIENT_ENABLED !== 'true') return [];
  try {
    const raw = env.MCP_CLIENT_SERVERS_JSON ?? '';
    if (Buffer.byteLength(raw) > 32_768) throw new Error();
    const configs = config.parse(JSON.parse(raw));
    if (new Set(configs.map((server) => server.id)).size !== configs.length)
      throw new Error();
    return configs.map((server) => {
      const names = server.tools.map((tool) =>
        remoteName(server.id, tool.name),
      );
      if (new Set(names).size !== names.length) throw new Error();
      if (server.transport === 'stdio') {
        const variables: Record<string, string> = Object.create(null);
        for (const key of server.env) {
          if (!Object.hasOwn(env, key)) throw new Error();
          variables[key] = env[key]!;
        }
        return { ...server, variables };
      }
      const endpoint = new URL(server.url);
      if (
        endpoint.username ||
        endpoint.password ||
        endpoint.search ||
        endpoint.hash
      )
        throw new Error();
      if (
        server.localDevelopment
          ? endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1'
          : endpoint.protocol !== 'https:'
      )
        throw new Error();
      const apiKey = server.apiKeyEnv && env[server.apiKeyEnv];
      if (server.apiKeyEnv && (!apiKey || !/^[\x21-\x7e]{1,512}$/.test(apiKey)))
        throw new Error();
      return { ...server, endpoint, apiKey };
    });
  } catch {
    throw new Error('Invalid approved MCP client configuration');
  }
}

export function remoteName(server: string, name: string) {
  return 'mcp_' + server + '_' + name.toLowerCase().replaceAll('-', '_');
}
