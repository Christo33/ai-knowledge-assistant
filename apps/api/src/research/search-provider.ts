import { SecurityFault, SecurityService } from '../security/security.service';
import { Injectable } from '@nestjs/common';
import { z } from 'zod';

export const researchQuery = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .regex(/^[^\p{Cc}]+$/u);

export function sourceUrl(raw: string) {
  try {
    const url = new URL(raw);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password
    )
      return;
    url.hash = '';
    return url.href.length <= 512 ? url.href : undefined;
  } catch {
    return;
  }
}

export const webUrl = z
  .string()
  .max(512)
  .refine((value) => sourceUrl(value) === value);
export const published = z.union([
  z.iso.date(),
  z.iso.datetime({ offset: true }),
]);

export interface SearchSource {
  title: string;
  url: string;
  snippet: string;
  provider: 'tavily';
  retrievedAt: string;
  publishedAt?: string;
}

export interface SearchProvider {
  readonly id: SearchSource['provider'];
  search(
    query: string,
    limit: number,
    signal: AbortSignal,
  ): Promise<SearchSource[]>;
}

export class SearchError extends Error {
  constructor(
    readonly code: string,
    readonly retryAfterMs?: number,
  ) {
    super(code);
  }
}

const payload = z.object({
  results: z
    .array(
      z.object({
        title: z.string(),
        url: z.string(),
        content: z.string(),
        published_date: z.unknown().optional(),
      }),
    )
    .max(20),
});

function text(value: string, max: number) {
  return Array.from(value.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim())
    .slice(0, max)
    .join('');
}

async function readResponse(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw new SearchError('invalid_tool_output');
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 65_536) throw new SearchError('invalid_tool_output');
      chunks.push(Buffer.from(value));
    }
    return payload.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  } catch {
    throw new SearchError('invalid_tool_output');
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

export class TavilyProvider implements SearchProvider {
  readonly id = 'tavily' as const;
  constructor(
    private readonly key: string,
    private readonly fetcher = fetch,
  ) {}

  async search(query: string, limit: number, signal: AbortSignal) {
    let response: Response;
    try {
      response = await this.fetcher('https://api.tavily.com/search', {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: {
          Authorization: 'Bearer ' + this.key,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          query,
          max_results: limit,
          search_depth: 'basic',
          auto_parameters: false,
          include_answer: false,
          include_raw_content: false,
        }),
      });
    } catch (error) {
      if (error instanceof SecurityFault) throw new SearchError(error.code);
      signal.throwIfAborted();
      const code = (error as { cause?: { code?: string } })?.cause?.code;
      if (
        code &&
        [
          'ECONNRESET',
          'ETIMEDOUT',
          'EAI_AGAIN',
          'UND_ERR_CONNECT_TIMEOUT',
        ].includes(code)
      )
        throw new SearchError('research_transient');
      throw new SearchError('research_unavailable');
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      if (response.status === 401 || response.status === 403)
        throw new SearchError('research_unavailable');
      if ([429, 502, 503, 504].includes(response.status)) {
        const retry = response.headers.get('retry-after');
        const delay =
          retry === null
            ? 0
            : /^\d+$/.test(retry)
              ? Number(retry) * 1000
              : Date.parse(retry) - Date.now();
        throw new SearchError(
          'research_transient',
          Number.isFinite(delay) ? Math.max(0, delay) : Infinity,
        );
      }
      throw new SearchError('research_failed');
    }

    const { results } = await readResponse(response);
    signal.throwIfAborted();
    const seen = new Set<string>();
    const sources: SearchSource[] = [];
    const retrievedAt = new Date().toISOString();
    for (const result of results) {
      const url = sourceUrl(result.url);
      const title = text(result.title, 100);
      const snippet = text(result.content, 280);
      if (!url || !title || !snippet || seen.has(url)) continue;
      const date = published.safeParse(result.published_date);
      sources.push({
        url,
        title,
        snippet,
        provider: this.id,
        retrievedAt,
        publishedAt: date.data,
      });
      seen.add(url);
      if (sources.length >= limit) break;
    }
    return sources;
  }
}

@Injectable()
export class SearchProviderRegistry {
  private readonly providers = new Map<string, SearchProvider>();

  constructor(security: SecurityService) {
    const key = process.env.TAVILY_API_KEY;
    if (
      process.env.WEB_RESEARCH_PROVIDER === 'tavily' &&
      key &&
      /^tvly-[a-zA-Z0-9_-]{8,128}$/.test(key)
    )
      this.providers.set(
        'tavily',
        new TavilyProvider(key, security.fetch('research')),
      );
  }

  active() {
    return this.providers.get('tavily');
  }
}
