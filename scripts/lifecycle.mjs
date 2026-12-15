import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { resolve } from 'node:path';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { parseEnv } from 'node:util';
import pg from 'pg';

const runtime = resolve('.aka-runtime');
const project =
  'aka-' + createHash('sha256').update(resolve('.')).digest('hex').slice(0, 12);
const statePath = resolve(runtime, 'state.json');
const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
const modes = ['eco', 'ai', 'rag', 'agent', 'docker', 'production'];
const envFile = process.env.AKA_ENV_FILE || '.env';
const env = {
  ...(existsSync(envFile) ? parseEnv(readFileSync(envFile, 'utf8')) : {}),
  ...process.env,
};

function port(name, fallback) {
  const raw = env[name] ?? String(fallback);
  const number = Number(raw);
  if (!/^\d{1,5}$/.test(raw) || number < 1 || number > 65535)
    throw Error('Invalid ' + name);
  return number;
}

function processStart(pid) {
  try {
    const stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return fields[0] === 'Z' ? null : fields[19];
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return null;
    throw error;
  }
}

function owned(record) {
  if (record.bootId !== bootId || processStart(record.pid) !== record.start)
    return false;
  try {
    const data = readFileSync('/proc/' + record.pid + '/environ', 'utf8');
    return data.split('\0').includes('AKA_PROCESS_OWNER=' + record.owner);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return false;
    throw error;
  }
}

function readState() {
  try {
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    if (
      !modes.includes(state.mode) ||
      typeof state.database !== 'boolean' ||
      !Array.isArray(state.children) ||
      state.children.some(
        (item) =>
          !Number.isInteger(item.pid) ||
          item.pid < 2 ||
          typeof item.start !== 'string' ||
          typeof item.bootId !== 'string' ||
          typeof item.owner !== 'string',
      )
    )
      throw Error('Invalid runtime state');
    return state;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function save(state) {
  const tmp = statePath + '.' + randomUUID();
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
  renameSync(tmp, statePath);
}

function compose(args, config) {
  const result = spawnSync('docker', ['compose', '-p', project, ...args], {
    env: config,
    timeout: 60_000,
    stdio: 'ignore',
  });
  if (result.status !== 0)
    throw Error('Project Compose command failed: ' + args[0]);
}

async function checkPort(number) {
  const socket = createServer();
  await new Promise((accept, reject) => {
    socket.once('error', () =>
      reject(Error('Loopback port unavailable: ' + number)),
    );
    socket.listen({ host: '127.0.0.1', port: number, exclusive: true }, () =>
      socket.close(accept),
    );
  });
}

async function ready(url, child) {
  for (let i = 0; i < 40; i++) {
    if (!owned(child)) break;
    if (
      await fetch(url, { signal: AbortSignal.timeout(400) })
        .then(async (response) => {
          await response.body?.cancel();
          return response.ok;
        })
        .catch(() => false)
    )
      return;
    await delay(250);
  }
  throw Error(child.name + ' readiness failed');
}

async function launch(state, name, args, config, url, cwd = '.') {
  const owner = randomUUID();
  const fd = openSync(resolve(runtime, name + '.log'), 'w', 0o600);
  let child;
  try {
    child = spawn(process.execPath, args, {
      cwd,
      env: { ...config, AKA_PROCESS_OWNER: owner },
      detached: true,
      stdio: ['ignore', fd, fd],
    });
    await new Promise((accept, reject) => {
      child.once('spawn', accept);
      child.once('error', reject);
    });
  } finally {
    closeSync(fd);
  }
  const start = processStart(child.pid);
  if (!start) throw Error(name + ' exited before registration');
  const record = { pid: child.pid, start, bootId, owner, name };
  state.children.push(record);
  save(state);
  child.unref();
  await ready(url, record);
}

async function stop(state) {
  if (!state) return;
  for (const record of [...state.children].reverse()) {
    if (!owned(record)) continue;
    try {
      process.kill(record.pid, 'SIGTERM');
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
    for (let i = 0; i < 120 && owned(record); i++) await delay(250);
    if (owned(record))
      throw Error(record.name + ' is still draining. Run stop again.');
  }
  if (state.database)
    compose(['stop', '--timeout', '20', 'db'], {
      ...env,
      POSTGRES_PASSWORD: env.POSTGRES_PASSWORD || 'unused-for-stop',
    });
  unlinkSync(statePath);
}

async function start(mode, previous) {
  if (
    previous?.phase === 'ready' &&
    previous.children.length &&
    previous.children.every(owned)
  ) {
    if (previous.mode !== mode) throw Error('Use restart to change modes');
    const api = previous.children.find((child) => child.name === 'api');
    if (api)
      await ready('http://127.0.0.1:' + previous.apiPort + '/api/health', api);
    console.log(mode + ' already running');
    return;
  }
  if (previous) await stop(previous);

  const api = port('API_PORT', 4200);
  const web = port('WEB_PORT', 4201);
  const databasePort = port('POSTGRES_HOST_PORT', 5433);
  const mcp = port('MCP_HTTP_PORT', 4202);
  const developmentWeb = !['eco', 'production'].includes(mode);
  const manageDatabase = mode === 'docker' || env.AKA_MANAGE_DB === 'true';
  const mcpEnabled = mode === 'agent' && env.MCP_HTTP_ENABLED === 'true';
  const required = [
    api,
    ...(developmentWeb ? [web] : []),
    ...(manageDatabase ? [databasePort] : []),
    ...(mcpEnabled ? [mcp] : []),
  ];
  if (new Set(required).size !== required.length)
    throw Error('Conflicting service ports');
  if (!env.DATABASE_URL) throw Error('DATABASE_URL required');
  const databaseUrl = new URL(env.DATABASE_URL);
  if (
    !['postgres:', 'postgresql:'].includes(databaseUrl.protocol) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(databaseUrl.hostname)
  )
    throw Error('Lifecycle requires a loopback PostgreSQL URL');
  if (
    manageDatabase &&
    (!env.POSTGRES_PASSWORD ||
      Number(databaseUrl.port) !== databasePort ||
      !['127.0.0.1', 'localhost'].includes(databaseUrl.hostname))
  )
    throw Error(
      'Managed database requires POSTGRES_PASSWORD and a matching IPv4 DATABASE_URL port',
    );
  if (!existsSync('apps/api/dist/main.js')) throw Error('Build the API first');
  if (mode === 'production' && !existsSync('apps/web/dist/index.html'))
    throw Error('Build the web application first');
  for (const number of required) await checkPort(number);

  const workers = !['eco', 'ai'].includes(mode);
  const config = {
    ...env,
    API_PORT: String(api),
    WEB_PORT: String(web),
    POSTGRES_HOST_PORT: String(databasePort),
    MCP_HTTP_PORT: String(mcp),
    NODE_ENV: mode === 'production' ? 'production' : 'development',
    AUTH_BROWSER_ORIGIN:
      env.AUTH_BROWSER_ORIGIN ??
      'http://127.0.0.1:' + (developmentWeb ? web : api),
    AUTH_LOOPBACK_INSECURE:
      mode === 'production' ? 'false' : env.AUTH_LOOPBACK_INSECURE || 'false',
    AKA_STATIC_WEB_ROOT: mode === 'production' ? resolve('apps/web/dist') : '',
    DOCUMENT_WORKER_PAUSED: workers ? 'false' : 'true',
    MEMORY_ENABLED: mode === 'eco' ? 'false' : env.MEMORY_ENABLED || 'false',
    EVALUATION_ENABLED:
      mode === 'eco' ? 'false' : env.EVALUATION_ENABLED || 'false',
    EMBEDDING_WORKER_PAUSED: 'true',
    P13_LOCAL_WRITES_ENABLED: 'false',
    AI_EXTERNAL_FREE_VERIFIED: 'false',
    WORKFLOW_EXTERNAL_AI_ENABLED: 'false',
    MCP_HTTP_ENABLED: String(mcpEnabled),
    MCP_CLIENT_ENABLED: 'false',
    MCP_STDIO_ENABLED: 'false',
    REALTIME_ENABLED:
      mode === 'eco' ? 'false' : env.REALTIME_ENABLED || 'false',
    SSE_ENABLED: mode === 'eco' ? 'false' : env.SSE_ENABLED || 'false',
  };
  const state = {
    mode,
    database: manageDatabase,
    apiPort: api,
    webPort: developmentWeb ? web : null,
    mcpPort: mcpEnabled ? mcp : null,
    children: [],
    phase: 'starting',
  };
  save(state);
  try {
    if (manageDatabase)
      compose(['up', '-d', '--wait', '--wait-timeout', '45', 'db'], config);
    if (manageDatabase && env.AKA_MIGRATE_DB === 'true') {
      const migrated = spawnSync('npm', ['run', 'db:migrate'], {
        env: config,
        stdio: 'ignore',
        timeout: 60_000,
      });
      if (migrated.status !== 0)
        throw Error('Managed PostgreSQL migration failed');
    }
    const pool = new pg.Pool({
      connectionString: env.DATABASE_URL,
      max: 1,
      connectionTimeoutMillis: 3000,
      statement_timeout: 3000,
    });
    try {
      await pool.query('SELECT 1 FROM "_prisma_migrations" LIMIT 1');
    } catch {
      throw Error('PostgreSQL unavailable or migrations not applied');
    } finally {
      await pool.end();
    }
    await launch(
      state,
      'api',
      ['dist/main.js'],
      config,
      'http://127.0.0.1:' + api + '/api/health',
      'apps/api',
    );
    if (developmentWeb)
      await launch(
        state,
        'web',
        [resolve('node_modules/vite/bin/vite.js')],
        {
          PATH: env.PATH,
          API_PORT: String(api),
          WEB_PORT: String(web),
          VITE_API_URL: '/api',
        },
        'http://127.0.0.1:' + web + '/',
        'apps/web',
      );
    state.phase = 'ready';
    save(state);
    console.log(mode + ' ready. Hosted AI and production writes disabled.');
  } catch (error) {
    await stop(state);
    throw error;
  }
}

async function main() {
  const [command, requestedMode, extra] = process.argv.slice(2);
  if (
    extra ||
    !['start', 'stop', 'restart', 'status'].includes(command) ||
    (requestedMode &&
      (!modes.includes(requestedMode) ||
        !['start', 'restart'].includes(command)))
  )
    throw Error(
      'Usage: scripts/aka start|restart [eco|ai|rag|agent|docker|production] or scripts/aka status|stop',
    );
  const state = readState();
  if (command === 'status') {
    console.log(
      state
        ? JSON.stringify({
            mode: state.mode,
            phase: state.phase,
            managedDatabase: state.database,
            composeProject: state.database ? project : null,
            apiPort: state.apiPort,
            webPort: state.webPort,
            mcpPort: state.mcpPort,
            services: state.children.map((c) => ({
              name: c.name,
              running: owned(c),
            })),
          })
        : 'stopped',
    );
  } else if (command === 'stop') {
    await stop(state);
    console.log('stopped');
  } else if (command === 'restart') {
    await stop(state);
    await start(requestedMode ?? state?.mode ?? 'eco', null);
  } else {
    await start(requestedMode ?? state?.mode ?? 'eco', state);
  }
}
main().catch((error) => {
  console.error(
    error instanceof URIError || error.code === 'ERR_INVALID_URL'
      ? 'Invalid configuration'
      : error.message,
  );
  process.exitCode = 1;
});
