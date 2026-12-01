// OpenTelemetry verification suite: resource attributes ('undefined' defaults
// and lowercase/trim normalization), endpoint resolution, bearer-token & raw
// 5250 protocol redaction, real OTLP/HTTP protobuf export from dist/server.js
// across all three signals (traces, metrics, logs), and clean startup/shutdown
// when OpenObserve rejects unauthenticated local runs with 401.
// Usage: node scripts/telemetry-test.ts
import * as http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  DEFAULT_OTLP_ENDPOINT,
  SERVICE_NAME,
  buildResource,
  classifyHttpRoute,
  isRawProtocolLog,
  orUndefined,
  resolveOtlpEndpoints
} from '../src/server/telemetry.ts';

let failures = 0;
function check(name: string, cond: boolean, detail = ''): void {
  console.log(`  [${cond ? 'ok' : 'FAIL'}] ${name}${cond ? '' : ` - ${detail}`}`);
  if (!cond) failures++;
}

// ------------------------------------------------ 1. resource attributes
console.log('1. resource attributes & normalization');
check('missing value defaults to undefined', orUndefined(undefined) === 'undefined');
check('empty value defaults to undefined', orUndefined('') === 'undefined');
check('whitespace-only value defaults to undefined', orUndefined('   \t ') === 'undefined');
check('values are trimmed and lowercased', orUndefined('  AcMe-1 ') === 'acme-1');

const unsetRes = buildResource({}, '1.2.3');
check('service.name is fixed to web5250', unsetRes.attributes['service.name'] === SERVICE_NAME);
check('service.version is carried from build', unsetRes.attributes['service.version'] === '1.2.3');
check('unset aos.customer reports undefined', unsetRes.attributes['aos.customer'] === 'undefined');
check('unset aos.instance reports undefined', unsetRes.attributes['aos.instance'] === 'undefined');
check(
  'unset deployment.environment.name reports undefined',
  unsetRes.attributes['deployment.environment.name'] === 'undefined'
);

const setRes = buildResource(
  { AOS_CUSTOMER: '  Acme ', AOS_INSTANCE: 'Prod-01', AOS_ENVIRONMENT: ' STAGING ' },
  '1.2.3'
);
check('AOS_CUSTOMER sets aos.customer', setRes.attributes['aos.customer'] === 'acme');
check('AOS_INSTANCE sets aos.instance', setRes.attributes['aos.instance'] === 'prod-01');
check(
  'AOS_ENVIRONMENT sets deployment.environment.name',
  setRes.attributes['deployment.environment.name'] === 'staging'
);

// ------------------------------------------------ 2. endpoint resolution
console.log('\n2. OTLP endpoint resolution');
const defEp = resolveOtlpEndpoints({});
check('default base is OpenObserve', defEp.base === DEFAULT_OTLP_ENDPOINT);
check('default traces endpoint', defEp.traces === `${DEFAULT_OTLP_ENDPOINT}/v1/traces`);
check('default metrics endpoint', defEp.metrics === `${DEFAULT_OTLP_ENDPOINT}/v1/metrics`);
check('default logs endpoint', defEp.logs === `${DEFAULT_OTLP_ENDPOINT}/v1/logs`);

const customEp = resolveOtlpEndpoints({
  OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example.com/api/org///',
  OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: 'https://logs.example.com/custom'
});
check('trailing slashes stripped on custom base', customEp.traces === 'https://otlp.example.com/api/org/v1/traces');
check('signal-specific override respected', customEp.logs === 'https://logs.example.com/custom');

// ------------------------------------------------ 3. route & log redaction
console.log('\n3. route classification & redaction');
const pj = classifyHttpRoute('/as400/api/printjobs/deadbeef0123456789abcdef01234567');
check('printjob route normalizes token', pj.route === '/api/printjobs/:token');
check('printjob safePath redacts token', !pj.safePath.includes('deadbeef') && pj.safePath.endsWith('/printjobs/:token'));

const rp = classifyHttpRoute('/api/replay/secret-replay-token-999');
check('replay route normalizes token', rp.route === '/api/replay/:token');
check('replay safePath redacts token', !rp.safePath.includes('secret-replay-token-999'));

const hz = classifyHttpRoute('/prefix/healthz');
check('prefixed healthz classified as health', hz.isHealth && hz.route === '/healthz');

const st = classifyHttpRoute('/assets/index-abc123.js');
check('static assets collapse to /static', st.route === '/static' && !st.isHealth);

check('raw telnet rx filtered', isRawProtocolLog('[tn5250 rx] fffdfb19'));
check('raw telnet tx filtered', isRawProtocolLog('[tn5250 tx] fffdfb19'));
check('raw negotiation hex filtered', isRawProtocolLog('[tn5250 PANG_1] neg rx fffd27fffd18'));
check('raw record hex filtered', isRawProtocolLog('[tn5250 PANG_1] rx#1 001212a0'));
check('raw printer hex filtered', isRawProtocolLog('[printer WEB5250P] rx#1 001212a0'));
check('raw printer neg filtered', isRawProtocolLog('[printer WEB5250P] neg tx fffb19'));
check('raw field map filtered', isRawProtocolLog('[tn5250 PANG_1] fields 24x80: 6,53:a20/n10'));
check('operational ws log kept', !isRawProtocolLog('[ws] session open -> 127.0.0.1:23'));
check('operational directory log kept', !isRawProtocolLog('[directory] sync: +1 ~0 -0 of 1 system(s)'));
check('operational printer log kept', !isRawProtocolLog('[printer WEB5250P] connected'));

// ------------------------------------------------ 4. live OTLP/HTTP export
interface CapturedRequest {
  path: string;
  contentType: string;
  authorization: string;
  body: Buffer;
}

async function startCollector(statusCode: number): Promise<{
  url: string;
  captured: CapturedRequest[];
  close: () => Promise<void>;
}> {
  const captured: CapturedRequest[] = [];
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      captured.push({
        path: req.url ?? '',
        contentType: String(req.headers['content-type'] ?? ''),
        authorization: String(req.headers['authorization'] ?? ''),
        body: Buffer.concat(chunks)
      });
      res.writeHead(statusCode, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const { port } = srv.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/api/default`,
    captured,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve()))
  };
}

async function waitForHealth(port: number, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (r.ok) return true;
    } catch {
      /* starting */
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  return false;
}

async function freePort(): Promise<number> {
  const s = http.createServer();
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', () => resolve()));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return port;
}

const tmpDir = mkdtempSync(join(tmpdir(), 'web5250-otel-'));

try {
  console.log('\n4. bundled dist/server.js OTLP/HTTP protobuf export');
  const collector = await startCollector(200);
  const gwPort = await freePort();
  const secretToken = 'deadbeef0123456789abcdef01234567';
  const expectedAuth = 'Basic dGVzdDp0b2tlbg==';

  const gw = spawn(process.execPath, ['dist/server.js'], {
    env: {
      ...process.env,
      PORT: String(gwPort),
      HOST: '127.0.0.1',
      WEB5250_DB: join(tmpDir, 'ok.db'),
      AOS_CUSTOMER: 'Acme',
      AOS_INSTANCE: 'Prod',
      AOS_ENVIRONMENT: 'Staging',
      OTEL_EXPORTER_OTLP_ENDPOINT: collector.url,
      OTEL_EXPORTER_OTLP_HEADERS: `Authorization=${expectedAuth}`
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  const ready = await waitForHealth(gwPort);
  check('bundled server starts cleanly with OTel enabled', ready);

  if (ready) {
    const meta = await fetch(`http://127.0.0.1:${gwPort}/api/meta`);
    check('/api/meta responds 200', meta.status === 200);
    const pjRes = await fetch(`http://127.0.0.1:${gwPort}/api/printjobs/${secretToken}`);
    check('/api/printjobs/<token> responds 404', pjRes.status === 404);
  }

  const exitCode = await new Promise<number | null>((resolve) => {
    gw.once('exit', (code) => resolve(code));
    gw.kill('SIGTERM');
  });
  await collector.close();

  check('server exits cleanly (code 0) after flushing telemetry', exitCode === 0, `exit=${exitCode}`);

  const tracesReqs = collector.captured.filter((r) => r.path === '/api/default/v1/traces');
  const metricsReqs = collector.captured.filter((r) => r.path === '/api/default/v1/metrics');
  const logsReqs = collector.captured.filter((r) => r.path === '/api/default/v1/logs');

  check('received OTLP traces request', tracesReqs.length > 0, `count=${tracesReqs.length}`);
  check('received OTLP metrics request', metricsReqs.length > 0, `count=${metricsReqs.length}`);
  check('received OTLP logs request', logsReqs.length > 0, `count=${logsReqs.length}`);

  const allReqs = [...tracesReqs, ...metricsReqs, ...logsReqs];
  check(
    'all signals use application/x-protobuf',
    allReqs.length >= 3 && allReqs.every((r) => r.contentType.includes('application/x-protobuf')),
    allReqs.map((r) => r.contentType).join(', ')
  );
  check(
    'all signals forward OTEL_EXPORTER_OTLP_HEADERS Authorization header',
    allReqs.length >= 3 && allReqs.every((r) => r.authorization === expectedAuth),
    allReqs.map((r) => r.authorization).join(', ')
  );

  // Protobuf wire format stores UTF-8 string fields verbatim, so we can verify
  // resource attributes, span/metric names, log lines, and token redaction directly.
  const tracesBlob = Buffer.concat(tracesReqs.map((r) => r.body)).toString('utf8');
  const metricsBlob = Buffer.concat(metricsReqs.map((r) => r.body)).toString('utf8');
  const logsBlob = Buffer.concat(logsReqs.map((r) => r.body)).toString('utf8');

  for (const [label, blob] of [
    ['traces', tracesBlob],
    ['metrics', metricsBlob],
    ['logs', logsBlob]
  ] as const) {
    check(
      `${label} carry resource attrs (service.name, aos.customer, aos.instance, deployment.environment.name)`,
      blob.includes('web5250') &&
        blob.includes('aos.customer') &&
        blob.includes('acme') &&
        blob.includes('aos.instance') &&
        blob.includes('prod') &&
        blob.includes('deployment.environment.name') &&
        blob.includes('staging')
    );
  }

  check('traces include GET /api/meta span', tracesBlob.includes('GET /api/meta'));
  check('traces include normalized GET /api/printjobs/:token span', tracesBlob.includes('GET /api/printjobs/:token'));
  check('traces do NOT leak raw bearer token', !tracesBlob.includes(secretToken));
  check('metrics include http.server.request.duration', metricsBlob.includes('http.server.request.duration'));
  check('metrics include web5250.sessions.active', metricsBlob.includes('web5250.sessions.active'));
  check(
    'metrics include Node.js runtime heap metric',
    metricsBlob.includes('process.runtime.nodejs.memory.heap.used')
  );
  check('logs include gateway startup message', logsBlob.includes('web5250 listening on'));

  // ----------------------------------------- 5. unauthenticated / 401 resilience
  console.log('\n5. unauthenticated local-dev mode (401 from OpenObserve + undefined tags)');
  const rejectCollector = await startCollector(401);
  const gwPort2 = await freePort();
  const cleanEnv = { ...process.env };
  delete cleanEnv.AOS_CUSTOMER;
  delete cleanEnv.AOS_INSTANCE;
  delete cleanEnv.AOS_ENVIRONMENT;
  delete cleanEnv.OTEL_EXPORTER_OTLP_HEADERS;

  const gw2 = spawn(process.execPath, ['dist/server.js'], {
    env: {
      ...cleanEnv,
      PORT: String(gwPort2),
      HOST: '127.0.0.1',
      WEB5250_DB: join(tmpDir, 'unauth.db'),
      OTEL_EXPORTER_OTLP_ENDPOINT: rejectCollector.url
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  const ready2 = await waitForHealth(gwPort2);
  check('server starts cleanly when OTEL_EXPORTER_OTLP_HEADERS is unset', ready2);
  if (ready2) {
    const r = await fetch(`http://127.0.0.1:${gwPort2}/api/meta`);
    check('server serves requests normally while collector returns 401', r.status === 200);
  }
  const exitCode2 = await new Promise<number | null>((resolve) => {
    gw2.once('exit', (code) => resolve(code));
    gw2.kill('SIGTERM');
  });
  await rejectCollector.close();

  check('server exits cleanly (code 0) when collector returns 401', exitCode2 === 0, `exit=${exitCode2}`);
  const unauthBlob = Buffer.concat(rejectCollector.captured.map((r) => r.body)).toString('utf8');
  check(
    'unset deployment tags report "undefined" on the wire',
    rejectCollector.captured.length > 0 &&
      unauthBlob.includes('aos.customer') &&
      unauthBlob.includes('undefined')
  );
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}

console.log(failures === 0 ? '\nALL TELEMETRY CHECKS PASSED' : `\n${failures} TELEMETRY CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
