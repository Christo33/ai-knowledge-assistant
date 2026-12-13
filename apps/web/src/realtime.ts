import { sharedAccessToken } from './access-token';
import { useEffect, useState } from 'react';
import { io } from 'socket.io-client';

export type RealtimeScope = {
  resource:
    | 'document'
    | 'embedding'
    | 'workflow'
    | 'approval'
    | 'evaluation'
    | 'budget'
    | 'usage';
  collectionId: string;
};

export interface RealtimeOptions<T> {
  origin: string;
  scope: RealtimeScope;
  /** Obtain an in-memory token through existing P14 authentication. */
  accessToken: () => Promise<string>;
  /** Fetch the authorized REST snapshot with this token and signal. */
  snapshot: (token: string, signal: AbortSignal) => Promise<T>;
  enabled?: boolean;
  reconnectAttempts?: number;
  pollMs?: number;
  onInvalidation?: (event: Readonly<Record<string, unknown>>) => void;
}

export function useRealtimeResource<T>({
  origin,
  scope: { resource, collectionId },
  accessToken,
  snapshot,
  enabled = true,
  reconnectAttempts = 5,
  pollMs = 10_000,
  onInvalidation,
}: RealtimeOptions<T>) {
  const [data, setData] = useState<T>();
  const [transport, setTransport] = useState<'socket' | 'rest'>('rest');
  const [stale, setStale] = useState(true);
  const [snapshotFailed, setSnapshotFailed] = useState(false);
  useEffect(() => {
    setData(undefined);
    setTransport('rest');
    setStale(true);
    setSnapshotFailed(false);
    if (!enabled) return;
    const scope = { resource, collectionId };
    const attempts = Number.isInteger(reconnectAttempts)
      ? Math.max(1, Math.min(5, reconnectAttempts))
      : 5;
    const interval = Number.isFinite(pollMs)
      ? Math.max(5000, Math.min(60_000, pollMs))
      : 10_000;
    const socket = io(origin.replace(/\/$/, '') + '/realtime', {
      transports: ['websocket', 'polling'],
      tryAllTransports: true,
      autoConnect: false,
      forceNew: true,
      reconnectionAttempts: attempts,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 8000,
      randomizationFactor: 0.5,
      timeout: 5000,
      auth: (done) => {
        void sharedAccessToken(accessToken).then(
          (token) => done({ token }),
          () => done({}),
        );
      },
    });
    let running = true;
    let synced = false;
    let generation = 0;
    let connection = 0;
    let inFlight: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let disconnectRetries = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const schedule = (ms: number) => {
      clearTimeout(timer);
      if (running && !document.hidden)
        timer = setTimeout(() => void fetchSnapshot(), ms);
    };
    const invalidate = () => {
      generation++;
      setStale(true);
      if (!inFlight) schedule(100);
    };
    async function fetchSnapshot() {
      if (!running || inFlight || document.hidden) return;
      const version = generation;
      const abort = new AbortController();
      inFlight = abort;
      const deadline = setTimeout(() => abort.abort(), 8000);
      let retry = false;
      try {
        const token = await sharedAccessToken(accessToken);
        if (abort.signal.aborted) return;
        const value = await snapshot(token, abort.signal);
        if (running && !abort.signal.aborted && version === generation) {
          setData(value);
          setSnapshotFailed(false);
          setStale(false);
        }
      } catch {
        if (running && !abort.signal.aborted) {
          setSnapshotFailed(true);
          setData(undefined);
          setStale(true);
          retry = true;
        }
      } finally {
        clearTimeout(deadline);
        inFlight = undefined;
        if (version !== generation) schedule(100);
        else if (!synced || retry || abort.signal.aborted) schedule(interval);
      }
    }
    const fallback = () => {
      connection++;
      synced = false;
      setTransport('rest');
      invalidate();
    };
    socket.on('connect', () => {
      const id = ++connection;
      socket
        .timeout(3000)
        .emit(
          'control',
          { action: 'subscribe', scope },
          (error: Error | null, reply?: { ok?: boolean }) => {
            if (!running || connection !== id || !socket.connected) return;
            if (error || !reply?.ok) {
              fallback();
              return;
            }
            synced = true;
            disconnectRetries = 0;
            setTransport('socket');
            invalidate();
          },
        );
    });
    const reconnectAfterDenial = () => {
      if (socket.active || disconnectRetries >= attempts) return;
      clearTimeout(retryTimer);
      const delay =
        Math.min(8000, 1000 * 2 ** disconnectRetries++) *
        (0.75 + Math.random() * 0.5);
      retryTimer = setTimeout(() => {
        if (running && !document.hidden) socket.connect();
      }, delay);
    };
    socket.on('disconnect', (reason) => {
      fallback();
      if (reason === 'io server disconnect') reconnectAfterDenial();
    });
    socket.on('connect_error', () => {
      fallback();
      reconnectAfterDenial();
    });
    socket.on('resync_required', invalidate);
    socket.on('change', (event: unknown) => {
      if (!event || typeof event !== 'object') return;
      const candidate = event as Record<string, unknown>;
      if (
        candidate.schemaVersion === 1 &&
        candidate.type === 'resource.invalidated' &&
        candidate.collectionId === collectionId &&
        candidate.resource === resource
      ) {
        onInvalidation?.(candidate);
        invalidate();
      }
    });
    const visible = () => {
      if (document.hidden) {
        clearTimeout(timer);
        inFlight?.abort();
        return;
      }
      invalidate();
    };
    const online = () => {
      disconnectRetries = 0;
      if (!socket.connected) socket.connect();
      invalidate();
    };
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('online', online);
    socket.connect();
    schedule(0);
    return () => {
      running = false;
      clearTimeout(timer);
      clearTimeout(retryTimer);
      inFlight?.abort();
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener('online', online);
      socket.removeAllListeners();
      socket.disconnect();
    };
  }, [
    origin,
    resource,
    collectionId,
    accessToken,
    snapshot,
    enabled,
    reconnectAttempts,
    pollMs,
    onInvalidation,
  ]);
  return { data, transport, stale, snapshotFailed };
}
