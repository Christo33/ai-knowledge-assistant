import { useCallback, useState } from 'react';
import Button from '@mui/material/Button';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import { object, realtimeOrigin, rows, text } from '../api';
import { useRealtimeResource } from '../realtime';
import {
  Feedback,
  Fields,
  Heading,
  Panel,
  useLoad,
  type ViewProps,
} from '../ui';

export default function Monitoring({
  session,
  collectionId,
  role,
  platformAdmin,
}: ViewProps) {
  const [offset, setOffset] = useState(0),
    [revision, setRevision] = useState(0),
    [scoped, setScoped] = useState(false);
  const [loaded, setLoaded] = useState(true);
  const operations = useLoad(
    useCallback(
      (signal) =>
        platformAdmin && loaded
          ? session.api('/monitoring/operations', object, { signal })
          : Promise.resolve(null),
      [session, platformAdmin, loaded],
    ),
  );
  const budgetPath =
    collectionId && role === 'admin'
      ? '/monitoring/collections/' + collectionId + '/budgets'
      : platformAdmin
        ? '/monitoring/budgets'
        : '';
  const globalBudget = useLoad(
    useCallback(
      (signal) =>
        budgetPath === '/monitoring/budgets'
          ? session.api(budgetPath, object, { signal })
          : Promise.resolve(null),
      [session, budgetPath],
    ),
  );
  const budgets = useRealtimeResource({
    origin: realtimeOrigin,
    scope: { resource: 'budget', collectionId },
    accessToken: session.getToken,
    enabled: budgetPath.includes('/collections/'),
    snapshot: useCallback(
      (_token: string, signal: AbortSignal) => {
        void revision;
        return session.api(budgetPath, object, { signal });
      },
      [session, budgetPath, revision],
    ),
    pollMs: 30000,
  });
  const usagePath =
    scoped && role === 'admin'
      ? '/monitoring/collections/' + collectionId + '/usage'
      : '/monitoring/usage';
  const usage = useLoad(
    useCallback(
      (signal) =>
        session.api(usagePath + '?days=7&offset=' + offset, object, { signal }),
      [session, usagePath, offset],
    ),
  );
  const process = operations.data?.process
    ? object(operations.data.process)
    : null;
  const table = operations.data?.operations
    ? Object.entries(object(operations.data.operations)).slice(0, 30)
    : [];
  const budget = budgetPath.includes('/collections/')
    ? budgets.data
    : globalBudget.data;
  return (
    <Stack gap={2.5}>
      <Heading
        title="Monitoring"
        description="Authorized operational metrics, provider usage and budget records."
      />
      {platformAdmin && (
        <Panel
          title="API process"
          action={
            <Button
              onClick={() => {
                setLoaded(true);
                operations.reload();
              }}
            >
              Refresh
            </Button>
          }
        >
          <Stack gap={2}>
            <Typography color="text.secondary">
              Process measurements only. Counters reset when the API restarts.
            </Typography>
            <Feedback error={operations.error} pending={operations.pending} />
            {process && (
              <Fields
                item={process}
                keys={[
                  'rss',
                  'heapUsed',
                  'heapTotal',
                  'external',
                  'cpuUserUs',
                  'cpuSystemUs',
                  'eventLoopMeanMs',
                  'eventLoopMaxMs',
                  'uptimeSeconds',
                ]}
              />
            )}
            {!!table.length && (
              <Stack gap={1}>
                {table.map(([key, value]) => (
                  <Panel key={key} title={key}>
                    <Fields
                      item={object(value)}
                      keys={['count', 'errors', 'active', 'durationMs']}
                    />
                  </Panel>
                ))}
              </Stack>
            )}
          </Stack>
        </Panel>
      )}
      <Panel
        title="Provider usage · last 7 days"
        action={<Button onClick={usage.reload}>Refresh</Button>}
      >
        <Stack gap={1.5}>
          {role === 'admin' && (
            <Button
              onClick={() => {
                setScoped((v) => !v);
                setOffset(0);
              }}
            >
              {scoped ? 'Show my usage' : 'Show collection usage'}
            </Button>
          )}
          <Typography color="text.secondary">
            {scoped ? 'Collection usage' : 'Your usage'} · Verified billing
            unavailable · Amounts in USD
          </Typography>
          <Feedback error={usage.error} pending={usage.pending} />
          {usage.data &&
            Array.isArray(usage.data.rows) &&
            rows(usage.data.rows).length === 0 && (
              <Typography>No usage records in this range.</Typography>
            )}
          {usage.data &&
            Array.isArray(usage.data.rows) &&
            rows(usage.data.rows).map((row, i) => (
              <Panel
                key={text(row.id, String(i))}
                title={
                  text(row.provider) + ' · ' + text(row.model, 'Model unknown')
                }
              >
                <Fields
                  item={row}
                  keys={[
                    'status',
                    'createdAt',
                    'inputTokens',
                    'outputTokens',
                    'totalTokens',
                    'cachedTokens',
                    'reasoningTokens',
                    'priceId',
                    'reservedCost',
                    'estimatedCost',
                    'uncertainCost',
                  ]}
                />
              </Panel>
            ))}
          <Stack direction="row" gap={1}>
            <Button
              disabled={!offset}
              onClick={() => setOffset((o) => Math.max(o - 50, 0))}
            >
              Previous
            </Button>
            <Button
              disabled={typeof usage.data?.nextOffset !== 'number'}
              onClick={() => setOffset(Number(usage.data?.nextOffset))}
            >
              Next
            </Button>
          </Stack>
        </Stack>
      </Panel>
      {budgetPath && (
        <Panel
          title="Budget policies"
          action={
            <Button
              onClick={() => {
                setRevision((n) => n + 1);
                globalBudget.reload();
              }}
            >
              Refresh
            </Button>
          }
        >
          <Stack gap={1.5}>
            <Typography color="text.secondary">
              USD estimates, UTC windows. Monetary enforcement covers supported
              verified pricing only. Verified billing is unavailable.
            </Typography>
            <Feedback error={globalBudget.error} />
            {budget &&
              Array.isArray(budget.policies) &&
              budget.policies.length === 0 && (
                <Typography>
                  No budget policies configured for this scope.
                </Typography>
              )}
            {!budget && (
              <Typography>
                Waiting for the authorized budget snapshot.
              </Typography>
            )}
            {budget &&
              Array.isArray(budget.policies) &&
              rows(budget.policies).map((row, i) => (
                <Panel key={i} title={text(row.period)}>
                  <Fields
                    item={row}
                    keys={[
                      'startsAt',
                      'limit',
                      'reserved',
                      'estimatedConsumed',
                      'uncertain',
                      'unknownCount',
                    ]}
                  />
                </Panel>
              ))}
            {budget &&
              Array.isArray(budget.warnings) &&
              rows(budget.warnings).map((row, i) => (
                <Typography key={i} variant="body2">
                  {text(row.createdAt)} · {text(row.period)} ·{' '}
                  {text(row.threshold)}% warning
                </Typography>
              ))}
          </Stack>
        </Panel>
      )}
    </Stack>
  );
}
