import { useCallback, useState } from 'react';
import Button from '@mui/material/Button';
import MenuItem from '@mui/material/MenuItem';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import { object, realtimeOrigin, rows, text, validId } from '../api';
import { useRealtimeResource } from '../realtime';
import {
  Feedback,
  Fields,
  Heading,
  Label,
  Panel,
  useLoad,
  type ViewProps,
} from '../ui';

export default function Evaluation({ session, collectionId }: ViewProps) {
  const [picked, setPicked] = useState(''),
    [revision, setRevision] = useState(0);
  const path = '/evaluations/' + collectionId;
  const datasets = useLoad(
    useCallback(
      (signal) => session.api(path + '/datasets', rows, { signal }),
      [session, path],
    ),
  );
  const runList = useRealtimeResource({
    origin: realtimeOrigin,
    scope: { resource: 'evaluation', collectionId },
    accessToken: session.getToken,
    snapshot: useCallback(
      (_token: string, signal: AbortSignal) => {
        void revision;
        return session.api(path + '/runs', rows, { signal });
      },
      [session, path, revision],
    ),
  });
  const chosen =
    runList.data?.some((row) => row.id === picked) && validId(picked)
      ? picked
      : '';
  const report = useRealtimeResource({
    origin: realtimeOrigin,
    scope: { resource: 'evaluation', collectionId },
    accessToken: session.getToken,
    enabled: !!chosen,
    snapshot: useCallback(
      (_token: string, signal: AbortSignal) => {
        void revision;
        return session.api(path + '/runs/' + chosen + '/report', object, {
          signal,
        });
      },
      [session, path, chosen, revision],
    ),
  });
  const metrics = report.data?.metrics ? object(report.data.metrics) : null;
  const document = metrics?.document ? object(metrics.document) : null;
  const at5 =
    document?.scores && object(document.scores)['5']
      ? object(object(document.scores)['5'])
      : null;
  const acceptance = report.data?.acceptance
    ? object(report.data.acceptance)
    : null;
  return (
    <Stack gap={2.5}>
      <Heading
        title="Evaluation"
        description="Persisted results for this evaluation collection."
      />
      <Panel title="Dataset versions">
        <Feedback
          error={datasets.error}
          pending={datasets.pending}
          retry={datasets.reload}
        />
        {datasets.data?.length === 0 && (
          <Typography>No datasets in this collection.</Typography>
        )}
        <Stack gap={1}>
          {datasets.data?.map((dataset, i) => (
            <Panel key={i} title={text(dataset.name)}>
              {Array.isArray(dataset.versions) &&
                rows(dataset.versions)
                  .slice(0, 12)
                  .map((version, j) => (
                    <Typography key={j} variant="body2">
                      Version {text(version.version)} ·{' '}
                      {text(version.digest).slice(0, 12)}
                    </Typography>
                  ))}
            </Panel>
          ))}
        </Stack>
      </Panel>
      <Panel
        title="My evaluation runs"
        action={
          <Button onClick={() => setRevision((n) => n + 1)}>Refresh</Button>
        }
      >
        <Stack gap={2}>
          {runList.data?.length ? (
            <TextField
              select
              label="Evaluation run"
              value={chosen}
              onChange={(e) => setPicked(e.target.value)}
            >
              <MenuItem value="">Select a run</MenuItem>
              {runList.data
                .filter((row) => validId(row.id))
                .map((row) => (
                  <MenuItem key={text(row.id)} value={text(row.id)}>
                    {text(row.mode)} · {text(row.status)} ·{' '}
                    {text(row.id).slice(0, 8)}
                  </MenuItem>
                ))}
            </TextField>
          ) : (
            <Typography>
              {runList.data
                ? 'No evaluation runs owned by this account.'
                : 'Waiting for an authorized run snapshot.'}
            </Typography>
          )}
          {chosen && !report.data && (
            <Typography>Waiting for the authorized report.</Typography>
          )}
          {report.data && (
            <>
              <Typography variant="subtitle2">
                Labels:{' '}
                {text(object(report.data.version).labelReview).replaceAll(
                  '_',
                  ' ',
                )}
              </Typography>
              {acceptance && (
                <Stack
                  direction="row"
                  gap={1}
                  flexWrap="wrap"
                  alignItems="center"
                >
                  <Typography>Local</Typography>
                  <Label value={acceptance.local} />
                  <Typography>Production</Typography>
                  <Label value={acceptance.production} />
                </Stack>
              )}
              {at5 && (
                <Panel title="Document retrieval at K=5">
                  <Fields
                    item={at5}
                    keys={['recall', 'precision', 'reciprocalRank', 'ndcg']}
                  />
                  {acceptance?.thresholds ? (
                    <Typography>
                      Precision target:{' '}
                      {text(object(acceptance.thresholds).precisionAt5)}
                    </Typography>
                  ) : null}
                </Panel>
              )}
              <Typography color="text.secondary">
                Structural excerpt checks and semantic grounding are separate
                measures.
              </Typography>
              {metrics?.structuralCitation &&
              typeof metrics.structuralCitation === 'object' ? (
                <Fields
                  item={object(metrics.structuralCitation)}
                  keys={['verifiedExcerpts']}
                />
              ) : null}
              {metrics && (
                <Fields
                  item={metrics}
                  keys={[
                    'semanticCitation',
                    'groundedness',
                    'generatedAbstention',
                    'nativeToolAccuracy',
                  ]}
                />
              )}
              {report.data.counts ? (
                <Fields
                  item={object(report.data.counts)}
                  keys={['executed', 'passed', 'failed', 'blocked', 'skipped']}
                />
              ) : null}
              <Stack gap={0.75}>
                {Array.isArray(report.data.outcomes) &&
                  rows(report.data.outcomes).map((item, i) => (
                    <Stack
                      key={i}
                      direction="row"
                      justifyContent="space-between"
                      alignItems="center"
                      gap={1}
                    >
                      <Typography variant="body2">
                        {text(item.caseId)}
                      </Typography>
                      <Label value={item.status} />
                    </Stack>
                  ))}
              </Stack>
            </>
          )}
        </Stack>
      </Panel>
    </Stack>
  );
}
