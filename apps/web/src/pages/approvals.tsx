import { useCallback, useState } from 'react';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import {
  object,
  realtimeOrigin,
  rows,
  text,
  validId,
  type ObjectData,
} from '../api';
import { useRealtimeResource } from '../realtime';
import { ConversationPicker, useConversations } from '../conversations';
import {
  Evidence,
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

export default function Approvals({
  session,
  collectionId,
  role,
  userId,
}: ViewProps) {
  const review = role === 'approver',
    canPropose = ['editor', 'approver', 'admin'].includes(role);
  const [revision, setRevision] = useState(0),
    [offset, setOffset] = useState(0);
  const [title, setTitle] = useState(''),
    [description, setDescription] = useState(''),
    [proposal, setProposal] = useState<ObjectData>();
  const [tickets, setTickets] = useState<ObjectData>();
  const action = useAction(),
    propose = useAction(),
    ticketAction = useAction();
  const conversations = useConversations(session, collectionId);
  const root = '/collections/' + collectionId + '/ticket-approvals';
  const snapshot = useCallback(
    (_token: string, signal: AbortSignal) => {
      void revision;
      return session.api(root + '?offset=' + offset, rows, { signal });
    },
    [session, root, offset, revision],
  );
  const approvals = useRealtimeResource({
    origin: realtimeOrigin,
    scope: { resource: 'approval', collectionId },
    accessToken: session.getToken,
    snapshot,
    enabled: review,
  });
  const ownId = conversations.conversationId;
  const own = useLoad(
    useCallback(
      async (signal) => {
        if (!ownId) return [];
        const token = await session.memoryToken(collectionId);
        return session.api(
          '/memory/conversations/' + ownId + '/ticket-proposals',
          rows,
          { signal, headers: { 'X-Memory-Session': token } },
        );
      },
      [session, collectionId, ownId],
    ),
  );
  const decision = (id: string, value: 'approve' | 'reject' | 'revoke') => {
    if (
      !window.confirm(
        value + ' this exact proposal? Production execution remains disabled.',
      )
    )
      return;
    void action.run(async (signal) => {
      await session.api(root + '/' + id + '/decision', object, {
        method: 'POST',
        body: { decision: value },
        signal,
      });
      setRevision((x) => x + 1);
    });
  };
  return (
    <Stack gap={2.5}>
      <Heading
        title="Approvals & tickets"
        description="Review exact ticket proposals and inspect read-only ticket records."
      />
      <Alert severity="info">
        Production ticket execution is disabled. A proposal or decision does not
        create or update a ticket.
      </Alert>
      {review && (
        <Panel
          title="Review queue"
          action={
            <Button onClick={() => setRevision((x) => x + 1)}>Refresh</Button>
          }
        >
          <Stack gap={1.5}>
            <Feedback error={action.error} />
            {!approvals.data && (
              <Typography color="text.secondary">
                Waiting for authorized proposals.
              </Typography>
            )}
            {approvals.data?.length === 0 && (
              <Typography color="text.secondary">
                No proposals on this page.
              </Typography>
            )}
            {approvals.data
              ?.filter((row) => validId(row.id))
              .map((row) => (
                <Panel
                  key={text(row.id)}
                  title={text(row.tool)}
                  action={<Label value={row.status} />}
                >
                  <Stack gap={1}>
                    <Fields
                      item={row}
                      keys={[
                        'id',
                        'schemaVersion',
                        'targetVersion',
                        'expiresAt',
                        'workflowStatus',
                        'argumentsHash',
                      ]}
                    />
                    <Typography variant="subtitle2">
                      Bound proposal arguments
                    </Typography>
                    <BoxArguments argumentsValue={row.arguments} />
                    <Stack direction="row" gap={1} flexWrap="wrap">
                      {row.status === 'pending' &&
                        row.proposerUserId !== userId && (
                          <>
                            <Button
                              variant="outlined"
                              disabled={action.busy}
                              onClick={() => decision(text(row.id), 'approve')}
                            >
                              Approve
                            </Button>
                            <Button
                              color="error"
                              disabled={action.busy}
                              onClick={() => decision(text(row.id), 'reject')}
                            >
                              Reject
                            </Button>
                          </>
                        )}
                      {row.status === 'approved' &&
                        row.proposerUserId !== userId && (
                          <Button
                            color="error"
                            disabled={action.busy}
                            onClick={() => decision(text(row.id), 'revoke')}
                          >
                            Revoke approval
                          </Button>
                        )}
                    </Stack>
                  </Stack>
                </Panel>
              ))}
            <Typography variant="caption" color="text.secondary">
              The server enforces separate proposer and reviewer identities.
            </Typography>
            <Stack direction="row" gap={1}>
              <Button
                disabled={!offset}
                onClick={() => setOffset((o) => o - 20)}
              >
                Previous
              </Button>
              <Button
                disabled={(approvals.data?.length ?? 0) < 20 || offset >= 1000}
                onClick={() => setOffset((o) => o + 20)}
              >
                Next
              </Button>
            </Stack>
          </Stack>
        </Panel>
      )}
      {canPropose && (
        <Panel title="Propose a ticket">
          <Stack
            gap={2}
            component="form"
            onSubmit={submit(propose, async (signal) => {
              const res = await session.api(
                '/memory/conversations/' +
                  conversations.conversationId +
                  '/ticket-proposals',
                object,
                {
                  method: 'POST',
                  signal,
                  headers: await conversations.headers(),
                  body: {
                    idempotencyKey: crypto.randomUUID(),
                    proposal: {
                      tool: 'create_ticket',
                      arguments: { title, description },
                    },
                  },
                },
              );
              setProposal(res);
              setTitle('');
              setDescription('');
              setRevision((x) => x + 1);
              own.reload();
            })}
          >
            <ConversationPicker state={conversations} />
            <TextField
              label="Proposed ticket title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              inputProps={{ maxLength: 160 }}
            />
            <TextField
              label="Proposed description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              multiline
              minRows={2}
              inputProps={{ maxLength: 2000 }}
            />
            <Button
              type="submit"
              variant="contained"
              disabled={
                !conversations.conversationId ||
                !title.trim() ||
                !description.trim() ||
                propose.busy
              }
            >
              Send proposal for review
            </Button>
            <Feedback error={propose.error} />
            {proposal && (
              <>
                <Label value={proposal.status} />
                <Fields
                  item={proposal}
                  keys={['id', 'workflowStatus', 'expiresAt']}
                />
                <BoxArguments argumentsValue={proposal.arguments} />
              </>
            )}
          </Stack>
        </Panel>
      )}
      {canPropose && ownId && (
        <Panel
          title="My proposals"
          action={<Button onClick={own.reload}>Refresh</Button>}
        >
          <Stack gap={1}>
            <Feedback error={own.error} pending={own.pending} />
            {own.data?.length === 0 && (
              <Typography>
                No proposals for this conversation in the current session.
              </Typography>
            )}
            {own.data?.map((row, i) => (
              <Panel
                key={text(row.id, String(i))}
                title={text(row.tool)}
                action={<Label value={row.status} />}
              >
                <Fields
                  item={row}
                  keys={['id', 'expiresAt', 'workflowStatus']}
                />
                <BoxArguments argumentsValue={row.arguments} />
              </Panel>
            ))}
          </Stack>
        </Panel>
      )}
      <Panel title="Support tickets">
        <Stack gap={1.5}>
          <Button
            variant="outlined"
            disabled={ticketAction.busy}
            onClick={() =>
              void ticketAction.run(async (signal) => {
                setTickets(
                  await session.api('/workflows/run', object, {
                    method: 'POST',
                    signal,
                    timeoutMs: 65000,
                    body: {
                      collectionId,
                      question: 'List support tickets',
                      workflow: 'action',
                      action: {
                        name: 'list_tickets',
                        arguments: { limit: 10, offset: 0 },
                      },
                    },
                  }),
                );
              })
            }
          >
            Load read-only tickets
          </Button>
          <Feedback error={ticketAction.error} pending={ticketAction.busy} />
          {tickets && tickets.status !== 'completed' ? (
            <Alert severity="warning">
              Ticket list status: {text(tickets.status)}.
            </Alert>
          ) : (
            tickets &&
            (Array.isArray(tickets.evidence) && tickets.evidence.length ? (
              <Evidence items={tickets.evidence} />
            ) : (
              <Typography>No ticket records returned.</Typography>
            ))
          )}
        </Stack>
      </Panel>
    </Stack>
  );
}
function BoxArguments({ argumentsValue }: { argumentsValue: unknown }) {
  if (!argumentsValue || typeof argumentsValue !== 'object') return null;
  const row = object(argumentsValue);
  return (
    <Fields
      item={row}
      keys={Object.keys(row).filter((key) =>
        [
          'ticketId',
          'version',
          'title',
          'description',
          'status',
          'priority',
        ].includes(key),
      )}
    />
  );
}
