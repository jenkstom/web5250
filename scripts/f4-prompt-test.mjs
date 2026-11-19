// Regression: PF keys (F4 prompting above all) must transmit modified field
// data. The host's SOH order carries per-PF-key "AID only" bits: a SET bit
// means the key replies with cursor + AID and NO field data; unset bits (and
// an SOH that omits them) leave every PF key transmitting data - tn5250j
// processStartOfHeaderOrder/dataIncluded(), which negates at the use site.
//
// This used to be parsed with the polarity inverted: IBM i's sign-on record
// sends the SOH flags all-zero (`01 07 00 00 00 19 00 00 00`, byte-for-byte
// from a live session), that zeroed every "data included" slot, and F4 on the
// main menu then went out as a bare AID. The host saw a BLANK command line,
// so "WRKOBJ" + F4 answered with the Major Command Groups menu instead of the
// prompt screen.
//
// Usage: node scripts/f4-prompt-test.mjs
import { Screen5250 } from '../src/server/tn5250/screen.ts';
import { Parser5250 } from '../src/server/tn5250/parser.ts';
import { Ebcdic } from '../src/server/tn5250/ebcdic.ts';
import { Tn5250Client } from '../src/server/tn5250/client.ts';

let failures = 0;
const check = (name, cond, detail = '') => {
  console.log(`  [${cond ? 'ok' : 'FAIL'}] ${name}${cond ? '' : ' - ' + detail}`);
  if (!cond) failures++;
};

const e = new Ebcdic('cp037');
const E = (s) => [...s].map((c) => e.uni2ebcdic(c));
const SBA = 0x11, SF = 0x1d, IC = 0x13;

// A client with its telnet layer stubbed: sendAid() runs for real and we
// capture the GDS payload it emits. No socket is ever opened (connect() is
// never called).
const sent = [];
const client = new Tn5250Client({
  host: '127.0.0.1', port: 1, ssl: false, tlsRejectUnauthorized: false,
  termType: 'IBM-3477-FC', deviceName: 'F4TEST', codePage: 'cp037'
});
client.telnet = { sendGds: (flags, opcode, payload) => sent.push(Buffer.from(payload ?? [])) };
client.onScreenChange = () => {};

const parser = new Parser5250(client.screen, { sendGds() {} }, e, (m) => console.log('   warn:', m));

function record(...streams) {
  const commands = streams.flat(3);
  const body = [0x12, 0xa0, 0x00, 0x00, 0x04, 0x00, 0x00, 0x03, ...commands];
  return Buffer.from([((body.length + 2) >> 8) & 0xff, (body.length + 2) & 0xff, ...body]);
}
const esc = (cmd, ...rest) => [0x04, cmd, ...rest];

// Main-menu-like write: WTD with the sign-on SOH (error line 25, PF flags as
// given), a command-line field at 20,6 and the cursor on its first data cell,
// followed by a READ MDT FIELDS invite.
function menuRecord(pfBytes = [0x00, 0x00, 0x00]) {
  return record(
    esc(0x11, 0x40, 0x04,
      [0x01, 0x07, 0x00, 0x00, 0x00, 0x19, ...pfBytes], // SOH order
      [SBA, 20, 6],
      [SF, 0x20, 0x00, 0x14], // command line, 20 chars
      [IC, 20, 7]),
    esc(0x52, 0x00, 0x00)
  );
}
const type = (s) => { for (const c of s) client.screen.typeChar(c); };

// ------------------------------------------------ 1. sign-on SOH (all zero)
console.log('\n1. IBM i sign-on SOH (all-zero PF flags) leaves every PF key carrying data');
parser.parse(menuRecord());
check('invite accepted', client.screen.waitingForInput === true && client.screen.fields.length === 1);
check('no key suppressed', client.screen.dataSuppressed.every((v) => v === false),
  JSON.stringify(client.screen.dataSuppressed));

type('WRKOBJ');
check('cursor after typing (mirrors the trace: 20,13)',
  client.screen.rowOf(client.screen.cursorPos) === 20 && client.screen.colOf(client.screen.cursorPos) === 13);

sent.length = 0;
check('F4 accepted', client.sendAid(0x34) === true);
const f4 = sent[0];
check('F4 payload carries cursor + AID + field data',
  f4.length === 3 + 3 + 6 &&
  f4[0] === 20 && f4[1] === 13 && f4[2] === 0x34 &&
  f4[3] === SBA && f4[4] === 20 && f4[5] === 7 &&
  Buffer.from(f4.subarray(6)).equals(Buffer.from(E('WRKOBJ'))),
  f4.toString('hex'));

parser.parse(menuRecord());
type('WRKOBJ');
sent.length = 0;
check('Enter still carries field data', (() => {
  client.sendAid(0xf1);
  const p = sent[0];
  return p[2] === 0xf1 && p.length > 6 && Buffer.from(p.subarray(6)).equals(Buffer.from(E('WRKOBJ')));
})(), sent[0]?.toString('hex'));

// --------------------- 2. SOH marks F4 "AID only" (byte 7, bit X'10' = PF4)
console.log('\n2. SOH bit SET suppresses exactly that key');
parser.parse(menuRecord([0x00, 0x00, 0x10]));
check('PF4 suppressed, rest untouched',
  client.screen.dataSuppressed[3] === true &&
  client.screen.dataSuppressed.filter((v) => v).length === 1,
  JSON.stringify(client.screen.dataSuppressed));
type('Q');
sent.length = 0;
client.sendAid(0x34);
check('F4 goes out as a bare AID (cursor + AID, no data)',
  sent[0].length === 3 && sent[0][2] === 0x34, sent[0]?.toString('hex'));

parser.parse(menuRecord([0x00, 0x00, 0x10]));
type('QRKOBJ'); // fresh cursor at the field start; overwrites the previous text
sent.length = 0;
client.sendAid(0x35);
check('F5 (unsuppressed) still carries data',
  sent[0].length > 6 && sent[0][2] === 0x35 && Buffer.from(sent[0].subarray(6)).equals(Buffer.from(E('QRKOBJ'))),
  sent[0]?.toString('hex'));

// --------------------------------- 3. byte order: PF1-8 last, PF17-24 first
console.log('\n3. PF flag byte order (byte5=PF17-24, byte6=PF9-16, byte7=PF1-8)');
parser.parse(menuRecord([0x80, 0x00, 0x80]));
check('PF1 and PF17 suppressed only',
  client.screen.dataSuppressed[0] === true && client.screen.dataSuppressed[16] === true &&
  client.screen.dataSuppressed.filter((v) => v).length === 2,
  JSON.stringify(client.screen.dataSuppressed));
type('XRKOBJ'); // fresh cursor at the field start; overwrites the previous text
sent.length = 0;
client.sendAid(0x31); // PF1 -> suppressed
check('F1 bare', sent[0].length === 3 && sent[0][2] === 0x31, sent[0]?.toString('hex'));
parser.parse(menuRecord([0x80, 0x00, 0x80]));
type('YRKOBJ'); // fresh cursor at the field start; overwrites the previous text
sent.length = 0;
client.sendAid(0x34); // PF4 -> untouched
check('F4 carries data',
  sent[0].length > 6 && sent[0][2] === 0x34 && Buffer.from(sent[0].subarray(6)).equals(Buffer.from(E('YRKOBJ'))),
  sent[0]?.toString('hex'));

console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);
