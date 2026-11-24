// Environment-driven configuration (see README for the full variable table).
import { Ebcdic } from './tn5250/ebcdic.ts';
import { TERM_TYPES } from './tn5250/constants.ts';

export interface Config {
  port: number;
  host: string;
  ibmHost: string;
  ibmPort: number;
  ibmSsl: boolean;
  /**
   * Fail a session whose transport is up but which never receives a 5250
   * record (0 = wait forever). Dead sessions hold the host-side telnet
   * session open, so the default caps the wait at a minute.
   */
  negotiateTimeoutMs: number;
  /** SOCKS5 proxy for the first-boot seed system (IBM_I_PROXY_HOST etc). */
  ibmProxyHost: string | null;
  ibmProxyPort: number;
  ibmProxyUser: string | null;
  ibmProxyPassword: string | null;
  tlsRejectUnauthorized: boolean;
  codePage: string;
  termType: string;
  /** Claim mouse capability in the 5250 query reply (GUI discovery). */
  mouseGui: boolean;
  /** How many inbound records to capture per session for Diag (IBM_I_TRACE_RECORDS). */
  traceRecords: number;
  /**
   * Mirror the per-session 5250 protocol capture into the container log
   * (IBM_I_TRACE_CONSOLE). Off, the capture stays in memory for the
   * browser's Diag export and docker logs stay quiet.
   */
  traceConsole: boolean;
  devPrefix: string | null;
  allowCustomHost: boolean;
  /** PIN guarding host-list administration; null disables the admin UI. */
  adminPin: string | null;
  /** SQLite file holding the connection-menu systems (mount as a volume). */
  dbPath: string;
  /** Browser-liveness ping cadence (ms) for reaping dead front-ends. */
  wsPingIntervalMs: number;
  /** Missed pongs tolerated before a dead browser's host session is torn down. */
  wsPingMaxMisses: number;
  /**
   * How long (ms) a host session with no attached browser stays alive,
   * re-attachable via its session token. 0 = strict legacy behaviour
   * (closing the socket tears the session down immediately).
   */
  sessionGraceMs: number;
  /** Shared assumed-identity account for ?auto=1 launches (server-held). */
  autoSignOnUser: string | null;
  autoSignOnPassword: string | null;
  /** When set, HTML responses carry `Content-Security-Policy: frame-ancestors …`. */
  frameAncestors: string | null;
  /** Show the Diag top-bar button in the browser UI (session diagnostics). */
  showDiagButton: boolean;
  /** Forward STRPCCMD http(s) URIs from the host to the browser (openurl). */
  allowHostUrlOpen: boolean;
  /** First-boot seed: enable the printer session on the seeded system. */
  ibmPrinterEnabled: boolean;
  /** First-boot seed: printer device name (the host's output queue target). */
  ibmPrinterDeviceName: string;
  /** First-boot seed printer delivery mode (text = SCS extraction, raw = passthrough). */
  ibmPrinterMode: 'text' | 'raw';
  /**
   * Demand-driven printer sessions: how long a system's printer stays
   * connected after the last display session to it ends. 0 = always-on
   * (the printer connects at boot regardless of demand).
   */
  printerIdleMs: number;
  /** Print-job retention: newest jobs kept per system (drop-oldest). */
  printjobsMaxCount: number;
  /** Print-job retention: total bytes kept per system (drop-oldest). */
  printjobsMaxBytes: number;
  /** Print-job retention: age limit, swept periodically. */
  printjobsTtlMs: number;
  /** Audit-log retention: rows older than this are pruned on a periodic sweep. */
  auditTtlMs: number;
  /**
   * Edge-injected identity header (e.g. the header Pangolin sets after
   * authenticating). When set, its value stamps every session as the
   * owner's identity (session console, assist prompts, audit). Only
   * meaningful when the container is reachable solely through the edge.
   */
  trustedUserHeader: string | null;
  /**
   * Secret the per-user saved sign-ons are encrypted with (CREDENTIAL_KEY,
   * >= 32 chars). Null = the feature is off. Changing it invalidates every
   * saved sign-on (users are asked to save again).
   */
  credentialKey: string | null;
  /** Remote assist: allow viewers to request control of a session. */
  assistEnabled: boolean;
  /** Remote assist: maximum control-lease duration. */
  assistMaxMs: number;
  /** Remote assist: auto-release after this much assistant inactivity. */
  assistIdleMs: number;
  /** Remote assist: how long an unanswered consent request waits. */
  assistConsentMs: number;
  /** Remote assist: what an unanswered consent request does at the timeout. */
  assistConsentDefault: 'allow' | 'deny';
  /** Remote assist: let the admin take control without owner consent (audited). */
  adminAssistBreakglass: boolean;
  /** Session-recording retention: newest recordings kept (drop-oldest). */
  recordingsMaxCount: number;
  /** Session-recording retention: total bytes kept. */
  recordingsMaxBytes: number;
  /** Session-recording retention: age limit, swept periodically. */
  recordingsTtlMs: number;
  /** Directory service base URL (DIRECTORY_URL); null = the feature is off. */
  directoryUrl: string | null;
  /** Bearer token the directory service requires (DIRECTORY_TOKEN). */
  directoryToken: string | null;
  /** How often the entry list is re-synced into the connection menu. */
  directorySyncMs: number;
  /** Per-request timeout for directory service calls. */
  directoryTimeoutMs: number;
  /** Enforce CA validation on the directory service TLS certificate. */
  directoryTlsRejectUnauthorized: boolean;
  /** Connection settings every directory entry inherits (DIRECTORY_TEMPLATE_*). */
  directoryTemplate: DirectoryTemplate;
}

/**
 * The template every directory entry is materialized with: all connection
 * settings a SystemInput carries, with name/description as {name}/{host}
 * substitution patterns. The directory itself only ever supplies identity
 * (its entry id), reachability (host, and optionally port/TLS) and - at
 * session start, never in the menu - the sign-on credential.
 */
export interface DirectoryTemplate {
  name: string;
  description: string;
  port: number;
  ssl: boolean;
  termType: string;
  codePage: string;
  devPrefix: string | null;
  /** Sessions request no device name: the host assigns the display. */
  noDeviceName: boolean;
  proxyHost: string | null;
  proxyPort: number | null;
  proxyUser: string | null;
  proxyPass: string | null;
  printerEnabled: boolean;
  printerDeviceName: string | null;
  printerMode: 'text' | 'raw';
  recording: boolean;
}

const bool = (v: string | undefined, def: boolean): boolean => {
  if (v === undefined || v === '') return def;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
};

/** Integer clamped to [min, max] - for knobs with a sane operating range. */
const clampInt = (v: string | undefined, min: number, max: number, def: number): number => {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isInteger(n) ? Math.max(min, Math.min(max, n)) : def;
};

const int = (v: string | undefined, def: number): number => {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : def;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const codePage = (env.IBM_I_CODEPAGE ?? 'cp037').toLowerCase();
  if (!Ebcdic.availablePages().includes(codePage)) {
    throw new Error(
      `IBM_I_CODEPAGE=${codePage} is not supported. Available: ${Ebcdic.availablePages().join(', ')}`
    );
  }
  const termType = (env.IBM_I_TERM_TYPE ?? 'IBM-3477-FC').toUpperCase();
  if (!(TERM_TYPES as readonly string[]).includes(termType)) {
    throw new Error(
      `IBM_I_TERM_TYPE=${termType} is not supported. Available: ${TERM_TYPES.join(', ')}`
    );
  }

  const devPrefix = env.IBM_I_DEV_PREFIX;
  const adminPin = env.ADMIN_PIN?.trim() || null;
  if (adminPin !== null && adminPin.length < 4) {
    throw new Error('ADMIN_PIN must be at least 4 characters (or empty to disable administration)');
  }

  const credentialKey = env.CREDENTIAL_KEY?.trim() || null;
  if (credentialKey !== null && credentialKey.length < 32) {
    throw new Error('CREDENTIAL_KEY must be at least 32 characters (e.g. `openssl rand -base64 32`), or empty to disable saved sign-ons');
  }
  if (credentialKey !== null && !env.TRUSTED_USER_HEADER?.trim()) {
    console.warn('[config] CREDENTIAL_KEY set without TRUSTED_USER_HEADER - saved sign-ons stay off (they are per edge identity)');
  }

  // Directory service (optional): menu entries + auto sign-on credentials
  // served by a small HTTPS microservice in front of an existing database.
  const directoryUrl = env.DIRECTORY_URL?.trim() || null;
  const directoryToken = env.DIRECTORY_TOKEN?.trim() || null;
  if (directoryUrl !== null && !/^https?:\/\//i.test(directoryUrl)) {
    throw new Error('DIRECTORY_URL must be an http(s) URL (e.g. https://directory.internal:8443)');
  }
  if (directoryUrl !== null && directoryToken === null) {
    console.warn(
      '[config] DIRECTORY_URL set without DIRECTORY_TOKEN - the directory service will be called unauthenticated'
    );
  }
  const dirTerm = (env.DIRECTORY_TEMPLATE_TERM_TYPE ?? termType).toUpperCase();
  if (directoryUrl !== null && !(TERM_TYPES as readonly string[]).includes(dirTerm)) {
    throw new Error(
      `DIRECTORY_TEMPLATE_TERM_TYPE=${dirTerm} is not supported. Available: ${TERM_TYPES.join(', ')}`
    );
  }
  const dirCp = (env.DIRECTORY_TEMPLATE_CODEPAGE ?? codePage).toLowerCase();
  if (directoryUrl !== null && !Ebcdic.availablePages().includes(dirCp)) {
    throw new Error(
      `DIRECTORY_TEMPLATE_CODEPAGE=${dirCp} is not supported. Available: ${Ebcdic.availablePages().join(', ')}`
    );
  }
  const ibmProxyHost = env.IBM_I_PROXY_HOST?.trim() || null;
  const ibmProxyPort = int(env.IBM_I_PROXY_PORT, 1080);
  const ibmProxyUser = env.IBM_I_PROXY_USER?.trim() || null;
  const ibmProxyPassword = env.IBM_I_PROXY_PASSWORD ?? null;
  // Directory hosts route through the DIRECTORY_TEMPLATE_PROXY_* proxy;
  // when the template sets none they fall back to the IBM_I_PROXY_* one (the
  // proxy the seed system uses), so a single-proxy deployment configures it
  // exactly once and directory hosts stop connecting directly by accident.
  const dirProxyHost = env.DIRECTORY_TEMPLATE_PROXY_HOST?.trim() || null;
  const dirProxyUser = env.DIRECTORY_TEMPLATE_PROXY_USER?.trim() || null;
  const dirProxyPass = env.DIRECTORY_TEMPLATE_PROXY_PASSWORD ?? null;
  return {
    port: int(env.PORT, 8080),
    host: env.HOST ?? '0.0.0.0',
    ibmHost: env.IBM_I_HOST ?? '127.0.0.1',
    ibmPort: int(env.IBM_I_PORT, 23),
    ibmSsl: bool(env.IBM_I_SSL, false),
    negotiateTimeoutMs: clampInt(env.IBM_I_NEGOTIATE_TIMEOUT_MS, 0, 10 * 60 * 1000, 60_000),
    ibmProxyHost,
    ibmProxyPort,
    ibmProxyUser,
    ibmProxyPassword,
    tlsRejectUnauthorized: bool(env.IBM_I_TLS_REJECT_UNAUTHORIZED, false),
    codePage,
    termType,
    mouseGui: ['1', 'true'].includes((env.IBM_I_MOUSE_GUI ?? '').toLowerCase()),
    // 8 records is not enough to diagnose a stuck screen after sign-on
    // flows - default to a few hundred (bounded, ~1 KB per record).
    traceRecords: clampInt(env.IBM_I_TRACE_RECORDS, 8, 5000, 200),
    traceConsole: bool(env.IBM_I_TRACE_CONSOLE, true),
    devPrefix: devPrefix === undefined || devPrefix === '' ? null : devPrefix.toUpperCase(),
    allowCustomHost: bool(env.ALLOW_CUSTOM_HOST, false),
    adminPin,
    dbPath: env.WEB5250_DB ?? 'data/web5250.db',
    wsPingIntervalMs: int(env.WS_PING_INTERVAL_MS, 30000),
    // Grace = interval x misses (default 2 min): wide enough that a browser
    // whose keepalive timers slipped (throttled tab, slow proxy) survives;
    // a vanished browser still frees its iSeries session promptly.
    wsPingMaxMisses: int(env.WS_PING_MAX_MISSES, 4),
    // Five minutes covers a refresh, a lost Wi-Fi link or moving a split-view
    // pane into its own window; 0 restores the strict close-equals-teardown
    // model (and the E2E suites run that way to keep their assumptions).
    sessionGraceMs: clampInt(env.SESSION_GRACE_MS, 0, 24 * 60 * 60 * 1000, 300000),
    autoSignOnUser: env.AUTO_SIGNON_USER?.trim() || null,
    autoSignOnPassword: env.AUTO_SIGNON_PASSWORD ?? null,
    frameAncestors: env.FRAME_ANCESTORS?.trim() || null,
    showDiagButton: bool(env.SHOW_DIAG_BUTTON, false),
    allowHostUrlOpen: bool(env.ALLOW_HOST_URL_OPEN, true),
    ibmPrinterEnabled: bool(env.IBM_I_PRINTER_ENABLED, false),
    ibmPrinterDeviceName: (env.IBM_I_PRINTER_DEVNAME?.trim().toUpperCase() || 'WEB5250P').slice(0, 10),
    ibmPrinterMode: env.IBM_I_PRINTER_MODE === 'raw' ? 'raw' : 'text',
    // Five minutes covers the gap between one user leaving and the next
    // arriving; 0 restores the always-on model (and the printer E2E suite
    // runs that way to keep its no-session assumptions).
    printerIdleMs: clampInt(env.PRINTER_IDLE_MS, 0, 24 * 60 * 60 * 1000, 5 * 60 * 1000),
    printjobsMaxCount: clampInt(env.PRINTJOBS_MAX_COUNT, 1, 10000, 200),
    printjobsMaxBytes: clampInt(env.PRINTJOBS_MAX_BYTES, 1024, 16 * 1024 * 1024 * 1024, 100 * 1024 * 1024),
    printjobsTtlMs: clampInt(env.PRINTJOBS_TTL_MS, 60_000, 365 * 24 * 60 * 60 * 1000, 30 * 24 * 60 * 60 * 1000),
    auditTtlMs: clampInt(env.AUDIT_TTL_MS, 60_000, 365 * 24 * 60 * 60 * 1000, 30 * 24 * 60 * 60 * 1000),
    // HTTP header names arrive case-insensitively; normalize once here.
    trustedUserHeader: env.TRUSTED_USER_HEADER?.trim().toLowerCase() || null,
    credentialKey,
    assistEnabled: bool(env.ASSIST_ENABLED, true),
    assistMaxMs: clampInt(env.ASSIST_MAX_MS, 10_000, 24 * 60 * 60 * 1000, 30 * 60 * 1000),
    assistIdleMs: clampInt(env.ASSIST_IDLE_MS, 10_000, 24 * 60 * 60 * 1000, 5 * 60 * 1000),
    assistConsentMs: clampInt(env.ASSIST_CONSENT_TIMEOUT_MS, 5_000, 24 * 60 * 60 * 1000, 30_000),
    assistConsentDefault: env.ASSIST_CONSENT_DEFAULT?.trim().toLowerCase() === 'deny' ? 'deny' : 'allow',
    adminAssistBreakglass: bool(env.ADMIN_ASSIST_BREAKGLASS, false),
    recordingsMaxCount: clampInt(env.RECORDINGS_MAX_COUNT, 1, 10000, 200),
    recordingsMaxBytes: clampInt(
      env.RECORDINGS_MAX_BYTES,
      1024,
      64 * 1024 * 1024 * 1024,
      500 * 1024 * 1024
    ),
    recordingsTtlMs: clampInt(env.RECORDINGS_TTL_MS, 60_000, 365 * 24 * 60 * 60 * 1000, 30 * 24 * 60 * 60 * 1000),
    directoryUrl,
    directoryToken,
    directorySyncMs: clampInt(env.DIRECTORY_SYNC_INTERVAL_MS, 15_000, 24 * 60 * 60 * 1000, 300_000),
    directoryTimeoutMs: clampInt(env.DIRECTORY_TIMEOUT_MS, 1_000, 30_000, 5_000),
    directoryTlsRejectUnauthorized: bool(env.DIRECTORY_TLS_REJECT_UNAUTHORIZED, true),
    directoryTemplate: {
      name: env.DIRECTORY_TEMPLATE_NAME?.trim() || '{name}',
      description: env.DIRECTORY_TEMPLATE_DESCRIPTION ?? '',
      port: int(env.DIRECTORY_TEMPLATE_PORT, 23),
      ssl: bool(env.DIRECTORY_TEMPLATE_SSL, false),
      termType: dirTerm,
      codePage: dirCp,
      devPrefix:
        env.DIRECTORY_TEMPLATE_DEV_PREFIX === undefined || env.DIRECTORY_TEMPLATE_DEV_PREFIX.trim() === ''
          ? null
          : env.DIRECTORY_TEMPLATE_DEV_PREFIX.trim().toUpperCase(),
      proxyHost: dirProxyHost ?? ibmProxyHost,
      proxyPort: dirProxyHost
        ? int(env.DIRECTORY_TEMPLATE_PROXY_PORT, 1080)
        : ibmProxyHost
          ? ibmProxyPort
          : null,
      proxyUser: dirProxyUser ?? ibmProxyUser,
      proxyPass: dirProxyPass ?? ibmProxyPassword,
      printerEnabled: bool(env.DIRECTORY_TEMPLATE_PRINTER_ENABLED, false),
      printerDeviceName: env.DIRECTORY_TEMPLATE_PRINTER_DEVNAME?.trim().toUpperCase() || null,
      printerMode: env.DIRECTORY_TEMPLATE_PRINTER_MODE === 'raw' ? 'raw' : 'text',
      recording: bool(env.DIRECTORY_TEMPLATE_RECORDING, false),
      noDeviceName: bool(env.DIRECTORY_TEMPLATE_NO_DEV_NAME, false)
    }
  };
}

const DEV_CHARS = /^[A-Z0-9#$@_]+$/;

/** Build a device name from the configured prefix, staying within 10 chars. */
export function makeDeviceName(prefix: string | null, explicit?: string | null): string | null {
  const candidate = (explicit ?? '').trim().toUpperCase();
  if (candidate) {
    if (candidate.length > 10 || !DEV_CHARS.test(candidate)) return null;
    return candidate;
  }
  if (!prefix) return null;
  const rnd = Math.random().toString(36).slice(2, 8).toUpperCase();
  return (prefix + rnd).slice(0, 10);
}
