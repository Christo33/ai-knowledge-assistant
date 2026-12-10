import { lookup } from 'node:dns/promises';
import { request as http } from 'node:http';
import { request as https } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { Readable } from 'node:stream';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';

const blocked = new BlockList();
for (const [ip, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
  ['168.63.129.16', 32],
] as const)
  blocked.addSubnet(ip, prefix);
for (const [ip, prefix] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
] as const)
  blocked.addSubnet(ip, prefix, 'ipv6');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

export function publicAddress(address: string) {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, 'ipv4');
  return (
    family === 6 &&
    !address.includes('%') &&
    globalV6.check(address, 'ipv6') &&
    !blocked.check(address, 'ipv6')
  );
}

export class McpNetworkError extends Error {}

export function pinnedFetch(
  endpoint: URL,
  local: boolean,
  resolver = lookup,
): FetchLike {
  return async (input, init) => {
    if (String(input) !== endpoint.href)
      throw new Error('MCP destination denied');
    const signal = AbortSignal.any([
      ...(init?.signal ? [init.signal] : []),
      AbortSignal.timeout(init?.method === 'DELETE' ? 750 : 60_000),
    ]);
    signal?.throwIfAborted();
    const hostname = endpoint.hostname.replace(/^\[|\]$/g, '');
    const family = isIP(hostname);
    const addresses = family
      ? [{ address: hostname, family }]
      : await resolver(hostname, { all: true, verbatim: true }).catch(
          (error: NodeJS.ErrnoException) => {
            if (error.code === 'EAI_AGAIN')
              throw new McpNetworkError('MCP DNS failure');
            throw error;
          },
        );
    signal?.throwIfAborted();
    if (
      !addresses.length ||
      addresses.some(({ address }) =>
        local ? address !== '127.0.0.1' : !publicAddress(address),
      )
    )
      throw new Error('MCP destination denied');
    const { address } = addresses[0];
    const headers = new Headers(init?.headers);
    headers.set('host', endpoint.host);
    headers.set('accept-encoding', 'identity');
    const body = init?.body;
    if (body != null && typeof body !== 'string')
      throw new Error('Invalid MCP request');
    if (body && Buffer.byteLength(body) > 32_768)
      throw new Error('Invalid MCP request');
    if (body) headers.set('content-length', String(Buffer.byteLength(body)));

    return new Promise<Response>((resolve, reject) => {
      const request = local ? http : https;
      const response = request(
        {
          protocol: endpoint.protocol,
          hostname: address,
          port: endpoint.port || undefined,
          path: endpoint.pathname,
          servername: family ? undefined : hostname,
          agent: false,
          method: init?.method,
          headers: Object.fromEntries(headers),
          signal,
        },
        (incoming) => {
          const status = incoming.statusCode ?? 502;
          if (
            (status >= 300 && status < 400) ||
            incoming.headers['content-encoding']
          ) {
            incoming.destroy();
            reject(new Error('MCP response denied'));
            return;
          }
          const responseHeaders = new Headers();
          for (const [key, value] of Object.entries(incoming.headers))
            if (value !== undefined) responseHeaders.set(key, String(value));
          let bytes = 0;
          async function* bounded() {
            for await (const chunk of incoming) {
              bytes += Buffer.byteLength(chunk);
              if (bytes > 65_536) throw new Error('MCP response too large');
              yield chunk as Buffer;
            }
          }
          const empty = status === 204 || status === 205;
          if (empty) incoming.resume();
          resolve(
            new Response(
              empty
                ? null
                : (Readable.toWeb(Readable.from(bounded())) as ReadableStream),
              {
                status,
                headers: responseHeaders,
              },
            ),
          );
        },
      );
      response.once('error', (error: NodeJS.ErrnoException) => {
        if (
          [
            'ECONNRESET',
            'ECONNREFUSED',
            'ETIMEDOUT',
            'EHOSTUNREACH',
            'ENETUNREACH',
          ].includes(error.code ?? '')
        )
          reject(new McpNetworkError('MCP network failure'));
        else reject(error);
      });
      response.end(body);
    });
  };
}
