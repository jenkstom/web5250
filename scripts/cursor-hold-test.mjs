// Regression: the cursor must stay where the operator put it across a host
// rewrite that says so. Two rules of the 5250 Write To Display command were
// not implemented:
//
//   1. Control byte 2 bit 6 (X'40') is the "Leave Cursor" flag (IBM, 5250 Data
//      Stream Enhancements): "If bit 1 [this bit] is a 0, the cursor continues
//      to be moved to the system IC address on a Lock-to-Unlock keyboard
//      transition. If bit 1 is a 1, the cursor is not moved." A host that
//      rewrites a screen under the operator - an auto-refresh subfile - sets
//      it so the cursor is not pulled back to the insert-cursor home on every
//      rewrite. The emulator re-homed unconditionally, so a cursor-sensitive
//      key (F11 shifting "the subfile the cursor is in") acted on the home
//      subfile instead of the one on screen. A Move Cursor order (IC for
//      home, then MC for the position) is the explicit form of the same
//      thing: "unaffected by the Write to Display control character values
//      including the 'Leave Cursor' flag", and was overridden the same way.
//   2. SOH and CLEAR FORMAT TABLE start a new format table; the previous
//      format's Insert Cursor address goes with it (tn5250j clearTable,
//      lib5250's SOH handler). It survived here, so a rewrite that carries no
//      IC order of its own homed to the stale address instead of the new
//      format's first non-bypass field.
//
// Usage: node scripts/cursor-hold-test.mjs
import { Tn5250Client } from '../src/server/tn5250/client.ts';
import { Parser5250 } from '../src/server/tn5250/parser.ts';
import { Ebcdic } from '../src/server/tn5250/ebcdic.ts';

let failures = 0;
const check = (name, cond, detail = '') => {
  console.log(`  [${cond ? 'ok' : 'FAIL'}] ${name}${cond ? '' : ' - ' + detail}`);
  if (!cond) failures++;
};

const e = new Ebcdic('cp037');
const E = (s) => [...s].map((c) => e.uni2ebcdic(c));
const SBA = 0x11, SF = 0x1d, IC = 0x13, MC = 0x14;

// A client with its telnet layer stubbed: sendAid() runs for real and we
// capture the GDS payload it emits. No socket is ever opened.
const sent = [];
const client = new Tn5250Client({
  host: '127.0.0.1', port: 1, ssl: false, tlsRejectUnauthorized: false,
  termType: 'IBM-3477-FC', deviceName: 'CURSOR', codePage: 'cp037',
  consoleDiag: false // keep the capture in memory; no per-key diag lines here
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
const text = (row, col, str) => [SBA, row, col, ...E(str)];
// One-character option field: attribute byte at `col`, data cell at col + 1.
const option = (row, col) => [SBA, row, col, SF, 0x22, 0x00, 0x01];

/**
 * One write of a 27x132 split screen: a loads subfile (option fields on rows
 * 4..12) over a units subfile (rows 16..24), then a READ MDT FIELDS ALT
 * invite. `cc2` is the WTD's second control byte; `cursor` selects the
 * cursor orders the host appends.
 */
function writeScreen({ cc2 = 0x18, soh = true, cursor = [[IC, 4, 2]] } = {}) {
  parser.parse(
    record(
      esc(0x11, 0x00, cc2,
        ...(soh ? [[0x01, 0x07, 0x00, 0x00, 0x00, 0x19, 0x00, 0x00, 0x00]] : []),
        [SBA, 2, 5, SF, 0x26, 0x00, 0x02], // fast-path line, 2 enterable cells
        text(3, 2, 'Op  Order  St'),
        ...Array.from({ length: 9 }, (_, i) => option(4 + i, 1)),
        text(15, 2, 'Op  Stat  Unit'),
        ...Array.from({ length: 9 }, (_, i) => option(16 + i, 1)),
        ...cursor),
      esc(0x82, 0x00, 0x00)
    )
  );
}
const fresh = () => parser.parse(record(esc(0x20, 0x00))); // CLEAR UNIT ALTERNATE
const at = () => [s.rowOf(s.cursorPos), s.colOf(s.cursorPos)];
const f11 = () => {
  sent.length = 0;
  return client.sendAid(0x3b) ? sent[0].toString('hex') : 'REJECTED';
};

// ------------------------------------------------------------ 1. the flag
console.log('\n1. WTD control byte 2 bit 6 ("Leave Cursor"): the cursor is not moved');
fresh();
writeScreen({ cc2: 0x48 }); // unlock + leave cursor, IC 4,2
check('the IC order only sets Home: the cursor stays where it was', at().join() === '1,1', at().join());
check('F11 reports that position', f11() === '01013b', sent[0]?.toString('hex'));
check('Home still goes to the IC address', (() => { s.home(); return at().join() === '4,2'; })(), at().join());

fresh();
writeScreen(); // first draw, flag clear: the cursor goes to the IC cell
check('first draw: cursor on the IC cell', at().join() === '4,2', at().join());
s.clickTo(8, 40); // operator clicks the LOADS subfile
writeScreen({ cc2: 0x48 }); // auto-refresh rewrite: "cursor is not moved"
check('clicked loads row 8 survives the rewrite', at().join() === '8,40', at().join());
check('F11 reports the row the operator is on', f11() === '08283b', sent[0]?.toString('hex'));

fresh();
writeScreen();
s.clickTo(20, 40); // the UNITS subfile this time
writeScreen({ cc2: 0x78 }); // same flag with blink reset/set
check('clicked units row 20 survives the rewrite', at().join() === '20,40', at().join());
check('F11 reports the units row', f11() === '14283b', sent[0]?.toString('hex'));

console.log('\n2. Control: flag clear, the cursor moves to the IC position (spec)');
fresh();
writeScreen();
s.clickTo(8, 40);
writeScreen({ cc2: 0x18 });
check('cursor pulled back to the IC cell', at().join() === '4,2', at().join());
check('F11 reports the IC row', f11() === '04023b', sent[0]?.toString('hex'));

console.log('\n3. The flag belongs to one write');
fresh();
writeScreen();
s.clickTo(8, 40);
writeScreen({ cc2: 0x48 }); // held
writeScreen({ cc2: 0x18 }); // next rewrite without it homes again
check('a later ordinary rewrite homes again', at().join() === '4,2', at().join());

console.log('\n4. Move Cursor: home, then the position the host restores');
fresh();
writeScreen();
writeScreen({ cc2: 0x48, cursor: [[IC, 4, 2], [MC, 18, 2]] });
check('cursor at the MC cell, not the IC cell', at().join() === '18,2', at().join());
check('F11 reports the MC row', f11() === '12023b', sent[0]?.toString('hex'));
check('Home key still goes to the IC address', (() => { s.home(); return at().join() === '4,2'; })(), at().join());

// ------------------------------------------------- 5. new format, new home
console.log('\n5. SOH starts a new format table: the old IC address is forgotten');
fresh();
writeScreen({ cursor: [[IC, 16, 2]] }); // first write homes on the units subfile
check('IC on write: cursor at 16,2', at().join() === '16,2', at().join());
writeScreen({ cursor: [] }); // rewrite with SOH and no IC order
check('no IC in the new format: first non-bypass field wins', at().join() === '2,6', at().join());

fresh();
writeScreen({ cursor: [[IC, 16, 2]] });
writeScreen({ cursor: [[IC, 4, 2]] }); // new format with its own IC
check('new format IC is honoured', at().join() === '4,2', at().join());

console.log('\n6. CLEAR FORMAT TABLE clears the IC address too');
fresh();
writeScreen();
parser.parse(record(esc(0x50))); // CLEAR FORMAT TABLE
parser.parse(record(esc(0x11, 0x00, 0x18, [SBA, 25, 2, SF, 0x22, 0x00, 0x03])));
parser.parse(record(esc(0x82, 0x00, 0x00)));
check('different screen: cursor in its only field, not the old IC', at().join() === '25,3', at().join());
check('F11 follows', f11() === '19033b', sent[0]?.toString('hex'));

console.log('\n7. Sign-on shape still homes to the first enterable field');
fresh();
parser.parse(
  record(
    esc(0x11, 0x00, 0x18,
      [0x01, 0x07, 0x00, 0x00, 0x00, 0x19, 0x00, 0x00, 0x00],
      [SBA, 6, 52, SF, 0x26, 0x00, 0x0a], // User
      [SBA, 7, 52, SF, 0x27, 0x00, 0x0a]), // Password
    esc(0x52, 0x00, 0x00)
  )
);
check('cursor in the User field (6,53)', at().join() === '6,53', at().join());

check('no negative response was sent', negative.length === 0, negative.join(','));

console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);
