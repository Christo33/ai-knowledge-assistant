export const apiBase = (import.meta.env.VITE_API_URL || '/api').replace(
  /\/$/u,
  '',
);
export const realtimeOrigin = new URL(apiBase, window.location.origin).origin;
export const idPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu;
export type ObjectData = Record<string, unknown>;
export type Decoder<T> = (input: unknown) => T;

export class ApiError extends Error {
  constructor(readonly status: number) {
    super(errorText(status));
  }
}
function errorText(status: number) {
  switch (status) {
    case 0:
      return 'Network unavailable. Check the connection and try again.';
    case 400:
      return 'Review the submitted fields.';
    case 401:
      return 'Authentication is required or the session has expired.';
    case 403:
      return 'This action is outside your current permissions.';
    case 404:
      return 'This resource is unavailable in your current scope.';
    case 409:
      return 'The resource changed or the operation already exists. Refresh the current state.';
    case 413:
      return 'This file or request exceeds the accepted size.';
    case 429:
      return 'The request limit was reached. Wait before trying again.';
    case 503:
      return 'This service is unavailable or disabled in the current environment.';
    default:
      return 'The server could not complete the request.';
  }
}
export function errorMessage(error: unknown) {
  return error instanceof ApiError
    ? error.message
    : 'The response could not be loaded safely.';
}
export function object(value: unknown): ObjectData {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw Error('invalid_response');
  return value as ObjectData;
}
export function rows(input: unknown): ObjectData[] {
  if (!Array.isArray(input) || input.length > 100)
    throw Error('invalid_response');
  return input.map(object);
}
export function text(input: unknown, fallback = 'Unavailable') {
  if (typeof input === 'string') return input.slice(0, 8000);
  if (typeof input === 'number' && Number.isFinite(input)) return String(input);
  return fallback;
}
export function validId(value: unknown): value is string {
  return typeof value === 'string' && idPattern.test(value);
}
export function externalUrl(value: unknown) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') &&
      !url.username &&
      !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: object | FormData;
  signal?: AbortSignal;
  headers?: Record<string, string>;
  timeoutMs?: number;
}
let active = 0;
export async function request<T>(
  path: string,
  decoder: Decoder<T>,
  options: RequestOptions = {},
  token?: string,
): Promise<T> {
  if (!path.startsWith('/') || path.startsWith('//') || /[\\\r\n]/u.test(path))
    throw Error('invalid_path');
  if (active >= 8) throw new ApiError(429);
  const method = options.method ?? 'GET';
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 12_000);
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeout])
    : timeout;
  const form = options.body instanceof FormData;
  active++;
  try {
    const auth =
      path === '/auth/login' ||
      path === '/auth/refresh' ||
      path === '/auth/logout';
    const response = await fetch(apiBase + path, {
      method,
      signal,
      credentials: auth ? 'include' : 'omit',
      cache: 'no-store',
      redirect: 'error',
      headers: {
        ...(options.body && !form
          ? { 'Content-Type': 'application/json' }
          : {}),
        ...(auth && method !== 'GET' ? { 'X-Auth-CSRF': '1' } : {}),
        ...options.headers,
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
      },
      body: options.body
        ? form
          ? (options.body as FormData)
          : JSON.stringify(options.body)
        : undefined,
    }).catch(() => {
      throw new ApiError(0);
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new ApiError(response.status);
    }
    if (response.status === 204) return decoder(undefined);
    if (
      !response.headers.get('content-type')?.includes('application/json') ||
      !response.body
    )
      throw Error('invalid_response');
    const reader = response.body.getReader();
    const decode = new TextDecoder('utf-8', { fatal: true });
    let json = '',
      bytes = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > 1_048_576) throw Error('response_limit');
        json += decode.decode(chunk.value, { stream: true });
      }
      return decoder(JSON.parse(json + decode.decode()));
    } finally {
      void reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  } finally {
    active--;
  }
}
export const noContent = () => undefined;
