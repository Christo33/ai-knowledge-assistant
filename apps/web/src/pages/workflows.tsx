import { useCallback, useState } from 'react';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import MenuItem from '@mui/material/MenuItem';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import { object, realtimeOrigin, rows, text, type ObjectData } from '../api';
import { useRealtimeResource } from '../realtime';
import {
  Evidence,
  Feedback,
  Heading,
  Label,
  Panel,
  submit,
  useAction,
  type ViewProps,
} from '../ui';

export default function Workflows({ session, collectionId }: ViewProps) {
  const [mode, setMode] = useState('knowledge'),
    [question, setQuestion] = useState('');
  const [left, setLeft] = useState(''),
    [right, setRight] = useState(''),
    [operation, setOperation] = useState('multiply');
  const [result, setResult] = useState<ObjectData>();
  const [phases, setPhases] = useState<string[]>([]);
  const onInvalidation = useCallback((event: Readonly<ObjectData>) => {
    const phase = event.phase;
    if (
      typeof phase === 'string' &&
      [
        'started',
        'route',
        'knowledge',
        'research',
        'action',
        'finish',
        'finished',
      ].includes(phase)
    )
      setPhases((previous) => [...previous, phase].slice(-12));
  }, []);
  const action = useAction();
  // Standalone workflow output comes from its POST response. The workflow
  // invalidation stream has no durable REST snapshot or replay to fetch.
  const executionSnapshot = useCallback(async () => null, []);
  const updates = useRealtimeResource({
    origin: realtimeOrigin,
    scope: { resource: 'workflow', collectionId },
    accessToken: session.getToken,
    snapshot: executionSnapshot,
    onInvalidation,
  });
  const valid =
    mode === 'knowledge'
      ? !!question.trim()
      : left.trim() !== '' &&
        right.trim() !== '' &&
        Number.isFinite(Number(left)) &&
        Number.isFinite(Number(right));
  return (
    <Stack gap={2.5}>
      <Heading
        title="Workflows"
        description="Run explicit LangGraph operations against the selected collection."
      />
      <Panel
        title="New execution"
        action={
          <Label
            value={
              updates.transport === 'socket'
                ? 'transient updates'
                : 'REST response'
            }
          />
        }
      >
        <Stack
          component="form"
          gap={2}
          onSubmit={submit(action, async (signal) => {
            setResult(undefined);
            setPhases([]);
            const body =
              mode === 'knowledge'
                ? { collectionId, question, workflow: 'knowledge' }
                : {
                    collectionId,
                    question: 'Calculate the supplied numbers',
                    workflow: 'action',
                    action: {
                      name: 'calculate',
                      arguments: {
                        operation,
                        left: Number(left),
                        right: Number(right),
                      },
                    },
                  };
            setResult(
              await session.api('/workflows/run', object, {
                method: 'POST',
                body,
                signal,
                timeoutMs: 65000,
              }),
            );
          })}
        >
          <TextField
            select
            label="Workflow"
            value={mode}
            onChange={(e) => setMode(e.target.value)}
            disabled={action.busy}
          >
            <MenuItem value="knowledge">Local knowledge retrieval</MenuItem>
            <MenuItem value="calculator">Calculator</MenuItem>
          </TextField>
          {mode === 'knowledge' ? (
            <TextField
              label="Question"
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              inputProps={{ maxLength: 500 }}
            />
          ) : (
            <Stack direction={{ xs: 'column', sm: 'row' }} gap={1}>
              <TextField
                label="First number"
                type="number"
                value={left}
                onChange={(e) => setLeft(e.target.value)}
              />
              <TextField
                select
                label="Operation"
                value={operation}
                onChange={(e) => setOperation(e.target.value)}
                sx={{ minWidth: 130 }}
              >
                {['add', 'subtract', 'multiply', 'divide'].map((item) => (
                  <MenuItem key={item} value={item}>
                    {item}
                  </MenuItem>
                ))}
              </TextField>
              <TextField
                label="Second number"
                type="number"
                value={right}
                onChange={(e) => setRight(e.target.value)}
              />
            </Stack>
          )}
          <Button
            type="submit"
            variant="contained"
            disabled={!valid || action.busy}
          >
            Run workflow
          </Button>
          <Feedback error={action.error} pending={action.busy} />
          {phases.length > 0 && (
            <Typography role="status" color="text.secondary">
              Transient phases: {phases.join(' → ')}
            </Typography>
          )}
        </Stack>
      </Panel>
      {result && (
        <Panel
          title="Execution result"
          action={<Label value={result.status} />}
        >
          <Stack gap={1.5}>
            <Typography color="text.secondary">
              Intent {text(result.intent)} · Routing {text(result.routing)}
            </Typography>
            {Array.isArray(result.results) &&
              rows(result.results).map((row, i) => (
                <Panel
                  key={i}
                  title={text(row.phase) + ' · ' + text(row.operation)}
                  action={<Label value={row.status} />}
                >
                  {typeof row.code === 'string' && (
                    <Typography color="text.secondary">
                      {text(row.code)}
                    </Typography>
                  )}
                  <Evidence items={row.sources} />
                </Panel>
              ))}
            <Typography variant="caption" color="text.secondary">
              This standalone execution is transient. Use a conversation to save
              and resume local knowledge work.
            </Typography>
          </Stack>
        </Panel>
      )}
      <Alert severity="info">
        Automatic planning and hosted web research are blocked pending provider
        activation and verification.
      </Alert>
    </Stack>
  );
}
