// Regression: the Diag trace must not carry a password. The per-session
// capture logs every outgoing AID record, field data included - and the text
// typed into a non-display field went into that log as plain hex, so a Diag
// export from a sign-on (and the container log when IBM_I_TRACE_CONSOLE is
// on) held the password in the clear. The log now shows non-display field
// data as same-length filler; the host still gets the real bytes.
//
// Usage: node scripts/diag-redact-test.mjs
import { Tn5250Client } from '../src/server/tn5250/client.ts';
import { Parser5250 } from '../src/server/tn5250/parser.ts';
import { Ebcdic } from '../src/server/tn5250/ebcdic.ts';

let failures = 0;
const check = (name, cond, detail = '') => {
  console.log(`  [${cond ? 'ok' : 'FAIL'}] ${name}${cond ? '' : ' - ' + detail}`);
  if (!cond) failures++;
};

const e = new Ebcdic('cp037');
const E = (s) => Buffer.from([...s].map((c) => e.uni2ebcdic(c)));
const SBA = 0x11, SF = 0x1d;

// A client with its telnet layer stubbed: the AID send paths run for real and
// we capture the GDS payload each one emits. No socket is ever opened. No
// inbound-record capture, so the Diag holds only the lines under test.
const sent = [];
const client = new Tn5250Client({
  host: '127.0.0.1', port: 1, ssl: false, tlsRejectUnauthorized: false,
  termType: 'IBM-3477-FC', deviceName: 'QDSIGNON', codePage: 'cp037',
  consoleDiag: false, traceRecords: 0
});
client.telnet = { sendGds: (flags, opcode, payload) => sent.push(Buffer.from(payload ?? [])) };
client.onScreenChange = () => {};
const s = client.screen;
const negative = [];
const parser = new Parser5250(
  s,
  { sendGds: (flags) => { if (flags & 0x80) negative.push(flags); } },
  e,
  (m) => console.log('   warn:', m)
);

function record(...streams) {
  const commands = streams.flat(4);
  const body = [0x12, 0xa0, 0x00, 0x00, 0x04, 0x00, 0x00, 0x03, ...commands];
  return Buffer.from([((body.length + 2) >> 8) & 0xff, (body.length + 2) & 0xff, ...body]);
}
const esc = (cmd, ...rest) => [0x04, cmd, ...rest];
const field = (row, col, attr, len) => [SBA, row, col, SF, 0x40, 0x20, attr, 0x00, len];
const type = (str) => { for (const ch of str) client.localKey('char', ch); };

const USER = 'TOMW', SECRET = 'ZQ7X9';
const secretHex = E(SECRET).toString('hex');
const filler = (n) => '5c'.repeat(n); // EBCDIC '*'

/**
 * QDSIGNON-shaped screen under the given read (0x52 = MDT fields only, 0x42 =
 * every field at full width): the user is typed, and the password when given.
 */
function signOn(read, secret = SECRET) {
  sent.length = 0;
  parser.parse(record(esc(0x20, 0x00))); // CLEAR UNIT ALTERNATE
  parser.parse(
    record(
      esc(0x11, 0x00, 0x18,
        [0x01, 0x07, 0x00, 0x00, 0x00, 0x19, 0x00, 0x00, 0x00],
        field(6, 52, 0x26, 0x0a), // User
        field(7, 52, 0x27, 0x0a)), // Password (non-display)
      esc(read, 0x00, 0x00)
    )
  );
  type(USER);
  client.localKey('tab');
  if (secret) type(secret);
}

/** Hex of the body in the last logged AID line, plus the record really sent. */
const lastAid = () => {
  const line = client
    .getDiagnostics()
    .split('\n')
    .findLast((l) => /aid 0x.. .*body=/.test(l));
  return { hex: line?.match(/body=([0-9a-f]*)/)?.[1] ?? null, wire: sent[0] };
};
const bodyLength = (wire) => wire.length - 3; // after cursor row, col and AID

console.log('\n1. READ MDT FIELDS (sign-on): the password reaches the host, not the log');
signOn(0x52);
check('Enter accepted', client.sendAid(0xf1), 'rejected');
{
  const { hex, wire } = lastAid();
  check('the wire record carries the real password', wire.includes(E(SECRET)));
  check('the log line was written', hex !== null);
  check('the log does not contain the password', hex !== null && !hex.includes(secretHex), hex);
  check('the user name is still readable in the log', hex.includes(E(USER).toString('hex')), hex);
  check('the password shows as same-length filler', hex.includes(filler(SECRET.length)), hex);
  check('the logged body is the same length as the real one',
    hex.length / 2 === bodyLength(wire), `${hex.length / 2} vs ${bodyLength(wire)}`);
}

console.log('\n2. READ INPUT FIELDS: every field at full width, password still masked');
signOn(0x42);
client.sendAid(0xf1);
{
  const { hex, wire } = lastAid();
  check('the wire record carries the real password', wire.includes(E(SECRET)));
  check('the log does not contain the password', hex !== null && !hex.includes(secretHex), hex);
  check('the password field is masked at full width', hex.includes(filler(10)), hex);
  check('the logged body is the same length as the real one',
    hex.length / 2 === bodyLength(wire), `${hex.length / 2} vs ${bodyLength(wire)}`);
}

console.log('\n3. Every AID path logs the masked form');
for (const [name, send] of [
  ['Enter', () => client.sendAid(0xf1)],
  ['Help', () => client.sendHelp()],
  ['Print', () => client.sendPrint()],
  ['host-programmed mouse AID', () => client.sendMouseAid(0x34)],
  ['mouse probe', () => client.sendMouseProbe(0x34, 6, 53)]
]) {
  signOn(0x52);
  send();
  const { hex, wire } = lastAid();
  check(`${name}: wire has the password, log does not`,
    wire.includes(E(SECRET)) && hex !== null && !hex.includes(secretHex), hex);
}

console.log('\n4. Nothing typed into the hidden field: nothing to mask');
signOn(0x52, '');
client.sendHelp();
{
  const { hex, wire } = lastAid();
  check('the wire body is just the user run', wire.length === 3 + 3 + USER.length, wire.toString('hex'));
  check('no filler appears', hex !== null && !hex.includes(filler(1)), hex);
}

check('no negative response was sent', negative.length === 0, negative.join(','));

console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);
