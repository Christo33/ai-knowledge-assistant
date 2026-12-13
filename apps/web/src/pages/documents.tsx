import { useCallback, useState } from 'react';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import { noContent, object, realtimeOrigin, rows, text, validId } from '../api';
import { useRealtimeResource } from '../realtime';
import {
  Feedback,
  Fields,
  Heading,
  Label,
  Panel,
  submit,
  useAction,
  useLoad,
  type ViewProps,
} from '../ui';

function CollectionEditor({
  session,
  collectionId,
  role,
  platformAdmin,
  reloadCollections,
}: ViewProps) {
  const [edit, setEdit] = useState(false);
  const editing = edit && collectionId && role === 'admin';
  const [name, setName] = useState(''),
    [description, setDescription] = useState('');
  const action = useAction();
  if (!platformAdmin && role !== 'admin') return null;
  return (
    <Panel title="Collection settings">
      <Stack
        component="form"
        gap={2}
        onSubmit={submit(action, async (signal) => {
          await session.api(
            editing ? '/collections/' + collectionId : '/collections',
            object,
            {
              method: editing ? 'PATCH' : 'POST',
              body: { name, description },
              signal,
            },
          );
          setEdit(false);
          setName('');
          setDescription('');
          reloadCollections();
        })}
      >
        <Stack direction="row" gap={1} flexWrap="wrap">
          {platformAdmin && (
            <Button
              variant={!edit ? 'contained' : 'outlined'}
              onClick={() => {
                setEdit(false);
                setName('');
                setDescription('');
              }}
            >
              Create collection
            </Button>
          )}
          {role === 'admin' && (
            <Button
              variant={edit ? 'contained' : 'outlined'}
              disabled={action.busy}
              onClick={() =>
                void action.run(async (signal) => {
                  const current = await session.api(
                    '/collections/' + collectionId,
                    object,
                    { signal },
                  );
                  setName(text(current.name, ''));
                  setDescription(text(current.description, ''));
                  setEdit(true);
                })
              }
            >
              Edit current collection
            </Button>
          )}
        </Stack>
        {(editing || platformAdmin) && (
          <>
            <TextField
              label="Collection name"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              slotProps={{ htmlInput: { maxLength: 100 } }}
            />
            <TextField
              label="Description"
              multiline
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              slotProps={{ htmlInput: { maxLength: 1000 } }}
            />
            <Button
              type="submit"
              variant="outlined"
              disabled={!name.trim() || action.busy}
            >
              {editing ? 'Save changes' : 'Create'}
            </Button>
            {!editing && (
              <Typography variant="caption">
                A platform administrator assigns an initial collection
                administrator through the existing membership API.
              </Typography>
            )}
          </>
        )}
        <Feedback error={action.error} />
      </Stack>
    </Panel>
  );
}

export default function Documents(props: ViewProps) {
  const { session, collectionId, role } = props;
  const [offset, setOffset] = useState(0),
    [file, setFile] = useState<File>(),
    [upload, setUpload] = useState('');
  const [revision, setRevision] = useState(0),
    [filter, setFilter] = useState('');
  const action = useAction();
  const editable = role === 'editor' || role === 'admin';
  const snapshot = useCallback(
    (_token: string, signal: AbortSignal) =>
      session.api(
        '/collections/' + collectionId + '/documents?limit=20&offset=' + offset,
        rows,
        { signal },
      ),
    [session, collectionId, offset, revision],
  );
  const embeddings = useCallback(
    (_token: string, signal: AbortSignal) =>
      session.api('/collections/' + collectionId + '/embedding-index', object, {
        signal,
      }),
    [session, collectionId],
  );
  const documents = useRealtimeResource({
    origin: realtimeOrigin,
    scope: { resource: 'document', collectionId },
    accessToken: session.getToken,
    snapshot,
    enabled: !!collectionId,
  });
  const index = useRealtimeResource({
    origin: realtimeOrigin,
    scope: { resource: 'embedding', collectionId },
    accessToken: session.getToken,
    snapshot: embeddings,
    enabled: !!collectionId,
  });
  const detail = useLoad(
    useCallback(
      async (signal) =>
        collectionId
          ? session.api('/collections/' + collectionId, object, { signal })
          : {},
      [session, collectionId],
    ),
  );
  const filtered = documents.data?.filter((row) =>
    text(row.filename, '').toLowerCase().includes(filter.toLowerCase()),
  );
  return (
    <Stack gap={2.5}>
      <Heading
        title="Knowledge"
        description="Manage collection documents and check ingestion and embedding state."
      />
      {collectionId && (
        <Panel
          title={text(
            detail.data ? object(detail.data).name : undefined,
            'Documents',
          )}
          action={
            <Label
              value={
                documents.transport === 'socket'
                  ? 'live updates'
                  : 'REST refresh'
              }
            />
          }
        >
          <Stack gap={2}>
            <Feedback
              error={action.error || detail.error}
              retry={detail.error ? detail.reload : undefined}
            />
            {editable && (
              <Stack
                component="form"
                gap={1}
                onSubmit={submit(action, async (signal) => {
                  if (
                    !file ||
                    !/\.(pdf|txt|md|markdown)$/iu.test(file.name) ||
                    file.size > 5 * 1024 * 1024
                  ) {
                    setUpload(
                      'Choose a PDF, TXT or Markdown file up to 5 MiB.',
                    );
                    return;
                  }
                  const form = new FormData();
                  form.append('file', file);
                  setUpload('Uploading…');
                  try {
                    await session.api(
                      '/collections/' + collectionId + '/documents',
                      object,
                      { method: 'POST', body: form, signal },
                    );
                    setUpload(
                      'Upload accepted. Processing status comes from the document record.',
                    );
                    setFile(undefined);
                    setOffset(0);
                    setRevision((n) => n + 1);
                  } catch (e) {
                    setUpload('Upload did not complete.');
                    throw e;
                  }
                })}
              >
                <label>
                  Upload PDF, TXT or Markdown (5 MiB max)
                  <input
                    aria-label="Document file"
                    type="file"
                    accept=".pdf,.txt,.md,.markdown"
                    onChange={(e) => setFile(e.target.files?.[0])}
                  />
                </label>
                <Button
                  type="submit"
                  variant="contained"
                  disabled={!file || action.busy}
                >
                  Upload document
                </Button>
                {upload && <Typography role="status">{upload}</Typography>}
              </Stack>
            )}
            <Stack direction={{ xs: 'column', sm: 'row' }} gap={1}>
              <TextField
                label="Filter this page by filename"
                size="small"
                fullWidth
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
              <Button onClick={() => setRevision((n) => n + 1)}>
                Refresh documents
              </Button>
            </Stack>
            {!documents.data && (
              <Alert severity="info">
                {documents.snapshotFailed
                  ? 'Snapshot unavailable. Refresh or check collection access.'
                  : 'Waiting for an authorized snapshot.'}
              </Alert>
            )}
            {filtered && !filtered.length && (
              <Typography color="text.secondary">
                {filter
                  ? 'No matching filenames on this page.'
                  : 'No documents on this page.'}
              </Typography>
            )}
            {filtered
              ?.filter((row) => validId(row.id))
              .map((row) => {
                const job =
                    row.job && typeof row.job === 'object'
                      ? object(row.job)
                      : {},
                  id = text(row.id);
                return (
                  <Panel
                    key={id}
                    title={text(row.filename)}
                    action={<Label value={job.status} />}
                  >
                    <Typography variant="body2" color="text.secondary">
                      {text(row.format)} · {text(row.sizeBytes)} bytes
                      {job.errorCode ? ' · ' + text(job.errorCode) : ''}
                    </Typography>
                    {editable && (
                      <Stack direction="row" gap={1}>
                        {job.status === 'FAILED' &&
                          typeof job.attempts === 'number' &&
                          job.attempts < 2 && (
                            <Button
                              disabled={action.busy}
                              onClick={() =>
                                void action.run(async (signal) => {
                                  await session.api(
                                    '/collections/' +
                                      collectionId +
                                      '/documents/' +
                                      id +
                                      '/retry',
                                    object,
                                    { method: 'POST', signal },
                                  );
                                  setRevision((n) => n + 1);
                                })
                              }
                            >
                              Retry processing
                            </Button>
                          )}
                        <Button
                          color="error"
                          disabled={action.busy || job.status === 'RUNNING'}
                          onClick={() => {
                            if (window.confirm('Delete this document?'))
                              void action.run(async (signal) => {
                                await session.api(
                                  '/collections/' +
                                    collectionId +
                                    '/documents/' +
                                    id,
                                  noContent,
                                  { method: 'DELETE', signal },
                                );
                                setRevision((n) => n + 1);
                              });
                          }}
                        >
                          Delete
                        </Button>
                      </Stack>
                    )}
                  </Panel>
                );
              })}
            <Stack direction="row" gap={1}>
              <Button
                disabled={!offset}
                onClick={() => setOffset((o) => o - 20)}
              >
                Previous page
              </Button>
              <Button
                disabled={(documents.data?.length ?? 0) < 20 || offset >= 10000}
                onClick={() => setOffset((o) => o + 20)}
              >
                Next page
              </Button>
            </Stack>
          </Stack>
        </Panel>
      )}
      {collectionId && (
        <Panel title="Embedding index">
          <Alert severity="info">
            Hosted embedding operation requires authorized provider activation.
            Local keyword retrieval can run independently.
          </Alert>
          {index.data?.settings && typeof index.data.settings === 'object' ? (
            <Fields
              item={object(index.data.settings)}
              keys={[
                'activeModelId',
                'targetModelId',
                'previousModelId',
                'similarityThreshold',
              ]}
            />
          ) : (
            <Typography color="text.secondary" sx={{ mt: 1 }}>
              {index.snapshotFailed
                ? 'Embedding snapshot unavailable.'
                : 'No embedding settings returned.'}
            </Typography>
          )}
          {Array.isArray(index.data?.models) &&
            rows(index.data.models).map((model, i) => (
              <Panel key={i} title={text(model.modelId)}>
                <Fields item={model} keys={['missingChunks']} />
                {Array.isArray(model.jobs) &&
                  rows(model.jobs).map((job, j) => (
                    <Stack direction="row" key={j} gap={1}>
                      <Label value={job.status} />
                      <Typography>{text(job._count)}</Typography>
                    </Stack>
                  ))}
              </Panel>
            ))}
        </Panel>
      )}
      <CollectionEditor {...props} />
    </Stack>
  );
}
