import { sharedAccessToken } from './access-token';
import {
  ApiError,
  object,
  request,
  validId,
  noContent,
  type Decoder,
  type RequestOptions,
} from './api';

export interface Identity {
  id: string;
  email: string;
  sessionId: string;
  platformAdmin: boolean;
}
function identity(value: unknown): Identity {
  const row = object(value);
  if (
    !validId(row.id) ||
    !validId(row.sessionId) ||
    typeof row.email !== 'string' ||
    typeof row.platformAdmin !== 'boolean'
  )
    throw Error('invalid_identity');
  return {
    id: row.id,
    sessionId: row.sessionId,
    email: row.email,
    platformAdmin: row.platformAdmin,
  };
}
function credentials(value: unknown) {
  const row = object(value);
  if (
    typeof row.accessToken !== 'string' ||
    !/^[\w.-]{20,2048}$/u.test(row.accessToken) ||
    typeof row.expiresIn !== 'number' ||
    !Number.isFinite(row.expiresIn) ||
    row.expiresIn <= 0 ||
    row.expiresIn > 3600 ||
    !validId(row.sessionId)
  )
    throw Error('invalid_session');
  return {
    value: row.accessToken,
    sessionId: row.sessionId,
    until: Date.now() + row.expiresIn * 1000,
  };
}

function cookieRequest<T>(work: () => Promise<T>) {
  return navigator.locks
    ? navigator.locks.request('aka-refresh-cookie', work)
    : work();
}

export class Session {
  private token?: ReturnType<typeof credentials>;
  private boundary = new AbortController();
  private restoring?: Promise<void>;
  private memory = new Map<string, { token: string; expires: number }>();
  private memoryPending = new Map<string, Promise<string>>();
  constructor(private readonly change: (user: Identity | null) => void) {}

  private clear() {
    this.boundary.abort();
    this.boundary = new AbortController();
    this.token = undefined;
    this.memory.clear();
    this.memoryPending.clear();
    this.change(null);
  }

  private fresh = async () => {
    if (this.token && this.token.until - Date.now() > 30_000)
      return this.token.value;
    const signal = this.boundary.signal;
    try {
      const previous = this.token?.sessionId;
      const value = await cookieRequest(() =>
        request('/auth/refresh', credentials, { method: 'POST', signal }),
      );
      signal.throwIfAborted();
      if (previous && previous !== value.sessionId) {
        this.clear();
        throw new ApiError(401);
      }
      this.token = value;
      return value.value;
    } catch (error) {
      if (!signal.aborted && error instanceof ApiError && error.status === 401)
        this.clear();
      throw error;
    }
  };

  getToken = () => sharedAccessToken(this.fresh);

  restore() {
    return (this.restoring ??= this.check(true));
  }

  async check(restore = false) {
    if (!restore && !this.token) return;
    const signal = this.boundary.signal;
    try {
      const token = await this.getToken();
      signal.throwIfAborted();
      const user = await request('/auth/me', identity, { signal }, token);
      signal.throwIfAborted();
      this.change(user);
    } catch (error) {
      if (!signal.aborted && error instanceof ApiError && error.status === 401)
        this.clear();
    }
  }

  async login(email: string, password: string) {
    this.clear();
    const signal = this.boundary.signal;
    const value = await cookieRequest(() =>
      request('/auth/login', credentials, {
        method: 'POST',
        body: { email, password },
        signal,
      }),
    );
    signal.throwIfAborted();
    const user = await request('/auth/me', identity, { signal }, value.value);
    signal.throwIfAborted();
    this.token = value;
    this.change(user);
  }

  async logout() {
    const token = this.token?.value;
    this.clear();
    if (token)
      await cookieRequest(() =>
        request('/auth/logout', noContent, { method: 'POST' }, token),
      );
  }

  api = async <T>(
    path: string,
    decoder: Decoder<T>,
    options: RequestOptions = {},
  ) => {
    const owner = this.boundary.signal;
    const signal = options.signal
      ? AbortSignal.any([owner, options.signal])
      : owner;
    const token = await this.getToken();
    signal.throwIfAborted();
    try {
      const value = await request(path, decoder, { ...options, signal }, token);
      signal.throwIfAborted();
      return value;
    } catch (error) {
      if (!signal.aborted && error instanceof ApiError && error.status === 401)
        void this.check();
      throw error;
    }
  };

  memoryToken(collectionId: string) {
    const existing = this.memory.get(collectionId);
    if (existing && existing.expires > Date.now())
      return Promise.resolve(existing.token);
    const pending = this.memoryPending.get(collectionId);
    if (pending) return pending;
    const owner = this.boundary.signal;
    const next = this.api('/memory/sessions', object, {
      method: 'POST',
      body: { collectionId },
    })
      .then((row) => {
        owner.throwIfAborted();
        if (
          typeof row.token !== 'string' ||
          !/^[\w-]{43}$/u.test(row.token) ||
          typeof row.expiresAt !== 'string' ||
          row.collectionId !== collectionId
        )
          throw Error('invalid_conversation_session');
        const expires = Date.parse(row.expiresAt);
        if (!Number.isFinite(expires) || expires <= Date.now())
          throw Error('invalid_conversation_expiry');
        if (this.memory.size >= 20)
          this.memory.delete(this.memory.keys().next().value!);
        this.memory.set(collectionId, { token: row.token, expires });
        return row.token;
      })
      .finally(() => {
        if (this.memoryPending.get(collectionId) === next)
          this.memoryPending.delete(collectionId);
      });
    this.memoryPending.set(collectionId, next);
    return next;
  }
}
