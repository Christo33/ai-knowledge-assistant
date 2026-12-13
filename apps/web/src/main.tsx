import {
  StrictMode,
  Component,
  type ReactNode,
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { createRoot } from 'react-dom/client';
import { ThemeProvider, createTheme } from '@mui/material/styles';
import Alert from '@mui/material/Alert';
import AppBar from '@mui/material/AppBar';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import CssBaseline from '@mui/material/CssBaseline';
import Drawer from '@mui/material/Drawer';
import Menu from '@mui/material/Menu';
import MenuItem from '@mui/material/MenuItem';
import TextField from '@mui/material/TextField';
import Stack from '@mui/material/Stack';
import Toolbar from '@mui/material/Toolbar';
import Typography from '@mui/material/Typography';
import { object, rows, text, validId } from './api';
import { Session, type Identity } from './session';
import { Feedback, Heading, Panel, submit, useAction, useLoad } from './ui';
import './styles.css';

const pages = {
  chat: { label: 'Chat', mark: '◇', view: lazy(() => import('./pages/chat')) },
  documents: {
    label: 'Knowledge',
    mark: '▤',
    view: lazy(() => import('./pages/documents')),
  },
  workflows: {
    label: 'Workflows',
    mark: '⌘',
    view: lazy(() => import('./pages/workflows')),
  },
  approvals: {
    label: 'Approvals & tickets',
    mark: '✓',
    view: lazy(() => import('./pages/approvals')),
  },
  evaluation: {
    label: 'Evaluation',
    mark: '▥',
    view: lazy(() => import('./pages/evaluation')),
  },
  monitoring: {
    label: 'Monitoring',
    mark: '◉',
    view: lazy(() => import('./pages/monitoring')),
  },
};
type Page = keyof typeof pages;
function route(): Page {
  const value = location.hash.replace(/^#\/?/u, '');
  return Object.hasOwn(pages, value) ? (value as Page) : 'chat';
}

class ViewBoundary extends Component<
  { children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <Alert severity="error">
        This view could not display the current response safely. Navigate away
        and reopen it to reload.
      </Alert>
    ) : (
      this.props.children
    );
  }
}

function SignIn({ session }: { session: Session }) {
  const [email, setEmail] = useState(''),
    [password, setPassword] = useState('');
  const action = useAction();
  return (
    <Box className="signin">
      <Box className="signin-brand">
        <span className="app-mark" aria-hidden>
          ◇
        </span>
        <Typography variant="h6">AI Knowledge Assistant</Typography>
      </Box>
      <Panel>
        <Stack
          component="form"
          spacing={2}
          onSubmit={submit(action, () => session.login(email, password))}
        >
          <Heading
            title="Sign in"
            description="Access your knowledge collections and workflows."
          />
          <TextField
            label="Email"
            type="email"
            autoComplete="username"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
          <TextField
            label="Password"
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <Feedback error={action.error} />
          <Button
            type="submit"
            disabled={action.busy}
            variant="contained"
            size="large"
          >
            {action.busy ? 'Signing in…' : 'Sign in'}
          </Button>
        </Stack>
      </Panel>
    </Box>
  );
}
function Workspace({
  session,
  user,
  toggleTheme,
  dark,
}: {
  session: Session;
  user: Identity;
  toggleTheme: () => void;
  dark: boolean;
}) {
  const [page, setPage] = useState(route),
    [selected, setSelected] = useState(''),
    [drawer, setDrawer] = useState(false);
  const [menu, setMenu] = useState<HTMLElement | null>(null),
    [notice, setNotice] = useState('');
  useEffect(() => {
    const sync = () => {
      setPage(route());
      setDrawer(false);
    };
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, []);
  const load = useCallback(
    (signal: AbortSignal) =>
      session.api('/collections?limit=50', rows, { signal }),
    [session],
  );
  const collections = useLoad(load);
  const collection =
    collections.data?.find((row) => row.id === selected) ??
    collections.data?.[0];
  const collectionId = validId(collection?.id) ? collection.id : '';
  const loadRole = useCallback(
    (signal: AbortSignal) =>
      collectionId
        ? session.api(
            '/collections/' + collectionId + '/membership',
            (value) => ({ role: text(object(value).role, ''), collectionId }),
            { signal },
          )
        : Promise.resolve({ role: '', collectionId: '' }),
    [session, collectionId],
  );
  const membership = useLoad(loadRole);
  const role =
    membership.pending || membership.data?.collectionId !== collectionId
      ? ''
      : text(membership.data?.role, '');
  const permitted = (name: Page) =>
    name !== 'evaluation' ||
    (role === 'admin' && collection?.evaluationOnly === true);
  const nav = (
    <Box component="nav" aria-label="Workspace" className="nav">
      <Typography variant="overline" color="text.secondary" sx={{ px: 1.5 }}>
        Workspace
      </Typography>
      {Object.entries(pages)
        .filter(([name]) => permitted(name as Page))
        .map(([key, item]) => (
          <Button
            key={key}
            href={'#/' + key}
            fullWidth
            onClick={() => setDrawer(false)}
            aria-current={key === page ? 'page' : undefined}
            className="nav-link"
            startIcon={<span aria-hidden>{item.mark}</span>}
          >
            {item.label}
          </Button>
        ))}
    </Box>
  );
  const PageView = pages[page].view;
  const show =
    (collectionId && role) ||
    page === 'monitoring' ||
    (page === 'documents' && user.platformAdmin && !collectionId);
  return (
    <Box className="workspace">
      <a
        className="skip"
        href="#main-content"
        onClick={(e) => {
          e.preventDefault();
          document.getElementById('main-content')?.focus();
        }}
      >
        Skip to content
      </a>
      <AppBar
        position="sticky"
        color="inherit"
        elevation={0}
        className="topbar"
      >
        <Toolbar className="toolbar">
          <Button
            aria-label="Open navigation"
            onClick={() => setDrawer(true)}
            sx={{ display: { xs: 'inline-flex', md: 'none' }, minWidth: 36 }}
          >
            ☰
          </Button>
          <Box className="brand">
            <span className="app-mark" aria-hidden>
              ◇
            </span>
            <Typography fontWeight={750} noWrap>
              AI Knowledge Assistant
            </Typography>
          </Box>
          <TextField
            select
            size="small"
            label="Collection"
            value={collectionId}
            disabled={!collections.data?.length}
            onChange={(e) => setSelected(e.target.value)}
            className="collection-select"
          >
            {!collectionId && <MenuItem value="">No collections</MenuItem>}
            {collections.data
              ?.filter((row) => validId(row.id))
              .map((row) => (
                <MenuItem key={text(row.id)} value={text(row.id)}>
                  {text(row.name)}
                </MenuItem>
              ))}
          </TextField>
          <Button
            aria-label="Account menu"
            aria-haspopup="menu"
            aria-expanded={!!menu}
            onClick={(e) => setMenu(e.currentTarget)}
            variant="outlined"
            sx={{ minWidth: 36, p: 0.75 }}
          >
            {user.email.slice(0, 1).toUpperCase()}
          </Button>
          <Menu anchorEl={menu} open={!!menu} onClose={() => setMenu(null)}>
            <MenuItem disabled>{user.email}</MenuItem>
            <MenuItem
              onClick={() => {
                toggleTheme();
                setMenu(null);
              }}
            >
              {dark ? 'Light theme' : 'Dark theme'}
            </MenuItem>
            <MenuItem
              onClick={() => {
                setMenu(null);
                void session
                  .logout()
                  .catch(() =>
                    setNotice('Server sign-out could not be confirmed.'),
                  );
              }}
            >
              Sign out
            </MenuItem>
          </Menu>
        </Toolbar>
      </AppBar>
      <Box component="aside" className="sidebar">
        {nav}
        <Box className="sidebar-note">
          <Typography variant="caption" color="text.secondary">
            Production ticket execution disabled
          </Typography>
        </Box>
      </Box>
      <Drawer
        open={drawer}
        onClose={() => setDrawer(false)}
        PaperProps={{ sx: { width: 260 } }}
      >
        {nav}
      </Drawer>
      <Box component="main" id="main-content" tabIndex={-1} className="content">
        {notice && <Alert severity="warning">{notice}</Alert>}
        <Feedback
          error={collections.error || membership.error}
          pending={collections.pending}
          retry={collections.error ? collections.reload : membership.reload}
        />
        {!collections.pending &&
          !collections.error &&
          (!permitted(page) ? (
            <Alert severity="info">
              Evaluation is available to administrators of evaluation
              collections in the evaluation environment.
            </Alert>
          ) : show ? (
            <ViewBoundary
              key={user.sessionId + ':' + collectionId + ':' + page}
            >
              <Suspense fallback={<Feedback pending />}>
                <PageView
                  key={
                    user.sessionId +
                    ':' +
                    collectionId +
                    ':' +
                    role +
                    ':' +
                    page
                  }
                  session={session}
                  collectionId={collectionId}
                  role={role}
                  platformAdmin={user.platformAdmin}
                  userId={user.id}
                  reloadCollections={collections.reload}
                />
              </Suspense>
            </ViewBoundary>
          ) : collectionId ? (
            <Feedback pending={membership.pending} />
          ) : (
            <Panel>
              <Heading
                title="No collections assigned"
                description="A collection administrator can grant access to a knowledge workspace."
              />
            </Panel>
          ))}
      </Box>
    </Box>
  );
}
function App() {
  const [dark, setDark] = useState(
    () => window.matchMedia('(prefers-color-scheme: dark)').matches,
  );
  const [user, setUser] = useState<Identity | null>(null),
    [restoring, setRestoring] = useState(true);
  const session = useMemo(() => new Session(setUser), []);
  useEffect(() => {
    void session.restore().finally(() => setRestoring(false));
    const timer = window.setInterval(() => {
      if (!document.hidden) void session.check();
    }, 30_000);
    const onFocus = () => void session.check();
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [session]);
  const theme = useMemo(
    () =>
      createTheme({
        palette: {
          mode: dark ? 'dark' : 'light',
          primary: { main: dark ? '#70e0ca' : '#087d6f' },
          background: {
            default: dark ? '#111821' : '#f4f7fa',
            paper: dark ? '#17212c' : '#ffffff',
          },
        },
        shape: { borderRadius: 11 },
        typography: {
          fontFamily: 'Inter, system-ui, sans-serif',
          h4: {
            fontWeight: 740,
            letterSpacing: '-.04em',
            fontSize: 'clamp(1.65rem, 3vw, 2.15rem)',
          },
          h6: { fontWeight: 680, fontSize: '1.08rem' },
        },
        components: {
          MuiButton: {
            styleOverrides: {
              root: {
                textTransform: 'none',
                fontWeight: 650,
                letterSpacing: 0,
              },
            },
          },
        },
      }),
    [dark],
  );
  return (
    <ThemeProvider theme={theme}>
      <CssBaseline />
      {restoring ? (
        <Box className="signin">
          <Feedback pending />
        </Box>
      ) : user ? (
        <Workspace
          key={user.sessionId}
          session={session}
          user={user}
          dark={dark}
          toggleTheme={() => setDark((v) => !v)}
        />
      ) : (
        <SignIn session={session} />
      )}
    </ThemeProvider>
  );
}
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
