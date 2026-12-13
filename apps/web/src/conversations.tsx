import { useCallback, useState } from 'react';
import Button from '@mui/material/Button';
import MenuItem from '@mui/material/MenuItem';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import { rows, text, validId, type ObjectData } from './api';
import { Feedback, useLoad, type ViewProps } from './ui';
const empty: ObjectData[] = [];
export function useConversations(
  session: ViewProps['session'],
  collectionId: string,
) {
  const [opened, setOpened] = useState(false),
    [offset, setOffset] = useState(0),
    [selection, setSelection] = useState('');
  const load = useCallback(
    async (signal: AbortSignal) => {
      if (!opened) return empty;
      const token = await session.memoryToken(collectionId);
      return session.api('/memory/conversations?offset=' + offset, rows, {
        headers: { 'X-Memory-Session': token },
        signal,
      });
    },
    [session, collectionId, opened, offset],
  );
  const list = useLoad(load);
  const selected = list.data?.find((row) => row.id === selection)?.id;
  const conversationId = validId(selected) ? selected : '';
  const headers = async () => ({
    'X-Memory-Session': await session.memoryToken(collectionId),
  });
  return {
    opened,
    setOpened,
    offset,
    setOffset,
    selection,
    setSelection,
    conversationId,
    headers,
    list,
  };
}

export function ConversationPicker({
  state,
}: {
  state: ReturnType<typeof useConversations>;
}) {
  if (!state.opened)
    return (
      <Button variant="outlined" onClick={() => state.setOpened(true)}>
        Open conversations
      </Button>
    );
  return (
    <Stack gap={1}>
      <Feedback
        pending={state.list.pending}
        error={state.list.error}
        retry={state.list.reload}
      />
      {state.list.data?.length ? (
        <TextField
          select
          label="Conversation"
          value={state.conversationId}
          onChange={(e) => state.setSelection(e.target.value)}
        >
          <MenuItem value="">Choose a conversation</MenuItem>
          {state.list.data
            .filter((row) => validId(row.id))
            .map((row) => (
              <MenuItem key={text(row.id)} value={text(row.id)}>
                {text(row.createdAt).replace('T', ' ').slice(0, 19)} ·{' '}
                {text(row.id).slice(0, 8)}
              </MenuItem>
            ))}
        </TextField>
      ) : (
        !state.list.pending &&
        !state.list.error && (
          <Typography color="text.secondary">
            No conversations in this memory session.
          </Typography>
        )
      )}
      <Stack direction="row" gap={1}>
        <Button
          disabled={!state.offset}
          onClick={() => {
            state.setSelection('');
            state.setOffset((o) => o - 20);
          }}
        >
          Previous
        </Button>
        <Button
          disabled={(state.list.data?.length ?? 0) < 20 || state.offset >= 200}
          onClick={() => {
            state.setSelection('');
            state.setOffset((o) => o + 20);
          }}
        >
          Next
        </Button>
      </Stack>
    </Stack>
  );
}
