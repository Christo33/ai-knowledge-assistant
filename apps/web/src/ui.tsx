import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import {
  errorMessage,
  externalUrl,
  object,
  text,
  type ObjectData,
} from './api';
import type { Session } from './session';

export interface ViewProps {
  session: Session;
  collectionId: string;
  role: string;
  platformAdmin: boolean;
  userId: string;
  reloadCollections: () => void;
}
export function useAction() {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const controller = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      controller.current?.abort();
      controller.current = null;
    },
    [],
  );
  const run = useCallback(
    async (action: (signal: AbortSignal) => Promise<void>) => {
      if (controller.current) return;
      const current = new AbortController();
      controller.current = current;
      setBusy(true);
      setError('');
      try {
        await action(current.signal);
      } catch (e) {
        if (!current.signal.aborted) setError(errorMessage(e));
      } finally {
        if (controller.current === current) {
          controller.current = null;
          setBusy(false);
        }
      }
    },
    [],
  );
  return { busy, error, run };
}
export function useLoad<T>(load: (signal: AbortSignal) => Promise<T>) {
  const [data, setData] = useState<T>(),
    [error, setError] = useState(''),
    [pending, setPending] = useState(true);
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => setRevision((n) => n + 1), []);
  useEffect(() => {
    const stop = new AbortController();
    setPending(true);
    setData(undefined);
    setError('');
    void load(stop.signal)
      .then(
        (value) => {
          if (!stop.signal.aborted) setData(value);
        },
        (e) => {
          if (!stop.signal.aborted) setError(errorMessage(e));
        },
      )
      .finally(() => {
        if (!stop.signal.aborted) setPending(false);
      });
    return () => stop.abort();
  }, [load, revision]);
  return { data, error, pending, reload };
}
export function submit(
  actionState: ReturnType<typeof useAction>,
  action: (signal: AbortSignal) => Promise<void>,
) {
  return (event: FormEvent) => {
    event.preventDefault();
    void actionState.run(action);
  };
}
export function Heading({
  title,
  description,
}: {
  title: string;
  description?: string;
}) {
  return (
    <Box>
      <Typography variant="h4" component="h1">
        {title}
      </Typography>
      {description && (
        <Typography color="text.secondary" sx={{ mt: 0.7 }}>
          {description}
        </Typography>
      )}
    </Box>
  );
}
export function Panel({
  title,
  children,
  action,
}: {
  title?: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <Paper variant="outlined" sx={{ p: { xs: 2, sm: 2.5 }, minWidth: 0 }}>
      {title && (
        <Stack
          direction="row"
          alignItems="center"
          justifyContent="space-between"
          gap={1}
          sx={{ mb: 2 }}
        >
          <Typography variant="h6" component="h2">
            {title}
          </Typography>
          {action}
        </Stack>
      )}
      {children}
    </Paper>
  );
}
export function Feedback({
  error,
  pending,
  retry,
}: {
  error?: string;
  pending?: boolean;
  retry?: () => void;
}) {
  if (error)
    return (
      <Alert
        severity="warning"
        action={retry && <Button onClick={retry}>Retry</Button>}
      >
        {error}
      </Alert>
    );
  return pending ? (
    <Stack direction="row" gap={1} alignItems="center" role="status">
      <CircularProgress size={17} /> Loading…
    </Stack>
  ) : null;
}
export function Label({ value }: { value: unknown }) {
  const label = text(value, 'unknown').toLowerCase();
  const color = ['completed', 'succeeded', 'pass'].includes(label)
    ? 'success'
    : ['failed', 'fail', 'rejected'].includes(label)
      ? 'error'
      : ['blocked', 'pending', 'running', 'interrupted'].includes(label)
        ? 'warning'
        : 'default';
  return (
    <Chip
      size="small"
      color={color}
      label={label.replaceAll('_', ' ')}
      sx={{ maxWidth: '100%' }}
    />
  );
}
export function SafeText({ value }: { value: unknown }) {
  return (
    <Typography
      component="div"
      sx={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
    >
      {text(value)}
    </Typography>
  );
}
export function Evidence({ items }: { items: unknown }) {
  if (!Array.isArray(items) || !items.length)
    return (
      <Typography color="text.secondary">No references returned.</Typography>
    );
  return (
    <Stack gap={1.1}>
      {items.slice(0, 20).map((item, i) => {
        const row = object(item),
          cite =
            row.citation && typeof row.citation === 'object'
              ? object(row.citation)
              : row;
        const url = externalUrl(cite.url);
        return (
          <Paper
            key={i}
            variant="outlined"
            sx={{ p: 1.25, overflowWrap: 'anywhere' }}
          >
            <Typography variant="subtitle2">
              {text(
                cite.filename ??
                  cite.title ??
                  cite.number ??
                  cite.documentId ??
                  cite.kind,
                'Reference ' + (i + 1),
              )}
            </Typography>
            {cite.chunkIndex !== undefined && (
              <Typography variant="caption">
                Chunk {text(cite.chunkIndex)}
              </Typography>
            )}
            {cite.page !== undefined && cite.page !== null && (
              <Typography variant="caption">
                {' '}
                · Page {text(cite.page)}
              </Typography>
            )}
            {url && (
              <a href={url} target="_blank" rel="noopener noreferrer">
                Open external source
              </a>
            )}
            {cite.result !== undefined && <SafeText value={cite.result} />}
            {(row.excerpt ?? row.content ?? cite.excerpt) !== undefined && (
              <SafeText value={row.excerpt ?? row.content ?? cite.excerpt} />
            )}
            {[cite.status, cite.priority]
              .filter((x) => typeof x === 'string')
              .map((x, j) => (
                <Label key={j} value={x} />
              ))}
          </Paper>
        );
      })}
    </Stack>
  );
}
export function Fields({
  item,
  keys,
}: {
  item: ObjectData;
  keys: readonly string[];
}) {
  return (
    <Box
      component="dl"
      sx={{
        display: 'grid',
        gridTemplateColumns: 'minmax(0,1fr) minmax(0,1fr)',
        gap: 1,
        m: 0,
        overflowWrap: 'anywhere',
      }}
    >
      {keys.map((key) => (
        <Box key={key} sx={{ display: 'contents' }}>
          <Typography component="dt" color="text.secondary">
            {key.replace(/([a-z])([A-Z])/gu, '$1 $2')}
          </Typography>
          <Typography component="dd" sx={{ m: 0 }}>
            {text(item[key], 'Unknown')}
          </Typography>
        </Box>
      ))}
    </Box>
  );
}
