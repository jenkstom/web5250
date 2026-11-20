// Regression: the End key moves to the end of the TEXT in a field — one
// position past the last non-blank character — not to the field's last cell.
// Mirrors tn5250j endOfField(posSpace=true): a completely filled field goes
// to its last data cell; an all-blank field leaves the cursor alone (tn5250j
// moves start+1 there; IBM/PC5250 keeps the cursor put, which reads right).
// Usage: node scripts/end-key-test.mjs
import { Screen5250 } from '../src/server/tn5250/screen.ts';
import { Parser5250 } from '../src/server/tn5250/parser.ts';
import { Ebcdic } from '../src/server/tn5250/ebcdic.ts';

let failures = 0;
const check = (name, cond, detail = '') => {
  console.log(`  [${cond ? 'ok' : 'FAIL'}] ${name}${cond ? '' : ' - ' + detail}`);
  if (!cond) failures++;
};

const e = new Ebcdic('cp037');
const E = (s) => [...s].map((c) => e.uni2ebcdic(c));
const SBA = 0x11, SF = 0x1d, IC = 0x13;

const s = new Screen5250(e);
const parser = new Parser5250(s, { sendGds() {} }, e, (m) => console.log('   warn:', m));

function record() {
  // Clear unit, then a 20-character field at 20,6 (data cells 20,7 .. 20,26)
  // + RMD invite - the clear keeps repeated records independent.
  const commands = [
    0x04, 0x40,
    0x04, 0x11, 0x40, 0x04,
    SBA, 20, 6,
    SF, 0x20, 0x00, 0x14,
    IC, 20, 7,
    0x04, 0x52, 0x00, 0x00
  ];
  const body = [0x12, 0xa0, 0x00, 0x00, 0x04, 0x00, 0x00, 0x03, ...commands];
  return Buffer.from([((body.length + 2) >> 8) & 0xff, (body.length + 2) & 0xff, ...body]);
}
const cur = () => s.colOf(s.cursorPos);
parser.parse(record());
check('field ready (20 chars, cursor at first data cell)',
  s.fields.length === 1 && s.fields[0].length === 20 && cur() === 7);

// 1. End of text: type AB, End lands on the first blank after the text.
'AB'.split('').forEach((c) => s.typeChar(c));
s.endOfText();
check('End after typing AB -> one past the text (col 9)', cur() === 9, `col ${cur()}`);

// 2. Cursor elsewhere in the field: Home then End returns to end of text.
s.home();
check('Home puts the cursor at the first data cell', cur() === 7);
s.endOfText();
check('End from Home -> end of text (col 9)', cur() === 9, `col ${cur()}`);

// 3. End is idempotent at end of text.
s.endOfText();
check('End again stays put', cur() === 9, `col ${cur()}`);

// 4. Cursor parked in the trailing blanks gets pulled back to end of text.
s.arrow(0, 1); s.arrow(0, 1); s.arrow(0, 1); // into the blanks
check('cursor moved into the blanks (col 12)', cur() === 12, `col ${cur()}`);
s.endOfText();
check('End pulls the cursor back past the blanks (col 9)', cur() === 9, `col ${cur()}`);

// 5. Completely filled field: End goes to the last data cell (col 26).
'ABCDEFGHIJ'.split('').forEach((c) => s.typeChar(c)); // 10 more -> 12 chars
'KLMNOPQRST'.split('').forEach((c) => s.typeChar(c)); // fills to col 26
check('field full, cursor at last cell (col 26)', cur() === 26, `col ${cur()}`);
s.arrow(0, -1);
s.endOfText();
check('End in a full field -> last data cell (col 26)', cur() === 26, `col ${cur()}`);

// 6. All-blank field: End leaves the cursor alone.
parser.parse(record());
check('fresh field, cursor at first data cell', cur() === 7);
s.arrow(0, 1); s.arrow(0, 1); // drift into the blanks
s.endOfText();
check('End in an all-blank field leaves the cursor (col 9)', cur() === 9, `col ${cur()}`);

// 7. Text that ends with the field only part full again after retype.
'XY'.split('').forEach((c) => s.typeChar(c)); // cursor mid-field
s.endOfText();
check('End after re-typing over blanks -> one past the new text (col 11)',
  cur() === 11, `col ${cur()}`);

console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);
