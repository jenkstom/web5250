// Negotiation probe: try several TN5250 handshakes against one host and
// report which of them gets a first 5250 record.
//
// For a session that answers the telnet negotiation and then never receives a
// screen, the variants change one thing at a time - the device-name request,
// the NEW-ENVIRON reply, who opens the negotiation - so one run names what
// that host is waiting for. Self-contained (own SOCKS5 client, nothing from
// the server): copy it next to the proxy and run it with any Node 18+.
//
// Usage:
//   node scripts/negotiation-probe.mjs <host> [port] [user:pass@]proxy-host:proxy-port
//     --name <dev>       device name for the variants that request one (default PROBE1)
//     --term <type>      terminal type to announce (default IBM-3477-FC)
//     --variants <list>  comma-separated subset of: devname,fresh,empty,silent,kbd,initiate
//     --kbd <k,c,s>      KBDTYPE,CODEPAGE,CHARSET for the "kbd" variant (default USB,37,697)
//     --wait <sec>       how long to wait for the first 5250 data (default 30)
//     --gap <sec>        pause between variants, so the host reaps each session (default 3)
//
// Variants (all wait for the host to ask before answering, except "initiate"):
//   devname    request device <name> - what the gateway does today
//   fresh      request a brand-new device name
//   empty      no device name; answer the NEW-ENVIRON request with an empty IS (Linux tn5250)
//   silent     no device name; no NEW-ENVIRON reply (the gateway without a device name)
//   kbd        device <name> plus KBDTYPE/CODEPAGE/CHARSET (tn5250j)
//   initiate   send the client's WILL/DO offers up front, then device <name>
//
// Each variant is its own connection; its socket is closed before the next
// one starts. Timestamps count from the moment the transport is up.
import net from 'node:net';

const IAC = 255, DONT = 254, DO = 253, WONT = 252, WILL = 251, SB = 250, SE = 240, EOR = 0xef;
const OPT = { BINARY: 0, SGA: 3, TIMING: 6, TTYPE: 24, EOR: 25, NEWENV: 39 };
// NEW-ENVIRON's IS/SEND/VALUE/USERVAR (RFC 1572); SEND is also TERMINAL-TYPE's SEND (RFC 1091).
const NEWENV_IS = 0, NEWENV_SEND = 1, NEWENV_VALUE = 1, NEWENV_USERVAR = 3;

const VARIANTS = {
  devname: { desc: (o) => `request device ${o.name} (what the gateway does today)`, env: 'name' },
  fresh: { desc: (o) => `request a brand-new device name (${o.name})`, env: 'name', fresh: true },
  empty: { desc: () => 'no device name; empty NEW-ENVIRON IS reply (Linux tn5250)', env: 'empty' },
  silent: { desc: () => 'no device name; no NEW-ENVIRON reply (the gateway without a device name)', env: 'silent' },
  kbd: { desc: (o) => `device ${o.name} plus KBDTYPE/CODEPAGE/CHARSET ${o.kbd.join('/')} (tn5250j)`, env: 'kbd' },
  initiate: {
    desc: (o) => `client's WILL/DO offers up front, then device ${o.name}`,
    env: 'name',
    initiate: true
  }
};

// ---------------------------------------------------------------- arguments
function parseArgs(argv) {
  const o = {
    port: 23,
    proxy: null,
    name: 'PROBE1',
    term: 'IBM-3477-FC',
    variants: Object.keys(VARIANTS),
    kbd: ['USB', '37', '697'],
    wait: 30,
    gap: 3
  };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) fail(`option ${a} needs a value`);
      return argv[++i];
    };
    switch (a) {
      case '--name': o.name = value().toUpperCase(); break;
      case '--term': o.term = value(); break;
      case '--kbd': o.kbd = value().split(',').map((s) => s.trim()); break;
      case '--variants': o.variants = value().split(',').map((s) => s.trim()).filter(Boolean); break;
      case '--wait': o.wait = Number(value()); break;
      case '--gap': o.gap = Number(value()); break;
      default:
        if (a.startsWith('--')) fail(`unknown option ${a}`);
        positional.push(a);
    }
  }
  const [host, port, proxy] = positional;
  if (!host) {
    fail('usage: node scripts/negotiation-probe.mjs <host> [port] [user:pass@]proxy-host:proxy-port [...]');
  }
  if (port) o.port = Number(port);
  if (proxy) {
    const m = /^(?:([^:@/]+):([^@/]*)@)?([^:@/]+):(\d+)$/.exec(proxy);
    if (!m) fail(`proxy must look like host:port or user:pass@host:port, got ${proxy}`);
    o.proxy = { host: m[3], port: Number(m[4]), username: m[1], password: m[2] };
  }
  if (!/^[A-Z0-9#$@_]{1,10}$/.test(o.name)) fail(`--name must be 1-10 of [A-Z0-9#$@_], got ${o.name}`);
  if (!(o.wait > 0) || !(o.gap >= 0)) fail('--wait and --gap must be numbers of seconds (wait > 0, gap >= 0)');
  const unknown = o.variants.filter((v) => !(v in VARIANTS));
  if (!o.variants.length || unknown.length) fail(`unknown variant(s): ${unknown.join(', ') || '(none)'}`);
  if (o.kbd.length !== 3) fail('--kbd takes KBDTYPE,CODEPAGE,CHARSET');
  o.host = host;
  return o;
}

function fail(msg) {
  console.error(`negotiation-probe: ${msg}`);
  process.exit(2);
}

// ----------------------------------------------------------------- transport
const CONNECT_TIMEOUT_MS = 15000;

/** Direct TCP or a SOCKS5 CONNECT tunnel (RFC 1928, optional RFC 1929 auth). */
function openTransport(o) {
  if (!o.proxy) {
    return new Promise((resolve, reject) => {
      const sock = net.connect({ host: o.host, port: o.port });
      const timer = setTimeout(
        () => sock.destroy(new Error(`connect timeout after ${CONNECT_TIMEOUT_MS}ms`)),
        CONNECT_TIMEOUT_MS
      );
      sock.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      sock.once('connect', () => {
        clearTimeout(timer);
        resolve({ sock, preread: Buffer.alloc(0) });
      });
    });
  }

  const { host, port, username, password } = o.proxy;
  const haveCreds = username !== undefined || password !== undefined;
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port });
    const timer = setTimeout(
      () => sock.destroy(new Error(`connect timeout after ${CONNECT_TIMEOUT_MS}ms`)),
      CONNECT_TIMEOUT_MS
    );
    const deny = (msg) => {
      clearTimeout(timer);
      sock.destroy();
      reject(new Error(`proxy ${host}:${port}: ${msg}`));
    };
    sock.once('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`proxy ${host}:${port}: ${err.message}`));
    });
    sock.once('close', () => reject(new Error(`proxy ${host}:${port} closed the connection during the handshake`)));
    let stage = 'greeting';
    let buf = Buffer.alloc(0);
    const sendConnect = () => {
      const name = Buffer.from(o.host, 'utf8');
      sock.write(
        Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([o.port >> 8, o.port & 0xff])])
      );
      stage = 'connect';
    };
    sock.on('data', (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      for (;;) {
        if (stage === 'greeting') {
          if (buf.length < 2) return;
          if (buf[0] !== 5) return deny('not speaking SOCKS v5');
          const method = buf[1];
          buf = buf.subarray(2);
          if (method === 0x00) {
            sendConnect();
          } else if (method === 0x02) {
            if (!haveCreds) return deny('requires a username/password (none given)');
            const user = Buffer.from(username ?? '', 'utf8');
            const pass = Buffer.from(password ?? '', 'utf8');
            sock.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass]));
            stage = 'auth';
          } else if (method === 0xff) {
            return deny('accepts neither no-auth nor username/password');
          } else {
            return deny(`picked an auth method we do not speak (0x${method.toString(16)})`);
          }
        } else if (stage === 'auth') {
          if (buf.length < 2) return;
          if (buf[0] !== 1) return deny('malformed username/password reply');
          const status = buf[1];
          buf = buf.subarray(2);
          if (status !== 0) return deny('rejected the username/password');
          sendConnect();
        } else {
          // stage === 'connect': VER REP RSV ATYP BND.ADDR BND.PORT
          if (buf.length < 4) return;
          const atyp = buf[3];
          let addrLen;
          if (atyp === 1) addrLen = 4;
          else if (atyp === 4) addrLen = 16;
          else if (atyp === 3) {
            if (buf.length < 5) return;
            addrLen = 1 + buf[4];
          } else return deny(`unexpected bound-address type 0x${atyp.toString(16)}`);
          if (buf.length < 4 + addrLen + 2) return;
          const rep = buf[1];
          buf = buf.subarray(4 + addrLen + 2);
          if (rep !== 0) return deny(`CONNECT failed, reply 0x${rep.toString(16)}`);
          // Whatever follows the reply is the host's first bytes, not another
          // proxy message: stop parsing here and hand them to the session.
          clearTimeout(timer);
          sock.removeAllListeners('data');
          sock.removeAllListeners('error');
          sock.removeAllListeners('close');
          resolve({ sock, preread: buf });
          return;
        }
      }
    });
    const methods = haveCreds ? [0x00, 0x02] : [0x00];
    sock.write(Buffer.from([5, methods.length, ...methods]));
  });
}

// --------------------------------------------------------------- one session
/**
 * Telnet responder for one handshake variant; notes when 5250 data starts.
 * The byte loop carries its state across chunks, so a command or
 * sub-negotiation split over TCP segments is handled the same as a whole one.
 */
class Session {
  constructor(sock, o, variant, name) {
    this.sock = sock;
    this.o = o;
    this.variant = variant;
    this.name = name;
    this.t0 = Date.now();
    this.rx = 0;
    this.writes = 0;
    this.dataBytes = 0;
    this.records = 0;
    this.firstDataMs = null;
    this.lines = [];
    this.willed = new Set();
    this.did = new Set();
    this.ttypeSent = false;
    this.st = 'data';
    this.cmd = 0;
    this.sb = [];
    this.onFirstData = null;
  }

  log(line) {
    if (this.lines.length < 120) this.lines.push(`${String(Date.now() - this.t0).padStart(6)}ms ${line}`);
  }

  write(bytes) {
    this.writes++;
    this.log(`tx ${Buffer.from(bytes).toString('hex')}`);
    this.sock.write(Buffer.from(bytes));
  }

  /** The client's opening offers ("initiate"): everything a 5250 display needs. */
  start() {
    for (const [cmd, opt] of [
      [DO, OPT.SGA],
      [WILL, OPT.TTYPE],
      [WILL, OPT.EOR],
      [WILL, OPT.BINARY],
      [WILL, OPT.NEWENV],
      [DO, OPT.EOR],
      [DO, OPT.BINARY]
    ]) {
      this.write([IAC, cmd, opt]);
    }
  }

  receive(chunk) {
    this.rx += chunk.length;
    if (this.dataBytes === 0) {
      const hex = chunk.subarray(0, 96).toString('hex');
      this.log(`rx ${hex}${chunk.length > 96 ? '...' : ''}`);
    }
    for (const b of chunk) {
      switch (this.st) {
        case 'data':
          if (b === IAC) this.st = 'iac';
          else this.dataByte();
          break;
        case 'iac':
          this.afterIac(b);
          break;
        case 'opt':
          this.onCmd(this.cmd, b);
          this.st = 'data';
          break;
        case 'sb':
          if (b === IAC) this.st = 'sbIac';
          else this.sb.push(b);
          break;
        case 'sbIac':
          if (b === IAC) {
            this.sb.push(IAC); // an escaped 0xFF inside the sub-negotiation
            this.st = 'sb';
          } else if (b === SE) {
            this.onSb(this.sb);
            this.st = 'data';
          } else {
            // IAC followed by anything but SE still ends the sub-negotiation
            // and is the start of the next command.
            this.onSb(this.sb);
            this.afterIac(b);
          }
          break;
      }
    }
  }

  /** The byte after IAC; sets the next parse state itself. */
  afterIac(b) {
    if (b === IAC) {
      this.dataByte(); // an escaped 0xFF inside the data stream
      this.st = 'data';
    } else if (b === EOR) {
      this.records++;
      this.st = 'data';
    } else if (b === DO || b === DONT || b === WILL || b === WONT) {
      this.cmd = b;
      this.st = 'opt';
    } else if (b === SB) {
      this.sb = [];
      this.st = 'sb';
    } else {
      this.st = 'data'; // NOP, GA, AYT...: parameterless
    }
  }

  dataByte() {
    this.dataBytes++;
    if (this.firstDataMs === null) {
      this.firstDataMs = Date.now() - this.t0;
      this.onFirstData?.();
    }
  }

  /**
   * DO / DONT / WILL / WONT. Like the gateway (and tn5250j): accept the four
   * 5250 options, refuse the rest, refuse TIMING-MARK (RFC 2877 hosts then
   * keep the device-name negotiation open). "initiate" also accepts SGA and
   * echoes every offer the way tn5250 does; a host's WILL SGA is then the
   * confirmation of our own DO SGA and must not be answered with DONT.
   */
  onCmd(cmd, opt) {
    const initiate = Boolean(this.variant.initiate);
    const will = [OPT.TTYPE, OPT.EOR, OPT.BINARY, OPT.NEWENV, ...(initiate ? [OPT.SGA] : [])];
    const doIt = [OPT.EOR, OPT.BINARY, ...(initiate ? [OPT.SGA] : [])];
    if (cmd === DO) {
      if (opt === OPT.TIMING) return this.write([IAC, WONT, opt]);
      if (will.includes(opt)) {
        if (initiate || !this.willed.has(opt)) {
          this.willed.add(opt);
          this.write([IAC, WILL, opt]);
        }
        return;
      }
      return this.write([IAC, WONT, opt]);
    }
    if (cmd === WILL) {
      if (doIt.includes(opt)) {
        if (initiate || !this.did.has(opt)) {
          this.did.add(opt);
          this.write([IAC, DO, opt]);
        }
        return;
      }
      return this.write([IAC, DONT, opt]);
    }
    // DONT / WONT: the option is off again, so a later offer must be re-answered.
    (cmd === DONT ? this.willed : this.did).delete(opt);
  }

  onSb(bytes) {
    const [opt, qual] = bytes;
    if (opt === OPT.TTYPE && qual === NEWENV_SEND && !this.ttypeSent) {
      this.ttypeSent = true;
      this.write([IAC, SB, OPT.TTYPE, 0, ...Buffer.from(this.o.term, 'ascii'), IAC, SE]);
      return;
    }
    if (opt === OPT.NEWENV && qual === NEWENV_SEND) this.replyEnv();
  }

  /** The host's NEW-ENVIRON SEND: answer per the variant. */
  replyEnv() {
    const kind = this.variant.env;
    if (kind === 'silent') return;
    const out = [IAC, SB, OPT.NEWENV, NEWENV_IS];
    const userVar = (n, v) =>
      out.push(NEWENV_USERVAR, ...Buffer.from(n, 'ascii'), NEWENV_VALUE, ...Buffer.from(v, 'ascii'));
    // tn5250j's order. Every value here is plain ASCII, so none of the
    // RFC 1572 bytes (VAR, VALUE, ESC, USERVAR, IAC) can occur and need escaping.
    if (kind === 'kbd') for (const [i, n] of ['KBDTYPE', 'CODEPAGE', 'CHARSET'].entries()) userVar(n, this.o.kbd[i]);
    if (kind !== 'empty') userVar('DEVNAME', this.name);
    out.push(IAC, SE);
    this.write(out);
  }
}

// --------------------------------------------------------------------- main
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freshName = () => 'NP' + Math.random().toString(36).slice(2, 8).toUpperCase();

async function runVariant(o, key) {
  const variant = VARIANTS[key];
  const name = variant.fresh ? freshName() : o.name;
  const title = `${key}: ${variant.desc({ ...o, name })}`;
  console.log(`\n--- ${title} ---`);
  let sock;
  let preread;
  try {
    ({ sock, preread } = await openTransport(o));
  } catch (err) {
    console.log(`  could not connect: ${err.message}`);
    return { key, state: 'error', detail: err.message };
  }

  const s = new Session(sock, o, variant, name);
  s.sockError = null;
  sock.on('data', (c) => s.receive(c));
  sock.on('error', (err) => {
    s.sockError = err.message;
  });
  if (variant.initiate) s.start();
  // Bytes that shared a segment with the proxy's reply come before live data.
  if (preread.length) s.receive(preread);
  const outcome = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve('timeout'), o.wait * 1000);
    s.onFirstData = () => {
      clearTimeout(timer);
      setTimeout(() => resolve('data'), 1500); // let the first record finish
    };
    sock.once('close', () => {
      clearTimeout(timer);
      resolve(s.sockError ? 'error' : 'closed');
    });
  });
  for (const l of s.lines) console.log(`  ${l}`);
  sock.destroy();

  const secs = (ms) => `${(ms / 1000).toFixed(1)}s`;
  const after = secs(Date.now() - s.t0);
  const traffic = `rx ${s.rx}B, ${s.writes} writes`;
  if (outcome === 'data') {
    const detail = `first 5250 data after ${secs(s.firstDataMs)}, ${s.records} record(s) by ${after} (${traffic})`;
    console.log(`  got a screen: ${detail}`);
    return { key, state: 'data', detail };
  }
  const detail =
    outcome === 'error'
      ? `socket error after ${after}: ${s.sockError} (${traffic})`
      : outcome === 'closed'
        ? `host closed the connection after ${after} (${traffic})`
        : `no 5250 data within ${o.wait}s (${traffic})`;
  console.log(`  no screen: ${detail}`);
  return { key, state: 'none', detail };
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const via = o.proxy ? `SOCKS5 proxy ${o.proxy.host}:${o.proxy.port}` : 'a direct connection';
  console.log(`negotiation probe: ${o.host}:${o.port} via ${via}; terminal type ${o.term}`);
  const results = [];
  for (const [i, key] of o.variants.entries()) {
    if (i > 0) await sleep(o.gap * 1000);
    results.push(await runVariant(o, key));
  }
  console.log('\n=== summary ===');
  for (const r of results) {
    const mark = r.state === 'data' ? 'SCREEN ' : r.state === 'error' ? 'ERROR  ' : 'NO DATA';
    console.log(`  ${mark}  ${r.key.padEnd(10)} ${r.detail}`);
  }
  const working = results.filter((r) => r.state === 'data').map((r) => r.key);
  console.log(
    working.length
      ? `\nA screen arrived with: ${working.join(', ')}.`
      : '\nNo variant got a screen: the handshake alone does not explain it - look at the host side or the path.'
  );
}

main().catch((err) => {
  console.error(`negotiation-probe: ${err.message}`);
  process.exit(1);
});
