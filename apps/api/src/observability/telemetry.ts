import { AsyncLocalStorage } from 'node:async_hooks';
import {
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import {
  context,
  trace,
  SpanStatusCode,
  ROOT_CONTEXT,
  type Context,
} from '@opentelemetry/api';
import {
  BatchSpanProcessor,
  NodeTracerProvider,
  ParentBasedSampler,
  TraceIdRatioBasedSampler,
  type ReadableSpan,
  type SpanExporter,
} from '@opentelemetry/sdk-trace-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import type { IncomingMessage, ServerResponse } from 'node:http';

const operations = [
  'http',
  'retrieval',
  'mcp',
  'graph.route',
  'graph.knowledge',
  'graph.research',
  'graph.action',
  'graph.finish',
  'evaluation',
  'approval',
  'postgres',
  'security',
  'provider',
  'budget',
  'realtime.auth',
  'realtime.control',
  'realtime.delivery',
  'sse.execution',
  'document.job',
  'embedding.job',
] as const;
type Operation = (typeof operations)[number];
const bridgeKey = randomBytes(32);
const requests = new AsyncLocalStorage<string>();
const isStdio = process.argv[1]?.endsWith('/mcp/stdio.js');
const logStream = () => (isStdio ? process.stderr : process.stdout);
const bounds = [1, 5, 10, 25, 50, 100, 250, 500, 1000, 5000];
const metrics = new Map<
  Operation,
  {
    count: number;
    errors: number;
    active: number;
    durationMs: number;
    buckets: number[];
  }
>();
const delay = monitorEventLoopDelay({ resolution: 20 });
const enabled = process.env.OBSERVABILITY_ENABLED !== 'false';
const tracer = trace.getTracer('aka-api');
let provider: NodeTracerProvider | undefined;

function localExporter(): SpanExporter {
  return {
    export(spans: ReadableSpan[], done) {
      for (const span of spans) {
        if (logStream().writableNeedDrain) break;
        const id = span.spanContext();
        logStream().write(
          JSON.stringify({
            timestamp: new Date().toISOString(),
            severity: 'info',
            event: 'trace.span',
            operation: span.name,
            requestId: span.attributes['aka.request.id'],
            traceId: id.traceId,
            spanId: id.spanId,
            parentSpanId: span.parentSpanContext?.spanId,
            durationMs: span.duration[0] * 1000 + span.duration[1] / 1e6,
            outcome: span.status.code === SpanStatusCode.ERROR ? 'error' : 'ok',
          }) + '\n',
        );
      }
      done({ code: 0 });
    },
    shutdown: async () => {},
  };
}

export function initializeTelemetry() {
  if (!enabled || provider) return;
  delay.enable();
  const output = process.env.AKA_TRACE_EXPORTER;
  let exporter: SpanExporter | undefined;
  if (
    output === 'local' &&
    ['evaluation', 'verification', 'test', 'development'].includes(
      process.env.NODE_ENV ?? '',
    )
  )
    exporter = localExporter();
  if (output === 'otlp' && process.env.AKA_OTLP_TRACES_URL) {
    const url = new URL(process.env.AKA_OTLP_TRACES_URL);
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.hash ||
      url.search
    )
      throw new Error('Invalid authorized OTLP URL');
    exporter = new OTLPTraceExporter({
      url: url.href,
      timeoutMillis: 1500,
      headers: {},
    });
  }
  const configured = Number(
    process.env.AKA_TRACE_SAMPLE_RATE ?? (output === 'local' ? 1 : 0.05),
  );
  const ratio =
    Number.isFinite(configured) && configured >= 0 && configured <= 1
      ? configured
      : 0.05;
  provider = new NodeTracerProvider({
    sampler: new ParentBasedSampler({
      root: new TraceIdRatioBasedSampler(ratio),
    }),
    spanLimits: {
      attributeCountLimit: 4,
      eventCountLimit: 0,
      linkCountLimit: 0,
      attributeValueLengthLimit: 64,
    },
    spanProcessors: exporter
      ? [
          new BatchSpanProcessor(exporter, {
            maxQueueSize: 256,
            maxExportBatchSize: 32,
            scheduledDelayMillis: 250,
            exportTimeoutMillis: 1800,
          }),
        ]
      : [],
  });
  provider.register();
}

export async function shutdownTelemetry() {
  delay.disable();
  if (!provider) return;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      provider.shutdown().catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 2000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function record(operation: Operation) {
  let row = metrics.get(operation);
  if (!row) {
    row = {
      count: 0,
      errors: 0,
      active: 0,
      durationMs: 0,
      buckets: Array<number>(bounds.length + 1).fill(0),
    };
    metrics.set(operation, row);
  }
  const start = performance.now();
  row.active++;
  return (failed: boolean) => {
    const duration = performance.now() - start;
    row.active--;
    row.count++;
    if (failed) row.errors++;
    row.durationMs += duration;
    const bucket = bounds.findIndex((bound) => duration <= bound);
    row.buckets[bucket < 0 ? bounds.length : bucket]++;
    return duration;
  };
}

const realtime = { active: 0, connected: 0, disconnected: 0, overflow: 0 };
let lastRealtimeLog = 0;
export function realtimeState(
  event: 'connected' | 'disconnected' | 'overflow',
  active: number,
) {
  realtime.active = active;
  realtime[event]++;
  const now = Date.now();
  if (
    !enabled ||
    now - lastRealtimeLog < 1000 ||
    logStream().writableNeedDrain ||
    process.env.AKA_LOG_REQUESTS === 'false'
  )
    return;
  lastRealtimeLog = now;
  logStream().write(
    JSON.stringify({
      timestamp: new Date(now).toISOString(),
      severity: event === 'overflow' ? 'warn' : 'info',
      event: 'realtime.' + event,
      operation: 'realtime',
      active,
    }) + '\n',
  );
}

export function snapshot() {
  const memory = process.memoryUsage();
  const cpu = process.cpuUsage();
  return {
    process: {
      ...memory,
      cpuUserUs: cpu.user,
      cpuSystemUs: cpu.system,
      uptimeSeconds: process.uptime(),
      eventLoopMeanMs: Number.isFinite(delay.mean) ? delay.mean / 1e6 : null,
      eventLoopMaxMs: delay.count ? delay.max / 1e6 : null,
    },
    durationBucketUpperMs: [...bounds, null],
    operations: Object.fromEntries(metrics),
    realtime: { ...realtime },
  };
}

export async function observed<T>(
  operation: Operation,
  work: () => PromiseLike<T>,
): Promise<T> {
  if (!enabled || !operations.includes(operation)) return work();
  const finish = record(operation);
  return tracer.startActiveSpan(operation, async (span) => {
    const id = requests.getStore();
    if (id) span.setAttribute('aka.request.id', id);
    let failed = false;
    try {
      return await work();
    } catch (error) {
      failed = true;
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw error;
    } finally {
      finish(failed);
      span.end();
    }
  });
}

export function Observed(operation: Operation): MethodDecorator {
  return (_target, _key, descriptor) => {
    const original = descriptor.value as (
      ...args: unknown[]
    ) => PromiseLike<unknown>;
    Object.defineProperty(descriptor, 'value', {
      value: function (this: unknown, ...args: unknown[]) {
        return observed(operation, () => original.apply(this, args));
      },
    });
  };
}

export const correlationId = () => requests.getStore();

// Only this process can sign a short-lived header for its own loopback calls.
function signature(value: string) {
  return createHmac('sha256', bridgeKey).update(value).digest('hex');
}

export function localTraceHeaders(): Record<string, string> {
  const span = trace.getSpan(context.active())?.spanContext();
  const request = requests.getStore();
  if (!span || !request) return {};
  const value = [
    request,
    span.traceId,
    span.spanId,
    span.traceFlags & 1,
    Date.now(),
  ].join('.');
  return { 'x-aka-local-trace': value + '.' + signature(value) };
}

function localParent(
  req: IncomingMessage,
): { id: string; parent: Context } | undefined {
  const header = req.headers['x-aka-local-trace'];
  if (req.socket.remoteAddress !== '127.0.0.1' || typeof header !== 'string')
    return;
  const parts =
    /^([0-9a-f-]{36})\.([a-f0-9]{32})\.([a-f0-9]{16})\.([01])\.(\d{13})\.([a-f0-9]{64})$/.exec(
      header,
    );
  if (!parts || Math.abs(Date.now() - Number(parts[5])) > 5000) return;
  if (
    !timingSafeEqual(
      Buffer.from(parts[6], 'hex'),
      Buffer.from(signature(header.slice(0, -65)), 'hex'),
    )
  )
    return;
  return {
    id: parts[1],
    parent: trace.setSpanContext(ROOT_CONTEXT, {
      traceId: parts[2],
      spanId: parts[3],
      traceFlags: Number(parts[4]),
      isRemote: true,
    }),
  };
}

export function httpObservation(
  req: IncomingMessage,
  res: ServerResponse,
  next: () => void,
) {
  if (!enabled) return next();
  const incoming = localParent(req);
  const id = incoming?.id ?? randomUUID();
  res.setHeader('x-request-id', id);
  requests.run(id, () =>
    tracer.startActiveSpan(
      'http',
      {},
      incoming?.parent ?? ROOT_CONTEXT,
      (span) => {
        span.setAttribute('aka.request.id', id);
        const finish = record('http');
        let done = false;
        const end = () => {
          if (done) return;
          done = true;
          const failed = res.statusCode >= 400 || !res.writableFinished;
          const durationMs = finish(failed);
          const ids = span.spanContext();
          if (failed) span.setStatus({ code: SpanStatusCode.ERROR });
          span.end();
          if (
            process.env.AKA_LOG_REQUESTS !== 'false' &&
            !logStream().writableNeedDrain
          )
            logStream().write(
              JSON.stringify({
                timestamp: new Date().toISOString(),
                severity: failed ? 'warn' : 'info',
                event: 'request.finished',
                operation: 'http',
                requestId: id,
                traceId: ids.traceId,
                spanId: ids.spanId,
                durationMs,
                outcome: failed ? 'error' : 'ok',
                statusCode: res.statusCode,
              }) + '\n',
            );
        };
        res.once('finish', end);
        res.once('close', end);
        context.with(trace.setSpan(context.active(), span), next);
      },
    ),
  );
}

function lifecycle(severity: 'debug' | 'info' | 'warn' | 'error') {
  if (severity === 'debug' || logStream().writableNeedDrain) return;
  logStream().write(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      severity,
      event: 'framework.lifecycle',
    }) + '\n',
  );
}

export const operationalLogger = {
  log: () => lifecycle('info'),
  error: () => lifecycle('error'),
  warn: () => lifecycle('warn'),
  debug: () => lifecycle('debug'),
  verbose: () => lifecycle('debug'),
};
