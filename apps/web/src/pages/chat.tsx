import { useConversations, ConversationPicker } from '../conversations';
import { useCallback, useState } from 'react';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import Checkbox from '@mui/material/Checkbox';
import FormControlLabel from '@mui/material/FormControlLabel';
import MenuItem from '@mui/material/MenuItem';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import {
  apiBase,
  noContent,
  object,
  rows,
  text,
  validId,
  type ObjectData,
} from '../api';
import { useExecutionStream } from '../streaming';
import {
  Evidence,
  Feedback,
  Heading,
  Label,
  Panel,
  SafeText,
  submit,
  useAction,
  useLoad,
  type ViewProps,
} from '../ui';

const empty: ObjectData[] = [];
function History({
  session,
  collectionId,
  id,
  onDelete,
}: {
  session: ViewProps['session'];
  collectionId: string;
  id: string;
  onDelete: () => void;
}) {
  const [before, setBefore] = useState(''),
    [question, setQuestion] = useState(''),
    [execution, setExecution] = useState<ObjectData>();
  const headers = useCallback(
    async () => ({
      'X-Memory-Session': await session.memoryToken(collectionId),
    }),
    [session, collectionId],
  );
  const load = useCallback(
    async (signal: AbortSignal) =>
      session.api(
        '/memory/conversations/' +
          id +
          '/messages' +
          (before ? '?before=' + encodeURIComponent(before) : ''),
        object,
        { signal, headers: await headers() },
      ),
    [session, id, before, headers],
  );
  const history = useLoad(load),
    action = useAction();
  const messages =
    history.data && Array.isArray(history.data.messages)
      ? rows(history.data.messages)
      : empty;
  return (
    <Stack gap={2}>
      <Feedback
        error={history.error || action.error}
        pending={history.pending}
        retry={history.error ? history.reload : undefined}
      />
      {history.data && !messages.length && (
        <Typography color="text.secondary">No saved messages.</Typography>
      )}
      {[...messages].reverse().map((row, i) => (
        <Panel key={text(row.seq, String(i))} title={text(row.role)}>
          <SafeText
            value={
              typeof row.content === 'string'
                ? row.content
                : JSON.stringify(row.content)
            }
          />
        </Panel>
      ))}
      <Stack direction="row" flexWrap="wrap" gap={1}>
        <Button disabled={!before} onClick={() => setBefore('')}>
          Latest messages
        </Button>
        <Button
          disabled={typeof history.data?.nextBefore !== 'string'}
          onClick={() => setBefore(text(history.data?.nextBefore, ''))}
        >
          Older messages
        </Button>
        <Button
          color="error"
          disabled={action.busy}
          onClick={() => {
            if (window.confirm('Delete this conversation and its history?'))
              void action.run(async (signal) => {
                await session.api('/memory/conversations/' + id, noContent, {
                  method: 'DELETE',
                  headers: await headers(),
                  signal,
                });
                onDelete();
              });
          }}
        >
          Delete conversation
        </Button>
      </Stack>
      <Stack
        component="form"
        gap={1}
        onSubmit={submit(action, async (signal) => {
          const result = await session.api(
            '/memory/conversations/' + id + '/executions',
            object,
            {
              method: 'POST',
              headers: await headers(),
              signal,
              timeoutMs: 65000,
              body: {
                idempotencyKey: crypto.randomUUID(),
                workflow: { question, workflow: 'knowledge' },
              },
            },
          );
          setExecution(result);
          setQuestion('');
          setBefore('');
          history.reload();
        })}
      >
        <TextField
          label="Search in this conversation"
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          slotProps={{ htmlInput: { maxLength: 500 } }}
        />
        <Button
          type="submit"
          variant="contained"
          disabled={!question.trim() || action.busy}
        >
          Run and save to conversation
        </Button>
      </Stack>
      {execution && (
        <Stack gap={1}>
          <Stack direction="row" gap={1} alignItems="center">
            <Typography>Saved execution</Typography>
            <Label value={execution.status} />
          </Stack>
          {validId(execution.id) &&
            ![
              'completed',
              'failed',
              'cancelled',
              'blocked',
              'partial',
            ].includes(text(execution.status)) && (
              <Button
                disabled={action.busy}
                onClick={() =>
                  void action.run(async (signal) => {
                    const result = await session.api(
                      '/memory/conversations/' +
                        id +
                        '/executions/' +
                        execution.id,
                      object,
                      { headers: await headers(), signal },
                    );
                    setExecution(result);
                  })
                }
              >
                Refresh execution status
              </Button>
            )}
          {validId(execution.id) && execution.status === 'interrupted' && (
            <Button
              disabled={action.busy}
              onClick={() =>
                void action.run(async (signal) => {
                  const result = await session.api(
                    '/memory/conversations/' +
                      id +
                      '/executions/' +
                      execution.id +
                      '/resume',
                    object,
                    {
                      method: 'POST',
                      headers: await headers(),
                      signal,
                      timeoutMs: 65000,
                    },
                  );
                  setExecution(result);
                  history.reload();
                })
              }
            >
              Resume saved local execution
            </Button>
          )}
          {!!execution.result && (
            <Evidence items={object(execution.result).evidence} />
          )}
        </Stack>
      )}
    </Stack>
  );
}

export default function Chat({ session, collectionId }: ViewProps) {
  const [query, setQuery] = useState(''),
    [mode, setMode] = useState('keyword'),
    [provider, setProvider] = useState<'gemini' | 'groq'>('gemini'),
    [allow, setAllow] = useState(false);
  const [result, setResult] = useState<ObjectData>();
  const action = useAction(),
    conversationAction = useAction();
  const stream = useExecutionStream({
    apiBase,
    collectionId,
    accessToken: session.getToken,
  });
  const conversations = useConversations(session, collectionId);
  const streamBusy =
    stream.state.status === 'opening' || stream.state.status === 'running';
  return (
    <Stack gap={2.5}>
      <Heading
        title="Chat"
        description="Search collection evidence or run an authorized model request."
      />
      <Panel title="New request">
        <Stack
          component="form"
          gap={2}
          onSubmit={submit(action, async (signal) => {
            setResult(undefined);
            if (mode === 'stream' || mode === 'generate') {
              await stream.start(
                mode === 'stream'
                  ? { mode: 'keyword', query }
                  : { mode: 'generation', provider, prompt: query },
                allow,
              );
            } else {
              const output = await session.api(
                mode === 'rag' ? '/rag/ask' : '/retrieval/search',
                object,
                {
                  method: 'POST',
                  signal,
                  timeoutMs: 65000,
                  headers:
                    allow && mode === 'rag'
                      ? { 'X-Allow-Collection-Inference': 'true' }
                      : undefined,
                  body:
                    mode === 'rag'
                      ? {
                          collectionId,
                          provider,
                          question: query,
                          mode: 'keyword',
                        }
                      : { collectionId, query, mode: 'keyword', topK: 5 },
                },
              );
              setResult(output);
            }
          })}
        >
          <TextField
            select
            label="Mode"
            value={mode}
            onChange={(e) => {
              setMode(e.target.value);
              setResult(undefined);
              setAllow(false);
            }}
            disabled={action.busy}
          >
            <MenuItem value="keyword">Keyword retrieval</MenuItem>
            <MenuItem value="stream">Keyword retrieval · SSE</MenuItem>
            <MenuItem value="rag">Grounded answer · provider required</MenuItem>
            <MenuItem value="generate">
              General answer · provider required
            </MenuItem>
          </TextField>
          {(mode === 'rag' || mode === 'generate') && (
            <>
              <Alert severity="info">
                Hosted requests require a configured provider and an authorized
                collection policy. Model output is buffered and validated before
                display.
              </Alert>
              <TextField
                select
                label="Provider"
                value={provider}
                onChange={(e) =>
                  setProvider(e.target.value === 'groq' ? 'groq' : 'gemini')
                }
              >
                <MenuItem value="gemini">Gemini</MenuItem>
                <MenuItem value="groq">Groq</MenuItem>
              </TextField>
              <FormControlLabel
                control={
                  <Checkbox
                    checked={allow}
                    onChange={(e) => setAllow(e.target.checked)}
                  />
                }
                label="Authorize sending this request to the selected provider"
              />
            </>
          )}
          <TextField
            label="Question or search terms"
            placeholder="Find information in this collection"
            multiline
            minRows={3}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            slotProps={{ htmlInput: { maxLength: 500 } }}
          />
          <Stack direction="row" gap={1}>
            <Button
              type="submit"
              variant="contained"
              disabled={
                action.busy ||
                !query.trim() ||
                ((mode === 'rag' || mode === 'generate') && !allow)
              }
            >
              {mode === 'keyword' || mode === 'stream'
                ? 'Search'
                : 'Request answer'}
            </Button>
            {streamBusy && (
              <Button onClick={() => void stream.cancel()}>
                Cancel stream
              </Button>
            )}
          </Stack>
          <Feedback error={action.error} pending={action.busy} />
        </Stack>
      </Panel>
      {result && (
        <Panel
          title={mode === 'rag' ? 'Grounded response' : 'Retrieved references'}
        >
          {mode === 'rag' && (
            <>
              <Label value={result.status} />
              <SafeText value={result.answer ?? result.reason} />
            </>
          )}
          <Evidence items={mode === 'rag' ? result.citations : result.hits} />
        </Panel>
      )}
      {(mode === 'stream' || mode === 'generate') &&
        stream.state.status !== 'idle' && (
          <Panel title="Stream execution">
            <Stack gap={1}>
              <Label value={stream.state.status} />
              {stream.state.status === 'unavailable' && (
                <Alert severity="info">
                  This request was unavailable. Check stream activation,
                  provider authorization, or the current session.
                </Alert>
              )}
              {stream.state.result?.mode === 'keyword' && (
                <Evidence items={stream.state.result.sources} />
              )}
              {stream.state.result?.mode === 'generation' && (
                <>
                  <Typography variant="subtitle2">Generated answer</Typography>
                  <SafeText value={stream.state.result.output.answer} />
                  {stream.state.result.output.limitations.map((line, i) => (
                    <SafeText key={i} value={line} />
                  ))}
                </>
              )}
              {stream.state.key &&
                !['completed', 'cancelled', 'failed', 'interrupted'].includes(
                  stream.state.status,
                ) && (
                  <Button onClick={() => void stream.refreshStatus()}>
                    Recover status
                  </Button>
                )}
            </Stack>
          </Panel>
        )}
      <Panel title="Conversations">
        <Stack gap={2}>
          <ConversationPicker state={conversations} />
          <Feedback error={conversationAction.error} />
          {conversations.opened && (
            <Button
              variant="outlined"
              disabled={conversationAction.busy}
              onClick={() =>
                void conversationAction.run(async (signal) => {
                  const row = await session.api(
                    '/memory/conversations',
                    object,
                    {
                      method: 'POST',
                      headers: await conversations.headers(),
                      signal,
                      body: {},
                    },
                  );
                  if (validId(row.id)) {
                    conversations.setOffset(0);
                    conversations.setSelection(row.id);
                    conversations.list.reload();
                  }
                })
              }
            >
              New conversation
            </Button>
          )}
          {conversations.conversationId && (
            <History
              key={conversations.conversationId}
              session={session}
              collectionId={collectionId}
              id={conversations.conversationId}
              onDelete={() => {
                conversations.setSelection('');
                conversations.list.reload();
              }}
            />
          )}
        </Stack>
      </Panel>
    </Stack>
  );
}
