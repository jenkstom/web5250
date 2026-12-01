// OpenTelemetry setup for web5250 (traces, metrics and logs -> OpenObserve).
//
// Follows the AOS observability standard (agent-context ai-context/observability.md):
//   - Exports traces, metrics and logs over OTLP/HTTP protobuf to
//     OTEL_EXPORTER_OTLP_ENDPOINT (default: https://observe.aos.bz/api/default).
//   - The ingestion credential comes from OTEL_EXPORTER_OTLP_HEADERS in the
//     environment (Infisical in deployed stacks; unset on a developer's machine,
//     where OpenObserve refuses the export and the gateway still starts cleanly).
//   - Every signal carries service.name ('web5250'), service.version, and the
//     deployment tags aos.customer, aos.instance and deployment.environment.name
//     read from AOS_CUSTOMER / AOS_INSTANCE / AOS_ENVIRONMENT (trimmed and
//     lowercased, defaulting to 'undefined' when missing or blank).
//   - Sensitive values (bearer tokens in URLs, passwords, raw 5250 protocol hex
//     dumps) are redacted or excluded before telemetry leaves the process.
//
// We use the modular OTel v3 SDK providers directly rather than
// import-in-the-middle auto-instrumentation so the gateway keeps its single-file
// esbuild ESM bundle (dist/server.js, zero runtime node_modules).
import type { IncomingMessage, ServerResponse } from 'node:http';
import { monitorEventLoopDelay, performance, type IntervalHistogram } from 'node:perf_hooks';
import { format } from 'node:util';
import {
  SpanKind,
  SpanStatusCode,
  SeverityNumber,
  context,
  logs,
  metrics,
  propagation,
  trace,
  type Attributes,
  type Counter,
  type Histogram,
  type Meter,
  type Span,
  type TextMapGetter,
  type TextMapSetter,
  type Tracer
} from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-proto';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-proto';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { resourceFromAttributes, type Resource } from '@opentelemetry/resources';
import { BatchLogRecordProcessor, LoggerProvider } from '@opentelemetry/sdk-logs';
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { BatchSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import {
  ATTR_HTTP_REQUEST_METHOD,
  ATTR_HTTP_RESPONSE_STATUS_CODE,
  ATTR_HTTP_ROUTE,
  ATTR_SERVER_ADDRESS,
  ATTR_SERVER_PORT,
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
  ATTR_URL_PATH
} from '@opentelemetry/semantic-conventions';

/** App version, injected by the esbuild build from package.json. */
declare const __APP_VERSION__: string | undefined;
export const APP_VERSION: string = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : 'dev';

export const SERVICE_NAME = 'web5250';
export const DEFAULT_OTLP_ENDPOINT = 'https://observe.aos.bz/api/default';

/**
 * Normalize a deployment tag (AOS_CUSTOMER, AOS_INSTANCE, AOS_ENVIRONMENT).
 * Missing or blank values MUST report 'undefined' so OpenObserve's
 * configuration alert fires on misconfigured deployments.
 */
export function orUndefined(value: string | undefined): string {
  const trimmed = value?.trim().toLowerCase();
  return trimmed ? trimmed : 'undefined';
}

export interface OtlpEndpoints {
  base: string;
  traces: string;
  metrics: string;
  logs: string;
}

/**
 * Resolve per-signal OTLP/HTTP endpoints from the environment, defaulting the
 * base URL to OpenObserve (https://observe.aos.bz/api/default).
 */
export function resolveOtlpEndpoints(env: NodeJS.ProcessEnv = process.env): OtlpEndpoints {
  const base = (env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() || DEFAULT_OTLP_ENDPOINT).replace(/\/+$/, '');
  return {
    base,
    traces: env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim() || `${base}/v1/traces`,
    metrics: env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT?.trim() || `${base}/v1/metrics`,
    logs: env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT?.trim() || `${base}/v1/logs`
  };
}

/** Build the OpenTelemetry Resource carrying the required AOS attributes. */
export function buildResource(
  env: NodeJS.ProcessEnv = process.env,
  serviceVersion: string = APP_VERSION
): Resource {
  return resourceFromAttributes({
    [ATTR_SERVICE_NAME]: SERVICE_NAME,
    [ATTR_SERVICE_VERSION]: serviceVersion,
    'aos.customer': orUndefined(env.AOS_CUSTOMER),
    'aos.instance': orUndefined(env.AOS_INSTANCE),
    'deployment.environment.name': orUndefined(env.AOS_ENVIRONMENT)
  });
}

export interface TelemetryOptions {
  env?: NodeJS.ProcessEnv;
  serviceVersion?: string;
  /** Override metric export cadence (ms); defaults to OTel SDK's 60 000 ms. */
  metricExportIntervalMs?: number;
  /** Override batch flush delay (ms) for traces/logs (useful in tests). */
  batchDelayMs?: number;
  /** Install console.log/warn/error -> OTel Logs bridge (default: true). */
  bridgeConsole?: boolean;
}

export interface TelemetryHandle {
  readonly enabled: boolean;
  readonly endpoints: OtlpEndpoints;
  readonly resource: Resource;
  forceFlush(timeoutMs?: number): Promise<void>;
  shutdown(timeoutMs?: number): Promise<void>;
}

interface Instruments {
  httpServerDuration: Histogram;
  httpClientDuration: Histogram;
  sessionsOpened: Counter;
  sessionsClosed: Counter;
  directorySyncs: Counter;
}

let cachedInstruments: Instruments | null = null;

function getInstruments(): Instruments {
  if (cachedInstruments) return cachedInstruments;
  const meter = getMeter();
  cachedInstruments = {
    httpServerDuration: meter.createHistogram('http.server.request.duration', {
      description: 'Duration of inbound HTTP requests',
      unit: 's'
    }),
    httpClientDuration: meter.createHistogram('http.client.request.duration', {
      description: 'Duration of outbound HTTP requests',
      unit: 's'
    }),
    sessionsOpened: meter.createCounter('web5250.sessions.opened', {
      description: 'Total 5250 WebSocket sessions opened or attempted'
    }),
    sessionsClosed: meter.createCounter('web5250.sessions.closed', {
      description: 'Total 5250 host sessions closed'
    }),
    directorySyncs: meter.createCounter('web5250.directory.syncs', {
      description: 'Total directory service sync attempts'
    })
  };
  return cachedInstruments;
}

export function getTracer(): Tracer {
  return trace.getTracer(SERVICE_NAME, APP_VERSION);
}

export function getMeter(): Meter {
  return metrics.getMeter(SERVICE_NAME, APP_VERSION);
}

// ------------------------------------------------------------ route / redaction

export interface ClassifiedRoute {
  /** Low-cardinality route template (never contains tokens or IDs). */
  route: string;
  /** Path with bearer tokens redacted (never contains query strings). */
  safePath: string;
  /** True for healthcheck endpoints (metered, skipped from trace spam). */
  isHealth: boolean;
}

const ROUTE_RULES: ReadonlyArray<{ re: RegExp; route: string }> = [
  { re: /(?:^|\/)api\/printjobs\/[^/]+\/?$/, route: '/api/printjobs/:token' },
  { re: /(?:^|\/)api\/replay\/[^/]+\/?$/, route: '/api/replay/:token' },
  { re: /(?:^|\/)api\/admin\/replay\/[^/]+\/?$/, route: '/api/admin/replay/:token' },
  { re: /(?:^|\/)api\/admin\/systems\/\d+\/move\/?$/, route: '/api/admin/systems/:id/move' },
  { re: /(?:^|\/)api\/admin\/systems\/\d+\/maintenance\/?$/, route: '/api/admin/systems/:id/maintenance' },
  { re: /(?:^|\/)api\/admin\/systems\/\d+\/?$/, route: '/api/admin/systems/:id' },
  { re: /(?:^|\/)api\/admin\/keymaps\/\d+\/download\/?$/, route: '/api/admin/keymaps/:id/download' },
  { re: /(?:^|\/)api\/admin\/keymaps\/\d+\/?$/, route: '/api/admin/keymaps/:id' },
  { re: /(?:^|\/)api\/admin\/sessions\/[^/]+\/view\/?$/, route: '/api/admin/sessions/:id/view' },
  { re: /(?:^|\/)api\/admin\/sessions\/[^/]+\/signal\/?$/, route: '/api/admin/sessions/:id/signal' },
  { re: /(?:^|\/)api\/admin\/sessions\/[^/]+\/end\/?$/, route: '/api/admin/sessions/:id/end' },
  { re: /(?:^|\/)api\/admin\/recordings\/\d+\/download\/?$/, route: '/api/admin/recordings/:id/download' },
  { re: /(?:^|\/)api\/admin\/recordings\/\d+\/link\/?$/, route: '/api/admin/recordings/:id/link' },
  { re: /(?:^|\/)api\/admin\/recordings\/\d+\/?$/, route: '/api/admin/recordings/:id' },
  { re: /(?:^|\/)api\/me\/credentials\/[^/]+\/?$/, route: '/api/me/credentials/:system' }
];

const TOKEN_PATH_RE = /(\/(?:printjobs|replay)\/)[^/]+/g;

/**
 * Classify an HTTP pathname into a low-cardinality route and a token-redacted
 * path. Strips bearer tokens from /api/printjobs/<token> and /api/replay/<token>
 * so credentials never reach telemetry.
 */
export function classifyHttpRoute(pathname: string): ClassifiedRoute {
  if (pathname === '/healthz' || pathname.endsWith('/healthz')) {
    return { route: '/healthz', safePath: '/healthz', isHealth: true };
  }
  const safePath = pathname.replace(TOKEN_PATH_RE, '$1:token');
  for (const rule of ROUTE_RULES) {
    if (rule.re.test(pathname)) {
      return { route: rule.route, safePath, isHealth: false };
    }
  }
  const apiMatch = pathname.match(/(?:^|\/)(api\/[a-z0-9/_-]+?)\/?$/i);
  if (apiMatch) {
    return { route: `/${apiMatch[1]}`, safePath, isHealth: false };
  }
  return { route: '/static', safePath: '/static', isHealth: false };
}

// ------------------------------------------------------------ console bridge

// Raw 5250 protocol captures (WEB5250_TRACE=1 hex dumps and IBM_I_TRACE_CONSOLE
// negotiation/record hex, AID payloads and field-table diagnostics) stay in
// local container logs and must never be shipped to OpenObserve: sign-on
// records and screen buffers belong solely on the gateway host. Warnings
// (console.warn) still export normally.
const RAW_PROTOCOL_LOG_RE =
  /^\[tn5250\b|^\[printer [^\]]+\] (?:rx#\d+|tx#\d+|neg (?:rx|tx)\b)/i;

const COMPONENT_TAG_RE = /^\[([a-z0-9_-]+)(?:\s+[^\]]+)?\]/i;

/** Returns true when an INFO-level console message is raw 5250 protocol traffic. */
export function isRawProtocolLog(message: string): boolean {
  return RAW_PROTOCOL_LOG_RE.test(message);
}

interface ConsoleOriginals {
  log: typeof console.log;
  warn: typeof console.warn;
  error: typeof console.error;
}

function installConsoleBridge(): () => void {
  const orig: ConsoleOriginals = {
    log: console.log.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console)
  };
  let emitting = false;

  const emit = (severityNumber: SeverityNumber, severityText: string, args: unknown[]): void => {
    if (emitting) return;
    emitting = true;
    try {
      const body = format(...args);
      if (!body) return;
      if (severityNumber === SeverityNumber.INFO && isRawProtocolLog(body)) return;
      const attributes: Attributes = {};
      const tag = body.match(COMPONENT_TAG_RE);
      if (tag) attributes['web5250.component'] = tag[1].toLowerCase();
      logs.getLogger(SERVICE_NAME, APP_VERSION).emit({
        severityNumber,
        severityText,
        body,
        attributes,
        context: context.active()
      });
    } catch {
      // Telemetry must never break application logging.
    } finally {
      emitting = false;
    }
  };

  console.log = (...args: unknown[]) => {
    orig.log(...args);
    emit(SeverityNumber.INFO, 'INFO', args);
  };
  console.warn = (...args: unknown[]) => {
    orig.warn(...args);
    emit(SeverityNumber.WARN, 'WARN', args);
  };
  console.error = (...args: unknown[]) => {
    orig.error(...args);
    emit(SeverityNumber.ERROR, 'ERROR', args);
  };

  return () => {
    console.log = orig.log;
    console.warn = orig.warn;
    console.error = orig.error;
  };
}

// ------------------------------------------------------------ W3C propagation

const HEADER_GETTER: TextMapGetter<IncomingMessage['headers']> = {
  keys(carrier) {
    return Object.keys(carrier);
  },
  get(carrier, key) {
    const val = carrier[key] ?? carrier[key.toLowerCase()];
    if (Array.isArray(val)) return val[0];
    return val;
  }
};

const HEADER_SETTER: TextMapSetter<Record<string, string>> = {
  set(carrier, key, value) {
    carrier[key] = value;
  }
};

/** Extract incoming W3C trace context from HTTP request headers. */
export function extractTraceContext(req: IncomingMessage) {
  return propagation.extract(context.active(), req.headers, HEADER_GETTER);
}

/** Inject active W3C trace context (traceparent/tracestate) into outbound headers. */
export function injectTraceHeaders(headers: Record<string, string>): void {
  propagation.inject(context.active(), headers, HEADER_SETTER);
}

// ------------------------------------------------------------ HTTP & domain helpers

/**
 * Wrap an inbound HTTP request handler with OTel tracing (excluding /healthz)
 * and the standard http.server.request.duration histogram.
 */
export function traceHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  handle: () => void
): void {
  const method = (req.method ?? 'GET').toUpperCase();
  const classified = classifyHttpRoute(pathname);
  const startNs = performance.now();
  const parentCtx = extractTraceContext(req);

  let finished = false;
  const recordFinish = (span: Span | null): void => {
    if (finished) return;
    finished = true;
    const durationSec = (performance.now() - startNs) / 1000;
    const statusCode = res.statusCode || 200;
    getInstruments().httpServerDuration.record(durationSec, {
      [ATTR_HTTP_REQUEST_METHOD]: method,
      [ATTR_HTTP_ROUTE]: classified.route,
      [ATTR_HTTP_RESPONSE_STATUS_CODE]: statusCode
    });
    if (span) {
      span.setAttribute(ATTR_HTTP_RESPONSE_STATUS_CODE, statusCode);
      if (statusCode >= 500) {
        span.setStatus({ code: SpanStatusCode.ERROR });
      }
      span.end();
    }
  };

  if (classified.isHealth) {
    res.once('finish', () => recordFinish(null));
    res.once('close', () => recordFinish(null));
    context.with(parentCtx, handle);
    return;
  }

  const span = getTracer().startSpan(
    `${method} ${classified.route}`,
    {
      kind: SpanKind.SERVER,
      attributes: {
        [ATTR_HTTP_REQUEST_METHOD]: method,
        [ATTR_HTTP_ROUTE]: classified.route,
        [ATTR_URL_PATH]: classified.safePath
      }
    },
    parentCtx
  );
  res.once('finish', () => recordFinish(span));
  res.once('close', () => recordFinish(span));

  const spanCtx = trace.setSpan(parentCtx, span);
  context.with(spanCtx, () => {
    try {
      handle();
    } catch (err) {
      span.recordException(err instanceof Error ? err : new Error(String(err)));
      span.setStatus({ code: SpanStatusCode.ERROR, message: err instanceof Error ? err.message : String(err) });
      recordFinish(span);
      throw err;
    }
  });
}

/** Record an outbound HTTP client request duration (e.g. Directory service). */
export function recordHttpClientDuration(
  durationSec: number,
  method: string,
  serverAddress: string,
  statusCode?: number
): void {
  const attrs: Attributes = {
    [ATTR_HTTP_REQUEST_METHOD]: method,
    [ATTR_SERVER_ADDRESS]: serverAddress
  };
  if (statusCode !== undefined) attrs[ATTR_HTTP_RESPONSE_STATUS_CODE] = statusCode;
  getInstruments().httpClientDuration.record(durationSec, attrs);
}

/** Run an outbound HTTP client operation inside an OTel CLIENT span. */
export async function traceHttpClientCall<T>(
  name: string,
  url: URL,
  safePath: string,
  fn: (span: Span, traceHeaders: Record<string, string>) => Promise<{ result: T; statusCode?: number }>
): Promise<T> {
  const startMs = performance.now();
  const port = url.port ? Number.parseInt(url.port, 10) : url.protocol === 'https:' ? 443 : 80;
  return getTracer().startActiveSpan(
    name,
    {
      kind: SpanKind.CLIENT,
      attributes: {
        [ATTR_HTTP_REQUEST_METHOD]: 'GET',
        [ATTR_SERVER_ADDRESS]: url.hostname,
        [ATTR_SERVER_PORT]: port,
        [ATTR_URL_PATH]: safePath
      }
    },
    async (span) => {
      const traceHeaders: Record<string, string> = {};
      injectTraceHeaders(traceHeaders);
      let statusCode: number | undefined;
      try {
        const out = await fn(span, traceHeaders);
        statusCode = out.statusCode;
        if (statusCode !== undefined) {
          span.setAttribute(ATTR_HTTP_RESPONSE_STATUS_CODE, statusCode);
          if (statusCode >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
        }
        return out.result;
      } catch (err) {
        span.recordException(err instanceof Error ? err : new Error(String(err)));
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: err instanceof Error ? err.message : String(err)
        });
        throw err;
      } finally {
        recordHttpClientDuration((performance.now() - startMs) / 1000, 'GET', url.hostname, statusCode);
        span.end();
      }
    }
  );
}

export function recordSessionOpened(
  mode: 'new' | 'attach' | 'view' | 'auto',
  outcome: 'ok' | 'refused' | 'error'
): void {
  getInstruments().sessionsOpened.add(1, {
    'web5250.session.mode': mode,
    'web5250.outcome': outcome
  });
}

export function recordSessionClosed(status: string): void {
  getInstruments().sessionsClosed.add(1, {
    'web5250.session.status': status
  });
}

export function recordDirectorySync(outcome: 'ok' | 'error'): void {
  getInstruments().directorySyncs.add(1, {
    'web5250.outcome': outcome
  });
}

export interface GatewayMetricSources {
  activeSessions: () => number;
  wsConnections: () => number;
  activePrinters: () => number;
  storedPrintJobs: () => number;
  directorySystems: () => number;
}

/** Register live observable gauges for gateway state (sessions, sockets, printers, directory). */
export function registerGatewayMetrics(sources: GatewayMetricSources): void {
  const meter = getMeter();
  meter
    .createObservableGauge('web5250.sessions.active', {
      description: 'Number of live TN5250 host sessions'
    })
    .addCallback((res) => res.observe(sources.activeSessions()));

  meter
    .createObservableGauge('web5250.websocket.connections', {
      description: 'Number of open browser WebSocket connections'
    })
    .addCallback((res) => res.observe(sources.wsConnections()));

  meter
    .createObservableGauge('web5250.printers.active', {
      description: 'Number of active gateway-owned 5250 printer sessions'
    })
    .addCallback((res) => res.observe(sources.activePrinters()));

  meter
    .createObservableGauge('web5250.printjobs.stored', {
      description: 'Number of print jobs currently retained in spool storage'
    })
    .addCallback((res) => res.observe(sources.storedPrintJobs()));

  meter
    .createObservableGauge('web5250.directory.systems', {
      description: 'Number of systems currently synced from the directory service'
    })
    .addCallback((res) => res.observe(sources.directorySystems()));
}

function registerRuntimeMetrics(meter: Meter): IntervalHistogram {
  const loopDelay = monitorEventLoopDelay({ resolution: 20 });
  loopDelay.enable();

  meter
    .createObservableGauge('process.runtime.nodejs.memory.heap.used', {
      description: 'V8 heap memory currently used',
      unit: 'By'
    })
    .addCallback((res) => res.observe(process.memoryUsage().heapUsed));

  meter
    .createObservableGauge('process.runtime.nodejs.memory.heap.total', {
      description: 'Total V8 heap memory allocated',
      unit: 'By'
    })
    .addCallback((res) => res.observe(process.memoryUsage().heapTotal));

  meter
    .createObservableGauge('process.runtime.nodejs.memory.rss', {
      description: 'Resident set size of the Node.js process',
      unit: 'By'
    })
    .addCallback((res) => res.observe(process.memoryUsage().rss));

  meter
    .createObservableGauge('process.runtime.nodejs.eventloop.delay.p99', {
      description: '99th percentile Node.js event loop delay',
      unit: 's'
    })
    .addCallback((res) => {
      const p99Ns = loopDelay.percentile(99);
      if (Number.isFinite(p99Ns) && p99Ns >= 0) {
        res.observe(p99Ns / 1e9);
      }
      loopDelay.reset();
    });

  meter
    .createObservableGauge('process.runtime.nodejs.uptime', {
      description: 'Node.js process uptime',
      unit: 's'
    })
    .addCallback((res) => res.observe(process.uptime()));

  return loopDelay;
}

// ------------------------------------------------------------ lifecycle

function raceTimeout(work: Promise<unknown>, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    timer.unref();
    work.finally(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * Initialize OpenTelemetry (traces, metrics, logs) exporting OTLP/HTTP protobuf
 * to OpenObserve (or OTEL_EXPORTER_OTLP_ENDPOINT). Safe to run without
 * OTEL_EXPORTER_OTLP_HEADERS: local dev runs start cleanly and OpenObserve
 * rejects unauthenticated exports without affecting the gateway.
 */
export function startTelemetry(opts: TelemetryOptions = {}): TelemetryHandle {
  const env = opts.env ?? process.env;
  const serviceVersion = opts.serviceVersion ?? APP_VERSION;
  const endpoints = resolveOtlpEndpoints(env);
  const resource = buildResource(env, serviceVersion);

  // Standard OTel spec kill-switch (never set in deployed stacks).
  if (env.OTEL_SDK_DISABLED?.trim().toLowerCase() === 'true') {
    return {
      enabled: false,
      endpoints,
      resource,
      async forceFlush() {},
      async shutdown() {}
    };
  }

  // Clear cached instruments so a fresh start (e.g. in tests) binds to the new MeterProvider.
  cachedInstruments = null;

  const contextManager = new AsyncLocalStorageContextManager().enable();
  context.setGlobalContextManager(contextManager);
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());

  const traceExporter = new OTLPTraceExporter({ url: endpoints.traces });
  const metricExporter = new OTLPMetricExporter({ url: endpoints.metrics });
  const logExporter = new OTLPLogExporter({ url: endpoints.logs });

  const tracerProvider = new TracerProvider({
    resource,
    spanProcessors: [
      new BatchSpanProcessor({
        exporter: traceExporter,
        ...(opts.batchDelayMs !== undefined ? { scheduledDelayMillis: opts.batchDelayMs } : {})
      })
    ]
  });
  trace.setGlobalTracerProvider(tracerProvider);

  const metricReader = new PeriodicExportingMetricReader({
    exporter: metricExporter,
    ...(opts.metricExportIntervalMs !== undefined
      ? { exportIntervalMillis: opts.metricExportIntervalMs }
      : {})
  });
  const meterProvider = new MeterProvider({
    resource,
    readers: [metricReader]
  });
  metrics.setGlobalMeterProvider(meterProvider);

  const loggerProvider = new LoggerProvider({
    resource,
    processors: [
      new BatchLogRecordProcessor({
        exporter: logExporter,
        ...(opts.batchDelayMs !== undefined ? { scheduledDelayMillis: opts.batchDelayMs } : {})
      })
    ]
  });
  logs.setGlobalLoggerProvider(loggerProvider);

  const loopDelay = registerRuntimeMetrics(meterProvider.getMeter(SERVICE_NAME, serviceVersion));
  const restoreConsole = opts.bridgeConsole === false ? () => {} : installConsoleBridge();

  let shutDown = false;
  return {
    enabled: true,
    endpoints,
    resource,
    async forceFlush(timeoutMs = 2000): Promise<void> {
      if (shutDown) return;
      await raceTimeout(
        Promise.allSettled([
          tracerProvider.forceFlush({ timeoutMillis: timeoutMs }),
          meterProvider.forceFlush({ timeoutMillis: timeoutMs }),
          loggerProvider.forceFlush({ timeoutMillis: timeoutMs })
        ]),
        timeoutMs
      );
    },
    async shutdown(timeoutMs = 2000): Promise<void> {
      if (shutDown) return;
      shutDown = true;
      restoreConsole();
      loopDelay.disable();
      await raceTimeout(
        Promise.allSettled([
          tracerProvider.shutdown(),
          meterProvider.shutdown(),
          loggerProvider.shutdown()
        ]),
        timeoutMs
      );
      cachedInstruments = null;
      trace.disable();
      metrics.disable();
      logs.disable();
      propagation.disable();
      context.disable();
      contextManager.disable();
    }
  };
}
