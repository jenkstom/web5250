// Web-to-5250 gateway entry point.
//
// HTTP: serves the built SPA (relative asset paths so it works behind
//       Pangolin under any sub-path) plus /healthz for uptime checks and the
//       /api/* JSON surface (connection menu + PIN-gated admin editor).
// WS:    upgrades any path ending in /ws to a terminal session, optionally
//       targeting a menu-selected system (?system=<id> in the SQLite store)
//       or re-attaching to a running one (?attach=<session token>).
//
// Authentication is intentionally absent: Pangolin enforces identity at the
// edge (this service should never be exposed directly to the internet).
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { SpanKind, SpanStatusCode, context } from '@opentelemetry/api';
import {
  startTelemetry,
  getTracer,
  extractTraceContext,
  traceHttpRequest,
  registerGatewayMetrics,
  recordSessionOpened
} from './telemetry.ts';
import { loadConfig } from './config.ts';
import { HostSession, type SessionQuery, type AutoQuery } from './gateway.ts';
import { getSession, getSessionByShare, allSessions, onSessionRegistryChange } from './sessions.ts';
import { Systems } from './systems.ts';
import { Directory } from './directory.ts';
import { Printers } from './printers.ts';
import { Audit } from './audit.ts';
import { Maintenance } from './maintenance.ts';
import { Recordings } from './recordings.ts';
import { AdminAuth } from './admin-auth.ts';
import { Settings } from './settings.ts';
import { Keymaps } from './keymaps.ts';
import { UserCredentials, systemKeyOf } from './user-credentials.ts';
import { createApiHandler } from './api.ts';

const telemetry = startTelemetry();
const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(here, 'public');
const cfg = loadConfig();
const systems = new Systems(cfg.dbPath, cfg);
// Console plumbing: audit trail, maintenance windows, session recordings,
// and the admin PIN/token store (shared by the API and WS break-glass).
const audit = new Audit(cfg.dbPath, cfg.auditTtlMs);
// Directory service (optional): menu entries + sign-on credentials from a
// microservice in front of an existing host/credential database. Off unless
// DIRECTORY_URL is set. Entries live in memory only - the menu carries them
// for exactly as long as the service keeps answering; nothing is stored.
const directory = new Directory(cfg, {
  audit,
  onSystemsChanged: () => printers.sync()
});
// Printer sessions are gateway-owned and demand-driven (one per system while
// display sessions target it) and reconcile with the full systems list
// (stored + directory) on every change - including session connect/disconnect.
const printers = new Printers(cfg, () => [...systems.list(), ...directory.list()]);
onSessionRegistryChange(() => printers.sync());
printers.start();
const maintenance = new Maintenance(audit);
const recordings = new Recordings(cfg);
recordings.start();
const adminAuth = new AdminAuth(cfg);
// Gateway-wide console settings (same SQLite file as the catalog).
const settings = new Settings(cfg.dbPath);
// Admin-managed keyboard maps, applied per system or gateway-wide (the
// Keymaps tab; overlays the client's built-in browser mapping).
const keymaps = new Keymaps(cfg.dbPath);
// Per-user saved sign-ons: only with an edge identity to key them by and a
// secret to seal them with (same SQLite file, AES-256-GCM).
const userCredentials =
  cfg.credentialKey && cfg.trustedUserHeader ? new UserCredentials(cfg.dbPath, cfg.credentialKey) : null;
const api = createApiHandler(cfg, systems, {
  printers,
  audit,
  maintenance,
  recordings,
  adminAuth,
  settings,
  directory,
  keymaps,
  userCredentials,
  onSystemsChanged: () => printers.sync()
});

/** Edge-injected identity for a request (TRUSTED_USER_HEADER), when set. */
const identityOf = (req: http.IncomingMessage): string | null => {
  if (!cfg.trustedUserHeader) return null;
  const v = req.headers[cfg.trustedUserHeader];
  const s = Array.isArray(v) ? v[0] : v;
  const clean = String(s ?? '').trim().slice(0, 80);
  return clean || null;
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://internal');
  const pathname = decodeURIComponent(url.pathname);

  traceHttpRequest(req, res, pathname, () => {
    if (api(req, res, pathname)) return;

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end();
      return;
    }

    // Health endpoint (also matches /<prefix>/healthz behind path-based rules).
    if (pathname === '/healthz' || pathname.endsWith('/healthz')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', service: 'web5250' }));
      return;
    }

    serveStatic(pathname, res);
  });
});

/**
 * Resolve a file under dist/public. Pangolin may forward the request path
 * as-is (sub-path rule without rewrite) so we also try progressively
 * stripping leading segments until a file matches. Extensionless paths
 * fall back to index.html (SPA behaviour).
 */
function resolveAsset(pathname: string): string | null {
  let rel = pathname.replace(/^\/+/, '');
  for (let i = 0; i <= rel.split('/').length; i++) {
    const candidate = path.normalize(path.join(publicDir, rel));
    if (!candidate.startsWith(publicDir)) return null; // traversal guard
    if (rel && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
    const idx = rel.indexOf('/');
    if (idx === -1) break;
    rel = rel.slice(idx + 1);
  }
  const index = path.join(publicDir, 'index.html');
  return fs.existsSync(index) ? index : null;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.map': 'application/json'
};

function serveStatic(pathname: string, res: http.ServerResponse): void {
  const file = resolveAsset(pathname);
  if (!file) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
    return;
  }
  const ext = path.extname(file).toLowerCase();
  const type = MIME[ext] ?? 'application/octet-stream';
  const headers: Record<string, string> = { 'content-type': type, 'cache-control': 'no-cache' };
  // Optional lockdown for iframe embedding (automated launches): when
  // FRAME_ANCESTORS is set, only those origins (plus the app itself, which
  // frames its own pages for the ?grid= split view) may frame the app.
  if (ext === '.html' && cfg.frameAncestors) {
    headers['content-security-policy'] = `frame-ancestors 'self' ${cfg.frameAncestors}`;
  }
  res.writeHead(200, headers);
  fs.createReadStream(file).pipe(res);
}

// ---------------------------------------------------------------- WebSocket
const wss = new WebSocketServer({ noServer: true });

registerGatewayMetrics({
  activeSessions: () => allSessions().length,
  wsConnections: () => wss.clients.size,
  activePrinters: () => printers.activeCount(),
  storedPrintJobs: () => printers.jobCount(),
  directorySystems: () => directory.list().length
});

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url ?? '/', 'http://internal');
  if (!url.pathname.endsWith('/ws')) {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }
  const query = parseSessionQuery(url);
  // Resolve the menu selection (?system=<id>, stored catalog row or in-memory
  // directory host) before upgrading so the session connects with the
  // admin-configured parameters.
  const system =
    query.systemId === undefined
      ? undefined
      : typeof query.systemId === 'number'
        ? systems.get(query.systemId)
        : directory.get(query.systemId);
  if (query.systemId !== undefined && !system) {
    recordSessionOpened(query.auto ? 'auto' : 'new', 'refused');
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }
  // Automated launches need the server-held sign-on credential; refuse before
  // any session resources are spent rather than failing mid-sign-on.
  if (query.auto && (!cfg.autoSignOnUser || !cfg.autoSignOnPassword)) {
    recordSessionOpened('auto', 'refused');
    console.log('[ws] auto-launch rejected: AUTO_SIGNON_USER/AUTO_SIGNON_PASSWORD not configured');
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }
  const parentCtx = extractTraceContext(req);
  wss.handleUpgrade(req, socket, head, (ws) => {
    // Behind Pangolin, X-Forwarded-For carries the end-user identity -
    // logged so operators can correlate browser users with 5250 devices.
    const fwd = req.headers['x-forwarded-for'];
    const clientIp = Array.isArray(fwd) ? fwd[0] : fwd?.split(',')[0]?.trim();
    const identity = identityOf(req);
    const mode: 'view' | 'attach' | 'auto' | 'new' = query.view
      ? 'view'
      : query.attach
        ? 'attach'
        : query.auto
          ? 'auto'
          : 'new';
    const spanName =
      mode === 'view' ? 'ws.session.view' : mode === 'attach' ? 'ws.session.attach' : 'ws.session.open';
    // The directory credential lookup is asynchronous: everything after the
    // upgrade runs in its own task, with a dead-socket backstop.
    context.with(parentCtx, () => {
      void getTracer()
        .startActiveSpan(
          spanName,
          { kind: SpanKind.SERVER, attributes: { 'web5250.session.mode': mode } },
          async (span) => {
            try {
              const outcome = await openSession(ws, query, system, identity, clientIp ?? null, span);
              recordSessionOpened(mode, outcome);
            } catch (err) {
              recordSessionOpened(mode, 'error');
              span.recordException(err instanceof Error ? err : new Error(String(err)));
              span.setStatus({
                code: SpanStatusCode.ERROR,
                message: err instanceof Error ? err.message : String(err)
              });
              ws.terminate();
            } finally {
              span.end();
            }
          }
        );
    });
  });
});

/**
 * Post-upgrade session wiring for a fresh (non-attach, non-view) socket:
 * resolves a directory system's sign-on credential, then opens the session.
 */
async function openSession(
  ws: import('ws').WebSocket,
  query: SessionQuery,
  system: import('./systems.ts').SystemRow | import('./directory.ts').DirectorySystem | undefined,
  identity: string | null,
  clientIp: string | null,
  span: import('@opentelemetry/api').Span
): Promise<'ok' | 'refused'> {
  // ?view=<share token>: attach this socket as a read-only mirror of a
  // running session. Any number of viewers may watch at once (locally or
  // remotely - the link is just a URL to this origin); none of them can
  // type, evict the controlling front-end or keep the session alive past
  // its grace - until the owner grants one a remote-assist lease.
  if (query.view) {
    const core = getSessionByShare(query.view);
    if (!core || core.isDestroyed) {
      console.log(`[ws] view refused: unknown or expired share token`);
      ws.send(
        JSON.stringify({
          t: 'status',
          status: 'error',
          detail: 'This shared session is no longer available (it ended or the server restarted).'
        })
      );
      ws.close(1000, 'unknown session');
      return 'refused';
    }
    if (core.systemName) span.setAttribute('web5250.system.name', core.systemName);
    if (core.devName) span.setAttribute('web5250.device.name', core.devName);
    console.log(
      `[ws] viewer${identity ? ` ${identity}` : clientIp ? ` from ${clientIp}` : ''}${core.systemName ? ` [${core.systemName}]` : ''} -> ` +
        `${core.devName ?? 'no device'} (mirror of ${core.sessionInfo.host}:${core.sessionInfo.port})`
    );
    wireSocket(ws, core.attachViewer(ws, identity));
    return 'ok';
  }

  // ?attach=<token>: bind this socket to an already-running host session
  // (pop-out window, reload re-attach). A second attach takes the session
  // over from the first front-end, which is told with status 'detached'.
  if (query.attach) {
    const core = getSession(query.attach);
    if (!core || core.isDestroyed) {
      console.log(`[ws] attach refused: unknown or expired session token`);
      // Upgrade anyway and say why - the browser shows a real message
      // instead of a bare close.
      ws.send(
        JSON.stringify({
          t: 'status',
          status: 'error',
          detail: 'This session is no longer available (it ended or the grace period expired).'
        })
      );
      ws.close(1000, 'unknown session');
      return 'refused';
    }
    // A session belongs to the identity that opened it. Its attach token
    // survives in browser storage (reload resume, split-view state) across
    // an edge sign-out, so without this check the next person to sign in on
    // that browser would resume a host session already signed on as the
    // previous user - including one signed on with their saved sign-on.
    // The browser falls back to a fresh session of its own on this error.
    if (cfg.trustedUserHeader && core.identity && core.identity !== identity) {
      console.log(`[ws] attach refused: session of ${core.identity} requested by ${identity ?? 'no identity'}`);
      audit.log(identity ?? 'user', 'session.attach-refused', core.devName ?? '', `owner ${core.identity}`);
      ws.send(
        JSON.stringify({
          t: 'status',
          status: 'error',
          detail: 'This session belongs to another user.'
        })
      );
      ws.close(1000, 'not your session');
      return 'refused';
    }
    const target = { host: core.sessionInfo.host, port: core.sessionInfo.port };
    if (core.systemName) span.setAttribute('web5250.system.name', core.systemName);
    if (core.devName) span.setAttribute('web5250.device.name', core.devName);
    span.setAttribute('web5250.host', target.host);
    span.setAttribute('web5250.port', target.port);
    console.log(
      `[ws] attach${identity ? ` ${identity}` : clientIp ? ` from ${clientIp}` : ''}${core.systemName ? ` [${core.systemName}]` : ''} -> ` +
        `${target.host}:${target.port} (${core.devName ?? 'no device'})`
    );
    wireSocket(ws, core.attach(ws, identity));
    return 'ok';
  }

  // Maintenance windows block *new* sessions on the affected systems (an
  // existing session keeps running - it is banner'd and drained at the
  // deadline instead). Watching and re-attaching stay allowed above.
  const blocked = maintenance.blocked(query.systemId);
  if (blocked) {
    console.log(`[ws] session refused: maintenance on ${query.systemId ?? 'the gateway'}`);
    ws.send(
      JSON.stringify({
        t: 'status',
        status: 'error',
        detail: `This system is in maintenance${blocked.deadlineAt ? ` until ${new Date(blocked.deadlineAt).toLocaleTimeString()}` : ''}: ${blocked.message}`
      })
    );
    ws.close(1000, 'maintenance');
    return 'refused';
  }

  // Directory system: resolve its sign-on credential right before the
  // session starts. A definitive "no credential" (null) opens the manual
  // sign-on screen; a failed lookup does the same but says why - the
  // terminal stays usable either way. The credential lives in memory for
  // the sign-on automation only; it is never stored or sent to the browser.
  // Manually-configured systems may carry their own stored pair (admin
  // editor) - the same automatic sign-on, sourced from the catalog.
  let signOnCredentials: import('./gateway.ts').SessionQuery['signOnCredentials'];
  let signOnIssue: string | null = null;
  // The user's own saved sign-on wins over any shared account: it is who
  // they are on that host. A paused (rejected) or unreadable one is skipped
  // and the shared sources below apply as before.
  if (system && identity && userCredentials) {
    const key = systemKeyOf(system.id);
    const own = userCredentials.resolve(identity, key);
    if (own) {
      signOnCredentials = {
        user: own.user,
        password: own.password,
        source: 'user',
        onRejected: () => {
          userCredentials.markFailed(identity, key);
          audit.log(identity, 'credential.rejected', system.name, own.user);
        }
      };
    }
  }
  if (!signOnCredentials && system?.directoryRef && directory.enabled) {
    try {
      const cred = await directory.credentials(system.directoryRef);
      if (cred) signOnCredentials = { user: cred.username, password: cred.password, source: 'directory' };
    } catch (e) {
      signOnIssue = String((e as Error).message ?? e);
      console.log(`[ws] directory sign-on unavailable for ${system.name}: ${signOnIssue}`);
      audit.log(identity ?? 'user', 'directory.error', system.directoryRef, signOnIssue);
    }
  }
  if (!signOnCredentials && system?.signOnUser && system?.signOnPassword) {
    signOnCredentials = { user: system.signOnUser, password: system.signOnPassword, source: 'system' };
  }

  // Sign-on protection PIN (admin console's Settings tab): with the gate
  // armed, the credential only travels when the user proved the PIN
  // (?signonticket= — a single-use ticket minted by POST /api/signon-ticket,
  // so the PIN itself never rides a URL). A missing or wrong proof never
  // blocks the session; it just opens on the normal sign-on screen. ?auto=1
  // launches (the shared AUTO_SIGNON_* account) are exempt: unattended
  // embeds have nobody to ask.
  let signOnSkipped = false;
  if (signOnCredentials && settings.signOnPinSet() && !settings.consumeSignOnTicket(query.signOnTicket)) {
    console.log(`[ws] auto-sign-on skipped for ${system?.name ?? 'system'}: sign-on PIN not proven`);
    audit.log(identity ?? 'user', 'signon.skipped', system?.name ?? '');
    signOnCredentials = undefined;
    signOnSkipped = true;
  }

  const target = system ?? { host: cfg.ibmHost, port: cfg.ibmPort, name: undefined as string | undefined };
  console.log(
    `[ws] session open${identity ? ` ${identity}` : clientIp ? ` from ${clientIp}` : ''}${system ? ` [${system.name}]` : ''} -> ` +
      `${target.host}:${target.port}`
  );
  const core = new HostSession(cfg, { ...query, signOnCredentials }, system, {
    identity,
    clientIp,
    audit,
    recordings,
    adminAuth
  });
  if (core.systemName) span.setAttribute('web5250.system.name', core.systemName);
  if (core.devName) span.setAttribute('web5250.device.name', core.devName);
  span.setAttribute('web5250.host', core.sessionInfo.host);
  span.setAttribute('web5250.port', core.sessionInfo.port);
  span.setAttribute('web5250.tls', core.sessionInfo.ssl);
  span.setAttribute(
    'web5250.signon.source',
    signOnCredentials?.source ?? (query.auto ? 'auto' : 'manual')
  );
  if (signOnIssue) {
    core.queueNotice(
      'warn',
      `Automatic sign-on is unavailable (${signOnIssue}). Sign on with your own account.`
    );
  }
  if (signOnSkipped) {
    core.queueNotice(
      'warn',
      'Automatic sign-on was skipped — the protection PIN was not entered. Sign on with your own account.'
    );
  }
  wireSocket(ws, core.attach(ws, identity));
  return 'ok';
}

/** Shared per-socket wiring: messages in, detach (not destroy) on close. */
function wireSocket(ws: import('ws').WebSocket, session: import('./gateway.ts').GatewaySession): void {
  ws.on('message', (data) => session.handleMessage(data.toString()));
  // Closing the socket detaches the front-end; the host session itself lives
  // on for SESSION_GRACE_MS unless this was an ?auto=1 launch (strict) or an
  // explicit {t:'end'} arrived.
  ws.on('close', () => session.socketClosed());
  ws.on('error', () => session.socketClosed());
  session.start();
}

function parseSessionQuery(url: URL): SessionQuery {
  const q = url.searchParams;
  const num = (v: string | null): number | undefined => {
    const n = Number.parseInt(v ?? '', 10);
    return Number.isFinite(n) && n > 0 && n < 65536 ? n : undefined;
  };
  const int = (v: string | null): number | undefined => {
    const n = Number.parseInt(v ?? '', 10);
    return Number.isFinite(n) && n > 0 && n <= Number.MAX_SAFE_INTEGER ? n : undefined;
  };
  // ?system= carries either a stored row's numeric id or a directory host's
  // "dir:<entry id>" (entry ids cap at 64 chars, so 68 covers the prefix).
  const sys = q.get('system');
  return {
    host: sanitize(q.get('host'), 253),
    port: num(q.get('port')),
    ssl: q.get('ssl') === '1' || q.get('ssl') === 'true' ? true : undefined,
    termType: sanitize(q.get('term'), 20),
    codePage: sanitize(q.get('cp'), 10),
    devName: sanitizeDevName(q.get('devname')),
    systemId: sys?.startsWith('dir:') ? (sanitize(sys, 68) ?? undefined) : int(sys),
    attach: sanitize(q.get('attach'), 64),
    view: sanitize(q.get('view'), 64),
    signOnTicket: sanitize(q.get('signonticket'), 64),
    auto: parseAuto(q)
  };
}

function parseAuto(q: URLSearchParams): AutoQuery | undefined {
  const on = q.get('auto');
  if (on !== '1' && on !== 'true') return undefined;
  const delay = Number.parseInt(q.get('inputdelay') ?? '', 10);
  return {
    input: printable(q.get('input'), 256),
    inputEnter: q.get('inputenter') !== '0',
    inputDelayMs: Number.isFinite(delay) && delay >= 0 && delay <= 10000 ? delay : 500
  };
}

/** Printable-ASCII run (what a 5250 field can hold); others are dropped. */
function printable(v: string | null, max: number): string | undefined {
  if (!v) return undefined;
  const s = [...v].filter((ch) => ch >= ' ' && ch <= '~').join('');
  return s.slice(0, max) || undefined;
}

function sanitize(v: string | null, max: number): string | undefined {
  if (!v) return undefined;
  const s = v.replace(/[^A-Za-z0-9._:-]/g, '');
  return s.slice(0, max) || undefined;
}

/** Device-name characters per the 5250 spec: letters, digits, $ # @ _ . */
function sanitizeDevName(v: string | null): string | undefined {
  if (!v) return undefined;
  const s = v.trim().toUpperCase().replace(/[^A-Z0-9#$@_]/g, '').slice(0, 10);
  return s || undefined;
}

// Heartbeat: pings at WS_PING_INTERVAL_MS; drop a browser only after
// WS_PING_MAX_MISSES consecutive missed pongs (a single delayed control
// frame through a proxy must not kill a live session). Terminating a dead
// browser tears down its host connection and releases the display name, so
// the grace window - interval x misses - bounds how long an iSeries session
// can outlive its front-end.
const pingInterval = setInterval(() => {
  for (const ws of wss.clients) {
    const w = ws as unknown as { alive?: boolean; misses?: number };
    if (w.alive === false) {
      w.misses = (w.misses ?? 0) + 1;
      if (w.misses >= cfg.wsPingMaxMisses) {
        ws.terminate();
        continue;
      }
    } else {
      w.misses = 0;
    }
    w.alive = false;
    ws.ping();
  }
}, cfg.wsPingIntervalMs);
wss.on('connection', (ws) => {
  const w = ws as unknown as { alive?: boolean };
  w.alive = true;
  ws.on('pong', () => {
    w.alive = true;
  });
});

server.listen(cfg.port, cfg.host, () => {
  console.log(
    `web5250 listening on http://${cfg.host}:${cfg.port} -> ${cfg.ibmHost}:${cfg.ibmPort}` +
      ` (${cfg.ibmSsl ? 'TLS' : 'telnet'}, ${cfg.termType}, ${cfg.codePage})`
  );
  console.log(
    `menu: ${systems.list().length} system(s) configured (db: ${cfg.dbPath})` +
      `, admin ${cfg.adminPin ? 'enabled' : 'disabled (set ADMIN_PIN to enable)'}`
  );
  if (cfg.directoryUrl) {
    console.log(
      `[directory] ${cfg.directoryUrl} (${cfg.directoryToken ? 'bearer auth' : 'NO AUTH TOKEN'}, ` +
        `sync ${Math.round(cfg.directorySyncMs / 1000)}s, template ${cfg.directoryTemplate.termType}/${cfg.directoryTemplate.codePage}` +
        `${cfg.directoryTemplate.proxyHost ? `/SOCKS5 ${cfg.directoryTemplate.proxyHost}` : ''})`
    );
    directory.start();
  }
  console.log(
    `[assist] consent ${cfg.assistConsentMs} ms then ${cfg.assistConsentDefault.toUpperCase()}, ` +
      `lease ${cfg.assistMaxMs} ms (idle ${cfg.assistIdleMs} ms), ` +
      `break-glass ${cfg.adminAssistBreakglass ? 'ON' : 'off'}`
  );
});

let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(pingInterval);
  directory.stop();
  // Tear every host session down (releases the devices on the IBM i side)
  // before the sockets go away - printer sessions included (their devices
  // must go not-available so the host writer stops targeting them).
  printers.stopAll();
  for (const core of allSessions()) core.destroy();
  for (const ws of wss.clients) ws.terminate();
  setTimeout(() => process.exit(0), 3000).unref();
  server.close(() => {
    void telemetry.shutdown(2000).finally(() => process.exit(0));
  });
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
