// 5250 screen buffer: cell planes, field table, OIA status and local
// (client-side) keyboard behaviour, mirroring the semantics tn5250j uses
// against real IBM i hosts.
import * as zlib from 'node:zlib';
import * as C from './constants.ts';
import type { Ebcdic } from './ebcdic.ts';

export type LockState = 'none' | 'system' | 'ii' | 'prog' | 'comm';

export interface Field {
  attr: number;
  startPos: number; // cell holding the attribute byte
  dataStart: number;
  length: number; // DATA cells only (the attribute cell is not counted)
  endPos: number; // last data cell
  ffw0: number;
  ffw1: number;
  fcw1: number;
  fcw2: number;
  mdt: boolean;
  fieldId: number;
  isBypass: boolean;
  shift: number; // FFW1 & 0x07
  autoEnter: boolean;
  toUpper: boolean;
  numeric: boolean; // shift 3
  signedNumeric: boolean; // shift 7
}

export interface OiaState {
  lock: LockState;
  insert: boolean;
  messageWait: boolean;
  errorCode: boolean;
}

/**
 * GUI window from CREATE WINDOW (5494 FR Table 15-12), anchored at the SBA
 * address (which addresses the top border row's left corner attribute).
 * The frame surrounds the depth×width work area per the FR figures:
 *   top row:    [attr][UL][width+2 border chars][UR][attr]
 *   work rows:  [attr][left][attr X'20'][work area][attr][right][attr]
 *   bottom row: [attr][LL][width+2 border chars][LR][attr]
 * i.e. a (depth+2)×(width+6) footprint. The leading attribute can be
 * overwritten by host data (the FR's "second left border attribute"
 * exception) and the 5494 clears the work area when the window is created.
 */
export interface WindowTitle {
  text: string;
  footer: boolean; // false = top border title, true = bottom border footer
  justify: 'left' | 'right' | 'center';
  /** Title attribute, or 0 to inherit the border attribute (FR 15-38). */
  attr: number;
}

export interface GuiWindow {
  row: number; // 1-based anchor (top border row, left corner attr col)
  col: number;
  depth: number; // rows inside the window
  width: number; // columns inside the window
  pullDown: boolean; // pull-down menu window: top row gets corners only
  restrictCursor: boolean;
  borderAttr: number;
  /** Border characters. GUI box glyphs unless the host specified its own. */
  chars: { ul: string; top: string; ur: string; left: string; right: string; ll: string; bottom: string; lr: string };
  title: WindowTitle | null;
  footer: WindowTitle | null;
  /** The covered cells (chars/attrs/attrPlace), for removal/restore. */
  saved: { pos: number[]; chars: string[]; attrs: number[]; attrPlace: boolean[] };
}

/**
 * Selection field from DEFINE SELECTION FIELD (5494 FR Table 15-18/15-19):
 * a host-defined choice list (pull-down menu) whose picks are returned as
 * [cursor row, cursor col, AID] + SBA(field+1) + 2-byte choice number.
 */
export interface SelectionChoice {
  row: number; // 1-based position of the choice's first text cell
  col: number;
  text: string;
  state: number; // choice-text flag byte 1: 0x40 = default selection, 0x80 = unavailable
}

export interface SelectionField {
  row: number; // anchor (leading choice text attribute cell)
  col: number;
  rows: number;
  cols: number;
  textSize: number;
  autoSelect: boolean;
  autoEnter: boolean;
  cancelAid: number;
  choices: SelectionChoice[];
}

interface ScreenSnapshot {
  rows: number;
  cols: number;
  chars: string[];
  attrs: number[];
  attrPlace: boolean[];
  fields: Field[];
  cursorPos: number;
  homePos: number;
  lastAttr: number;
}

let fieldIdSeq = 1;

/**
 * Border characters for GUI-capable displays (ACS conventions: the FR's
 * "GUI-like characters ... drawing a box around the window"). Displays
 * without them default to the plain characters (periods and colons).
 */
export const GUI_BORDER_CHARS = { ul: '┌', top: '─', ur: '┐', left: '│', right: '│', ll: '└', bottom: '─', lr: '┘' };
/** FR 15-40: default border characters for plain 5250 displays. */
export const PLAIN_BORDER_CHARS = { ul: '.', top: '.', ur: '.', left: ':', right: ':', ll: ':', bottom: '.', lr: ':' };

export class Screen5250 {
  rows = 24;
  cols = 80;
  chars: string[] = [];
  attrs: number[] = [];
  attrPlace: boolean[] = [];
  fields: Field[] = [];

  /** Stream write position (where WTD orders place data). */
  writePos = 0;
  lastAttr = 0x20;

  /** Visible cursor. */
  cursorPos = 0;
  homePos = 0;
  pendingInsert = false;
  /**
   * WTD control byte 2 bit 6 (X'40'), the "Leave Cursor" flag: set means the
   * cursor does NOT move when the keyboard unlocks (5494 Functions
   * Reference, WTD control characters). A host rewrites an auto-refresh
   * screen every few seconds while the operator works in it; with this flag
   * a real controller leaves the cursor where the operator put it (or where
   * a Move Cursor order sent it) instead of pulling it back to the
   * insert-cursor home.
   */
  cursorHold = false;

  insertMode = false;
  messageWait = false;
  lock: LockState = 'none';
  errorCodeActive = false;
  errorLineRow = 24; // 1-based row the host uses for error text
  private savedErrorRow: { chars: string[]; attrs: number[] } | null = null;

  waitingForInput = false;
  readType: number = C.CMD_READ_MDT_FIELDS;
  masterMDT = false;
  /**
   * PF1..PF24: the host's SOH order marked this key "AID only" - pressing it
   * replies with just the AID, carrying no field data. Default: every PF key
   * transmits data (tn5250j's dataIncluded[] is the inverse of this and is
   * negated at its use site; IBM i's sign-on SOH clears all 24 bits, which
   * must leave F4 prompting - the WRKOBJ-then-F4 flow - working).
   */
  dataSuppressed = new Array<boolean>(24).fill(false);

  dirty = new Set<number>();
  structureDirty = true;

  private snapshots: ScreenSnapshot[] = [];
  private readonly ebcdic: Ebcdic;

  constructor(ebcdic: Ebcdic) {
    this.ebcdic = ebcdic;
    this.setSize(24, 80);
  }

  // ------------------------------------------------------------------ basics
  get size(): number {
    return this.rows * this.cols;
  }

  rowOf(pos: number): number {
    return Math.floor(pos / this.cols) + 1;
  } // 1-based
  colOf(pos: number): number {
    return (pos % this.cols) + 1;
  } // 1-based
  posOf(row1: number, col1: number): number {
    return (row1 - 1) * this.cols + (col1 - 1);
  }

  markDirty(pos: number): void {
    this.dirty.add(pos);
  }

  setSize(rows: number, cols: number): void {
    this.rows = rows;
    this.cols = cols;
    this.clearAll();
  }

  /** CLEAR UNIT / CLEAR UNIT ALTERNATE: wipe cells, fields and OIA state. */
  clearAll(): void {
    const n = this.size;
    this.chars = new Array(n).fill(' ');
    this.attrs = new Array(n).fill(0x20);
    this.attrPlace = new Array(n).fill(false);
    this.fields = [];
    this.writePos = 0;
    this.cursorPos = 0;
    this.homePos = 0;
    this.pendingInsert = false;
    this.cursorHold = false;
    this.lastAttr = 0x20;
    this.masterMDT = false;
    this.waitingForInput = false;
    this.errorCodeActive = false;
    this.savedErrorRow = null;
    // Drop GUI constructs without restoring their covered cells: the buffer
    // was just wiped, and putting the pre-window region back would
    // resurrect stale content.
    this.dropWindow(false);
    this.selection = null;
    this.structureDirty = true;
  }

  /**
   * CLEAR FORMAT TABLE (and the SOH order, which rebuilds the table): drop
   * fields but keep text. The insert-cursor home goes with the format it
   * belonged to - the 5494 clears the previous Insert Cursor order here, as
   * tn5250j's clearTable and lib5250's SOH handler do. Keeping it would let
   * an IC order from the previous format win over the new one's default (the
   * first non-bypass field) on writes that carry no IC of their own.
   */
  clearFormatTable(): void {
    this.fields = [];
    this.pendingInsert = false;
    this.homePos = 0;
    this.structureDirty = true;
  }

  // ------------------------------------------------------- stream write ops
  setWritePos(row1: number, col1: number): boolean {
    if (row1 < 1 || row1 > this.rows || col1 < 1 || col1 > this.cols) return false;
    this.writePos = this.posOf(row1, col1);
    return true;
  }

  advanceWrite(n = 1): void {
    this.writePos = (this.writePos + n) % this.size;
  }

  /** Plain character write at the current write position. Characters never
   *  touch the attribute plane: an SF field's attribute covers exactly its
   *  own cells (set in addField) and bare attribute bytes propagate on their
   *  own - a label written right after a non-display field must stay visible
   *  (tn5250j keeps char and attribute planes separate).
   *
   *  A character DOES replace a field-attribute cell left over from an
   *  earlier format: hosts repaint without CLEAR UNIT (an RA-spaces erase
   *  plus new labels), and a real controller stores the character over the
   *  stale attribute. Swallowing it instead would strand the old cell mid-
   *  text (blank "holes" like "RE IEW UPDATE", stale chars where the write
   *  was dropped). The character takes the attribute of the run in effect,
   *  and the run continues past the destroyed cell - the attribute byte that
   *  started it had to stop its propagation there. */
  writeChar(ch: string): void {
    const pos = this.writePos;
    if (this.attrPlace[pos]) {
      this.attrPlace[pos] = false;
      this.attrs[pos] = this.lastAttr;
      let p = pos + 1;
      let guard = 0;
      while (p < this.size && !this.attrPlace[p] && this.attrs[p] !== this.lastAttr && guard++ < this.size) {
        this.attrs[p] = this.lastAttr;
        this.markDirty(p);
        p++;
      }
    }
    this.chars[pos] = ch;
    this.markDirty(pos);
    this.advanceWrite();
  }

  /**
   * Attribute byte write (0x20-0x3F arrives as data): occupies one cell,
   * sets the running attribute and propagates over following cells until
   * the next attribute cell (mirrors tn5250j setAttr).
   */
  writeAttribute(attr: number): void {
    this.lastAttr = attr;
    const start = this.writePos;
    this.attrPlace[start] = true;
    this.chars[start] = ' ';
    this.attrs[start] = attr;
    this.markDirty(start);
    this.advanceWrite();
    let pos = this.writePos;
    let guard = 0;
    while (pos < this.size && !this.attrPlace[pos] && this.attrs[pos] !== attr && guard++ < this.size) {
      this.attrs[pos] = attr;
      this.markDirty(pos);
      pos++;
    }
    this.writePos = start + 1 < this.size ? start + 1 : 0;
  }

  /** EBCDIC text byte from the host stream. */
  writeEbcdicByte(byte: number): void {
    if (byte === 0) {
      this.writeChar(' ');
    } else if (byte >= 0x40 && byte < 0xff) {
      this.writeChar(this.ebcdic.ebcdic2uni(byte));
    } else {
      // Control-range bytes are stored raw (dup char 0x1C etc).
      this.writeChar(String.fromCharCode(byte));
    }
  }

  /**
   * START FIELD order. `length` counts DATA cells only (5494 Functions
   * Reference; tn5250j/lib5250 agree) - the attribute byte occupies its own
   * cell at startPos ahead of them.
   */
  addField(attr: number, length: number, ffw0: number, ffw1: number, fcw1: number, fcw2: number): void {
    const startPos = this.writePos;
    const endPos = Math.min(startPos + length, this.size - 1);
    // A repeated SF at the same position redefines the existing field
    // (tn5250j existsAtPos) instead of stacking a stale duplicate.
    const existing = this.fields.find((f) => f.startPos === startPos);
    if (existing) {
      existing.attr = attr;
      existing.length = length;
      existing.endPos = endPos;
      existing.ffw0 = ffw0;
      existing.ffw1 = ffw1;
      existing.fcw1 = fcw1;
      existing.fcw2 = fcw2;
      existing.mdt = (ffw0 & C.FFW1_MDT) === C.FFW1_MDT;
      existing.isBypass = (ffw0 & C.FFW1_BYPASS) === C.FFW1_BYPASS;
      existing.shift = ffw0 & C.FFW1_SHIFT_MASK;
      existing.autoEnter = (ffw1 & C.FFW2_AUTO_ENTER) === C.FFW2_AUTO_ENTER;
      existing.toUpper = (ffw1 & C.FFW2_TO_UPPER) === C.FFW2_TO_UPPER;
      existing.numeric = (ffw0 & C.FFW1_SHIFT_MASK) === 3;
      existing.signedNumeric = (ffw0 & C.FFW1_SHIFT_MASK) === 7;
    }
    const field: Field =
      existing ??
      {
        attr,
        startPos,
        dataStart: startPos + 1,
        length,
        endPos,
        ffw0,
        ffw1,
        fcw1,
        fcw2,
        mdt: (ffw0 & C.FFW1_MDT) === C.FFW1_MDT,
        fieldId: fieldIdSeq++,
        isBypass: (ffw0 & C.FFW1_BYPASS) === C.FFW1_BYPASS,
        shift: ffw0 & C.FFW1_SHIFT_MASK,
        autoEnter: (ffw1 & C.FFW2_AUTO_ENTER) === C.FFW2_AUTO_ENTER,
        toUpper: (ffw1 & C.FFW2_TO_UPPER) === C.FFW2_TO_UPPER,
        numeric: (ffw0 & C.FFW1_SHIFT_MASK) === 3,
        signedNumeric: (ffw0 & C.FFW1_SHIFT_MASK) === 7
      };
    if (!existing) this.fields.push(field);
    if (field.mdt) this.masterMDT = true;

    // The SF attribute covers EXACTLY the attribute cell plus the field's
    // data cells; the cell after the field reverts to the default
    // attribute (tn5250j addField walks the field then setEndingAttr).
    // Propagating the attribute further would hide everything after a
    // non-display (password) field.
    const start = this.writePos;
    this.lastAttr = attr;
    this.attrPlace[start] = true;
    this.chars[start] = ' ';
    this.attrs[start] = attr;
    this.markDirty(start);
    for (let p = field.dataStart; p <= field.endPos && p < this.size; p++) {
      if (this.chars[p] === '\u0000') this.chars[p] = ' ';
      this.attrs[p] = attr;
      this.markDirty(p);
    }
    const after = field.endPos + 1;
    if (after < this.size && !this.attrPlace[after] && this.attrs[after] !== 0x20) {
      this.attrs[after] = 0x20; // initAttr default
      this.markDirty(after);
    }
    this.writePos = field.dataStart;
    this.structureDirty = true;
  }

  /** ROLL command (0x23): scroll a region of the screen. */
  roll(direction: number, topLine1: number, bottomLine1: number): void {
    const updown = direction & 0x80;
    const lines = direction & 0x7f;
    if (lines === 0) return;
    const { cols } = this;
    const start = this.posOf(topLine1, 1);
    const end = Math.min(this.posOf(bottomLine1, cols), this.size - 1);
    const shift = lines * cols;
    if (updown === 0) {
      for (let p = start; p <= end; p++) {
        const src = p + shift;
        if (src > end) {
          this.chars[p] = ' ';
        } else {
          this.chars[p] = this.chars[src];
          this.attrs[p] = this.attrs[src];
          this.attrPlace[p] = this.attrPlace[src];
        }
        this.markDirty(p);
      }
    } else {
      for (let p = end; p >= start; p--) {
        const src = p - shift;
        if (src < start) {
          this.chars[p] = ' ';
        } else {
          this.chars[p] = this.chars[src];
          this.attrs[p] = this.attrs[src];
          this.attrPlace[p] = this.attrPlace[src];
        }
        this.markDirty(p);
      }
    }
  }

  // ------------------------------------------------------------- save/restore
  saveScreen(): void {
    this.snapshots.push({
      rows: this.rows,
      cols: this.cols,
      chars: [...this.chars],
      attrs: [...this.attrs],
      attrPlace: [...this.attrPlace],
      fields: this.fields.map((f) => ({ ...f })),
      cursorPos: this.cursorPos,
      homePos: this.homePos,
      lastAttr: this.lastAttr
    });
    if (this.snapshots.length > 4) this.snapshots.shift();
  }

  restoreScreen(): void {
    const snap = this.snapshots.pop();
    if (!snap) return;
    this.rows = snap.rows;
    this.cols = snap.cols;
    this.chars = snap.chars;
    this.attrs = snap.attrs;
    this.attrPlace = snap.attrPlace;
    this.fields = snap.fields;
    this.cursorPos = snap.cursorPos;
    this.homePos = snap.homePos;
    this.lastAttr = snap.lastAttr;
    // RESTORE recreates the previous screen - GUI constructs drawn after
    // the save (the menu window) are gone (5494 FR ch. 15).
    this.clearGui();
    this.structureDirty = true;
  }

  /**
   * Save cookie for hosts that keep the screen image host-side: the full
   * presentation state, deflate-compressed. The cookie is handed to the host
   * on its image-save request and replayed verbatim inside a later RESTORE
   * SCREEN command, so its format only has to be readable here (ACS uses a
   * Java-serialized blob for the same exchange; the host treats both as
   * opaque bytes). Field tuples keep the wire form compact:
   * [attr, startPos, length, endPos, ffw0, ffw1, fcw1, fcw2, mdt, fieldId,
   *  isBypass, shift, autoEnter, toUpper, numeric, signedNumeric].
   */
  serializeSave(): Buffer {
    return Buffer.from(
      JSON.stringify({
        v: 1,
        rows: this.rows,
        cols: this.cols,
        chars: this.chars,
        attrs: this.attrs,
        attrPlace: this.attrPlace,
        cursorPos: this.cursorPos,
        homePos: this.homePos,
        writePos: this.writePos,
        lastAttr: this.lastAttr,
        mouse: this.mouseButtons.map((m) => [m.event, m.aid, m.moveCursor ? 1 : 0, m.queued ? 1 : 0]),
        fields: this.fields.map((f) => [
          f.attr,
          f.startPos,
          f.length,
          f.endPos,
          f.ffw0,
          f.ffw1,
          f.fcw1,
          f.fcw2,
          f.mdt ? 1 : 0,
          f.fieldId,
          f.isBypass ? 1 : 0,
          f.shift,
          f.autoEnter ? 1 : 0,
          f.toUpper ? 1 : 0,
          f.numeric ? 1 : 0,
          f.signedNumeric ? 1 : 0
        ])
      })
    );
  }

  /** Restore from a serializeSave() cookie; false when it is unusable. */
  restoreSavedImage(cookie: Buffer): boolean {
    try {
      const d = JSON.parse(zlib.inflateSync(cookie).toString()) as {
        v: number;
        rows: number;
        cols: number;
        chars: string[];
        attrs: number[];
        attrPlace: boolean[];
        cursorPos: number;
        homePos: number;
        writePos: number;
        lastAttr: number;
        mouse: number[][];
        fields: number[][];
      };
      const size = d.rows * d.cols;
      if (d.v !== 1 || !Array.isArray(d.chars) || d.chars.length !== size) return false;
      this.rows = d.rows;
      this.cols = d.cols;
      this.chars = d.chars;
      this.attrs = d.attrs;
      this.attrPlace = d.attrPlace;
      this.cursorPos = d.cursorPos;
      this.homePos = d.homePos;
      this.writePos = d.writePos;
      this.lastAttr = d.lastAttr;
      // Mouse programming belongs to the screen format: restoring an image
      // must bring back the bindings the saved screen carried.
      this.mouseButtons = (d.mouse ?? []).map((a) => ({
        event: a[0],
        aid: a[1],
        moveCursor: a[2] === 1,
        queued: a[3] === 1
      }));
      // The cookie predates any menu drawn after the save.
      this.clearGui();
      this.fields = d.fields.map((a) => ({
        attr: a[0],
        startPos: a[1],
        dataStart: a[1] + 1,
        length: a[2],
        endPos: a[3],
        ffw0: a[4],
        ffw1: a[5],
        fcw1: a[6],
        fcw2: a[7],
        mdt: a[8] === 1,
        fieldId: a[9],
        isBypass: a[10] === 1,
        shift: a[11],
        autoEnter: a[12] === 1,
        toUpper: a[13] === 1,
        numeric: a[14] === 1,
        signedNumeric: a[15] === 1
      }));
      this.structureDirty = true;
      return true;
    } catch {
      return false;
    }
  }

  // ------------------------------------------------------------------ fields
  fieldAt(pos: number): Field | null {
    for (const f of this.fields) {
      if (pos >= f.dataStart && pos <= f.endPos) return f;
    }
    return null;
  }

  firstInputField(): Field | null {
    return this.fields.find((f) => !f.isBypass) ?? null;
  }

  /** Move cursor to the next (dir=1) / previous (dir=-1) non-bypass field. */
  gotoField(dir: 1 | -1): boolean {
    const list = this.fields.filter((f) => !f.isBypass);
    if (list.length === 0) return false;
    // order by screen position starting from current cursor
    const sorted = [...list].sort((a, b) => a.startPos - b.startPos);
    let next: Field | undefined;
    if (dir === 1) {
      next = sorted.find((f) => f.startPos > this.cursorPos) ?? sorted[0];
    } else {
      // Backtab must skip the field the cursor is in: compare against the
      // field END (the current field's own start is always before the
      // cursor, which would re-home it onto itself). No earlier field means
      // wrap-around to the last one.
      const rev = [...sorted].reverse();
      next = rev.find((f) => f.endPos < this.cursorPos) ?? rev[0];
    }
    if (!next) return false;
    this.cursorPos = next.dataStart;
    return true;
  }

  fieldText(f: Field): string {
    let out = '';
    for (let p = f.dataStart; p <= f.endPos && p < this.size; p++) {
      out += this.chars[p] === ' ' || this.chars[p] === '\u0000' ? ' ' : this.chars[p];
    }
    return out;
  }

  private setFieldMDT(f: Field): void {
    f.mdt = true;
    this.masterMDT = true;
  }

  // ------------------------------------------------------------------ OIA
  oia(): OiaState {
    return {
      lock: this.lock,
      insert: this.insertMode,
      messageWait: this.messageWait,
      errorCode: this.errorCodeActive
    };
  }

  lockSystem(): void {
    this.lock = 'system';
  }

  unlock(): void {
    this.lock = 'none';
    this.errorCodeActive = false;
    if (this.savedErrorRow) {
      this.restoreErrorRow();
    }
  }

  /** Host WRITE ERROR CODE (0x21/0x22): keyboard inhibited until Reset. */
  beginErrorCode(fromCol1: number): void {
    if (!this.savedErrorRow) {
      const s = this.posOf(this.errorLineRow, 1);
      this.savedErrorRow = {
        chars: this.chars.slice(s, s + this.cols),
        attrs: this.attrs.slice(s, s + this.cols)
      };
    }
    this.errorCodeActive = true;
    this.lock = 'ii';
    this.writePos = this.posOf(this.errorLineRow, fromCol1);
    this.structureDirty = true;
  }

  private restoreErrorRow(): void {
    const saved = this.savedErrorRow;
    if (!saved) return;
    const s = this.posOf(this.errorLineRow, 1);
    for (let i = 0; i < this.cols; i++) {
      this.chars[s + i] = saved.chars[i];
      this.attrs[s + i] = saved.attrs[i];
      this.markDirty(s + i);
    }
    this.savedErrorRow = null;
  }

  /** RESET key: clear keyboard errors / inhibit. */
  reset(): void {
    if (this.errorCodeActive || this.lock === 'ii') {
      this.errorCodeActive = false;
      this.lock = 'none';
      this.restoreErrorRow();
    } else if (this.lock === 'system') {
      // X SYSTEM cannot be reset locally - waiting on host.
    } else {
      this.lock = 'none';
    }
  }

  // -------------------------------------------------------- cursor placement
  /** Attribute cells are never cursor-addressable; step off them. */
  normalizeCursor(): void {
    if (this.attrPlace[this.cursorPos]) {
      const next = this.cursorPos + 1;
      if (next < this.size) this.cursorPos = next;
    }
  }

  /** After WTD: place cursor per CC1 bits + IC/MC orders (5250 spec 14.6). */
  placeCursorAfterWrite(cc1NoMove: boolean): void {
    if (!cc1NoMove && this.pendingInsert && this.homePos >= 0) {
      this.cursorPos = this.homePos;
    } else if (!cc1NoMove) {
      this.cursorPos = this.firstInputField()?.dataStart ?? 0;
      this.homePos = this.cursorPos;
    }
    // cc1NoMove: keep cursor wherever the last IC/MC order put it.
    this.normalizeCursor();
  }

  /**
   * Read invite arrived: home the cursor per spec. The first input field is
   * selected ABSOLUTELY (not relative to the cursor): when the cursor
   * already sits in the first field - e.g. placed there by CC1 cursor
   * homing - a cursor-relative "next field" search would wrongly advance to
   * the second field (live QDSIGNONs send no IC order and start the cursor
   * in the PASSWORD field this way).
   */
  goHome(): void {
    if (this.pendingInsert && this.homePos > 0) {
      this.cursorPos = this.homePos;
    } else {
      const first = this.fields.find((f) => !f.isBypass);
      if (first) {
        this.cursorPos = first.dataStart;
        this.homePos = this.cursorPos;
      } else {
        this.cursorPos = 0;
        this.homePos = 0;
      }
    }
    this.normalizeCursor();
  }

  // ------------------------------------------------------------- mouse table
  /**
   * Host-programmed mouse events (5494 FR Programmable Mouse Buttons):
   * which AID to return for a mouse event on the current screen, and
   * whether the text cursor moves to the click first. Replaced wholesale
   * whenever the host resends the structured field (it does per format).
   */
  mouseButtons: { event: number; aid: number; moveCursor: boolean; queued: boolean }[] = [];

  setMouseButtons(table: { event: number; aid: number; moveCursor: boolean; queued: boolean }[]): void {
    this.mouseButtons = table;
    this.structureDirty = true; // browsers decide right-click vs local menu on it
  }

  mouseButtonFor(event: number): { aid: number; moveCursor: boolean; queued: boolean } | null {
    return this.mouseButtons.find((d) => d.event === event) ?? null;
  }

  // ----------------------------------------------------- GUI constructs (WDSF)
  // CREATE WINDOW / DEFINE SELECTION FIELD state (5494 FR ch. 15). The host
  // draws its right-click menus as a window plus a choice list; picks come
  // back as an Enter AID with the choice number. Both are cleared by CLEAR
  // UNIT/ALTERNATE and by RESTORE (the menu flow restores the pre-menu
  // screen), and replaced wholesale when redefined (paging re-sends them).
  guiWindow: GuiWindow | null = null;
  selection: SelectionField | null = null;

  /**
   * CREATE WINDOW (5494 FR 15-39): "creates the window borders" and "clears
   * the window area". The covered cells are saved first so REMOVE GUI
   * WINDOW / RESTORE can put the underlying screen back (a PWS keeps the
   * base screen alive behind the window; single-buffer emulators restore it
   * from this snapshot). A second CREATE WINDOW replaces the first one -
   * same place and size per the FR, or stacked on top of it.
   */
  setGuiWindow(win: Omit<GuiWindow, 'saved'>): void {
    this.dropWindow(true);
    this.guiWindow = { ...win, saved: this.saveRegion(win) };
    this.drawWindowFrame(this.guiWindow);
    this.structureDirty = true;
  }

  setSelection(sel: SelectionField | null): void {
    this.selection = sel;
    this.structureDirty = true;
  }

  /** REMOVE ALL GUI CONSTRUCTS / window removal / restore semantics. */
  clearGui(): void {
    const had = this.guiWindow !== null || this.selection !== null;
    this.dropWindow(true);
    this.selection = null;
    if (had) this.structureDirty = true;
  }

  /** Remove the window, optionally putting the covered cells back. */
  private dropWindow(restore: boolean): void {
    const win = this.guiWindow;
    this.guiWindow = null;
    if (win && restore) this.restoreRegion(win.saved);
  }

  /** Snapshot a window's full frame footprint (clamped to the screen). */
  private saveRegion(win: { row: number; col: number; depth: number; width: number }): GuiWindow['saved'] {
    const pos: number[] = [];
    const chars: string[] = [];
    const attrs: number[] = [];
    const attrPlace: boolean[] = [];
    const r0 = Math.max(1, win.row);
    const r1 = Math.min(this.rows, win.row + win.depth + 1);
    const c0 = Math.max(1, win.col);
    const c1 = Math.min(this.cols, win.col + win.width + 5);
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const p = this.posOf(r, c);
        pos.push(p);
        chars.push(this.chars[p]);
        attrs.push(this.attrs[p]);
        attrPlace.push(this.attrPlace[p]);
      }
    }
    return { pos, chars, attrs, attrPlace };
  }

  private restoreRegion(saved: GuiWindow['saved']): void {
    for (let i = 0; i < saved.pos.length; i++) {
      this.chars[saved.pos[i]] = saved.chars[i];
      this.attrs[saved.pos[i]] = saved.attrs[i];
      this.attrPlace[saved.pos[i]] = saved.attrPlace[i];
      this.markDirty(saved.pos[i]);
    }
  }

  /**
   * Draw the window frame into the cell planes (5494 FR 15-39/15-40 and
   * Figure 15-4: three-cell left/right borders [attr][char][attr], work
   * area cleared, pull-downs get top corners only). The border chars are
   * ordinary cells in the border attribute, so host data written into the
   * work area lands exactly where a real controller puts it - including
   * the FR's "leading attribute overwrites the second left border
   * attribute" case, which the live menu dialect relies on.
   */
  private drawWindowFrame(win: GuiWindow): void {
    const ch = win.chars;
    const b = win.borderAttr;
    // Attribute cell: occupies the position as a blank (never carries text).
    const attrCell = (r: number, c: number, attr: number): void => {
      if (r < 1 || r > this.rows || c < 1 || c > this.cols) return;
      const p = this.posOf(r, c);
      this.attrPlace[p] = true;
      this.chars[p] = ' ';
      this.attrs[p] = attr;
      this.markDirty(p);
    };
    const charCell = (r: number, c: number, char: string, attr: number): void => {
      if (r < 1 || r > this.rows || c < 1 || c > this.cols) return;
      const p = this.posOf(r, c);
      this.attrPlace[p] = false;
      this.chars[p] = char;
      this.attrs[p] = attr;
      this.markDirty(p);
    };

    const top = win.row;
    const bottom = win.row + win.depth + 1;
    const leftC = win.col;
    const rightC = win.col + win.width + 4; // right border character column

    if (win.pullDown) {
      // Top border row: corner characters only (the host's menu bar
      // separator line supplies the horizontal strokes; GUI displays use a
      // T-shaped junction, plain ones the vertical character - FR 15-36).
      const corner = ch === GUI_BORDER_CHARS ? '┬' : ch.left;
      charCell(top, leftC + 1, corner, b);
      charCell(top, rightC, corner, b);
    } else {
      attrCell(top, leftC, b);
      charCell(top, leftC + 1, ch.ul, b);
      for (let x = 0; x < win.width + 2; x++) charCell(top, leftC + 2 + x, ch.top, b);
      charCell(top, rightC, ch.ur, b);
      attrCell(top, rightC + 1, b);
    }

    // Work rows: [attr][left char][attr X'20'] work area [attr][right char][attr].
    // The X'20' cells terminate the border colour/highlight so the contents
    // stay normal (green) - FR "Left Border Attributes".
    for (let r = top + 1; r <= top + win.depth; r++) {
      attrCell(r, leftC, b);
      charCell(r, leftC + 1, ch.left, b);
      attrCell(r, leftC + 2, 0x20);
      attrCell(r, rightC - 1, b);
      charCell(r, rightC, ch.right, b);
      attrCell(r, rightC + 1, 0x20);
      // Clear the work area (the 5494 clears the window area on CREATE
      // WINDOW - "sometimes we do get the erase command, and sometimes we
      // don't", lib5250). Plain blanks: host writes must be able to land.
      for (let c = leftC + 3; c <= leftC + win.width + 2; c++) {
        if (c < 1 || c > this.cols) continue;
        const p = this.posOf(r, c);
        this.attrPlace[p] = false;
        this.chars[p] = ' ';
        this.attrs[p] = 0x20;
        this.markDirty(p);
      }
    }

    attrCell(bottom, leftC, b);
    charCell(bottom, leftC + 1, ch.ll, b);
    for (let x = 0; x < win.width + 2; x++) charCell(bottom, leftC + 2 + x, ch.bottom, b);
    charCell(bottom, rightC, ch.lr, b);
    attrCell(bottom, rightC + 1, b);

    if (win.title) this.writeWindowTitle(win, win.title);
    if (win.footer) this.writeWindowTitle(win, win.footer);
  }

  /**
   * Window title (top border) / footer (bottom border), FR Table 15-14 and
   * Figures 15-5..15-7: the text replaces border characters one position
   * inside the corner character; with its own attribute it is framed by an
   * attribute cell ahead of it and the border attribute after it. Titles
   * are ignored for pull-down windows.
   */
  private writeWindowTitle(win: GuiWindow, t: WindowTitle): void {
    if (win.pullDown && !t.footer) return;
    const row = t.footer ? win.row + win.depth + 1 : win.row;
    if (row < 1 || row > this.rows) return;
    // Text capacity: the width+2 border character run, minus the two
    // attribute cells when the title carries its own attribute.
    const cap = win.width + 2 - (t.attr !== 0 ? 2 : 0);
    const text = t.text.slice(0, Math.max(0, cap));
    if (text.length === 0) return;
    const len = text.length;
    // Border character run spans cols col+2 .. col+width+3; text ends one
    // position before the right corner for right-justified text (figs).
    let start: number;
    if (t.justify === 'left') start = win.col + 3;
    else if (t.justify === 'right') start = win.col + 3 + win.width - len;
    else start = win.col + 2 + Math.floor((win.width + 2 - len) / 2);

    const put = (c: number, char: string, attr: number, attrCell: boolean): void => {
      if (c < 1 || c > this.cols) return;
      const p = this.posOf(row, c);
      this.attrPlace[p] = attrCell;
      this.chars[p] = attrCell ? ' ' : char;
      this.attrs[p] = attr;
      this.markDirty(p);
    };
    if (t.attr !== 0) {
      put(start - 1, ' ', t.attr, true);
      for (let i = 0; i < len; i++) put(start + i, text[i], t.attr, false);
      put(start + len, ' ', win.borderAttr, true);
    } else {
      for (let i = 0; i < len; i++) put(start + i, text[i], win.borderAttr, false);
    }
  }

  // ---------------------------------------------------------- local key ops
  /** Returns false (with optional beep reason) when input is rejected. */
  canAcceptKeys(): boolean {
    return this.lock === 'none' && this.waitingForInput;
  }

  currentField(): Field | null {
    return this.fieldAt(this.cursorPos);
  }

  typeChar(ch: string): { ok: boolean; autoEnter: boolean } {
    const f = this.currentField();
    if (!f) return { ok: false, autoEnter: false };
    if (this.attrPlace[this.cursorPos]) return { ok: false, autoEnter: false };
    if (f.toUpper) ch = ch.toUpperCase();

    if (f.numeric || f.signedNumeric) {
      if (!/^[0-9.,+\- ]$/.test(ch)) return { ok: false, autoEnter: false };
    }

    const pos = this.cursorPos;
    if (this.insertMode) {
      // shift right within the field; refuse when the last cell is used
      if (this.chars[f.endPos] !== ' ' && this.chars[f.endPos] !== '\u0000') {
        return { ok: false, autoEnter: false };
      }
      for (let p = f.endPos; p > pos; p--) {
        this.chars[p] = this.chars[p - 1];
        this.attrs[p] = this.attrs[p - 1];
        this.markDirty(p);
      }
    }
    this.chars[pos] = ch;
    this.attrs[pos] = f.attr;
    this.markDirty(pos);
    this.setFieldMDT(f);

    const wasAtEnd = pos >= f.endPos;
    if (pos < f.endPos) this.cursorPos = pos + 1;

    // AUTO ENTER: filling the last position performs Field Exit + Enter.
    if (wasAtEnd && f.autoEnter) return { ok: true, autoEnter: true };
    return { ok: true, autoEnter: false };
  }

  fieldExit(): void {
    const f = this.currentField();
    if (!f) return;
    for (let p = this.cursorPos; p <= f.endPos; p++) {
      this.chars[p] = ' ';
      this.markDirty(p);
    }
    this.setFieldMDT(f);
    this.gotoField(1);
  }

  /** FIELD-: previous field when empty at start, else destructive backspace. */
  fieldMinus(): void {
    const f = this.currentField();
    if (!f) return;
    if (this.cursorPos === f.dataStart && this.fieldText(f).trim() === '') {
      this.gotoField(-1);
      return;
    }
    this.deleteBackward();
  }

  deleteBackward(): void {
    const f = this.currentField();
    if (!f) return;
    if (this.cursorPos <= f.dataStart) return;
    const pos = this.cursorPos - 1;
    for (let p = pos; p < f.endPos; p++) {
      this.chars[p] = this.chars[p + 1];
      this.markDirty(p);
    }
    this.chars[f.endPos] = ' ';
    this.markDirty(f.endPos);
    this.cursorPos = pos;
    this.setFieldMDT(f);
  }

  deleteKey(): void {
    const f = this.currentField();
    if (!f) return;
    for (let p = this.cursorPos; p < f.endPos; p++) {
      this.chars[p] = this.chars[p + 1];
      this.markDirty(p);
    }
    this.chars[f.endPos] = ' ';
    this.markDirty(f.endPos);
    this.setFieldMDT(f);
  }

  backspace(): void {
    const f = this.currentField();
    if (!f) return;
    if (this.cursorPos > f.dataStart) this.cursorPos--;
  }

  arrow(dr: number, dc: number): void {
    const r = this.rowOf(this.cursorPos) - 1 + dr;
    const c = this.colOf(this.cursorPos) - 1 + dc;
    if (r < 0 || r >= this.rows || c < 0 || c >= this.cols) return;
    const rowStart = this.posOf(r + 1, 1);
    const rowEnd = rowStart + this.cols - 1;
    // The cursor moves freely (real 5250s do not clamp it to the current
    // field - option-column lists are walked line by line with Up/Down).
    // Attribute cells are the only exception: step past them in the
    // direction of travel onto the next addressable cell of that row. A
    // left move that bumped right could never cross a field's attribute
    // cell and would strand the cursor at the next field's first data
    // cell (tn5250j walks straight through, into the field beyond it).
    const step = dc < 0 ? -1 : 1;
    let target = this.posOf(r + 1, c + 1);
    while (target >= rowStart && target <= rowEnd && this.attrPlace[target]) target += step;
    if (target < rowStart || target > rowEnd) return;
    this.cursorPos = target;
  }

  /**
   * Mouse click: park the cursor at the clicked cell, tn5250j-style - the
   * same freedom the arrow keys have (any field of the screen, not just the
   * current one; a 5250 keyboard cannot jump fields, the mouse can).
   * Attribute cells are stepped past exactly like arrow movement.
   */
  clickTo(row1: number, col1: number): boolean {
    if (row1 < 1 || row1 > this.rows || col1 < 1 || col1 > this.cols) return false;
    const rowEnd = this.posOf(row1, this.cols);
    let target = this.posOf(row1, col1);
    while (target <= rowEnd && this.attrPlace[target]) target++;
    if (target > rowEnd) return false;
    this.cursorPos = target;
    return true;
  }

  home(): void {
    this.cursorPos = this.homePos;
  }

  /**
   * END key: move to one position past the last non-blank character in the
   * field — the end of the *text*, not the end of the field (mirrors
   * tn5250j endOfField with posSpace=true). A completely filled field goes
   * to its last data cell; an all-blank field leaves the cursor alone (the
   * end-of-nothing case tn5250j treats as start+1, IBM as no move).
   */
  endOfText(): void {
    const f = this.currentField();
    if (!f) return;
    let end = f.endPos;
    while (end > f.dataStart && (this.chars[end] === ' ' || this.chars[end] === '\u0000')) end--;
    if (this.chars[end] === ' ' || this.chars[end] === '\u0000') return; // all blank
    this.cursorPos = end === f.endPos ? f.endPos : end + 1;
  }

  // ------------------------------------------------------ read response body
  /**
   * Build the field-data portion of an AID / read response
   * (mirrors tn5250j ScreenFields.readFormatTable).
   *
   * - READ INPUT FIELDS (0x42): every non-empty input field, full text,
   *   no SBA prefixes.
   * - READ MDT FIELDS (0x52/0x83): only MDT fields, trailing blanks
   *   stripped, each prefixed with SBA + 1-based row/col.
   *
   * `redact` builds the same record with the text of non-display fields
   * (passwords) replaced by same-length fill - for the Diag log only; the
   * host is always sent the unredacted record.
   */
  buildReadResponse(redact = false): Buffer {
    const out: number[] = [];
    const isMdtRead =
      this.readType === C.CMD_READ_MDT_FIELDS ||
      this.readType === C.CMD_READ_MDT_FIELDS_ALT ||
      this.readType === C.CMD_READ_IMMEDIATE_ALT;

    // READ INPUT FIELDS returns every input field at full width even when
    // nothing was typed (the host maps the runs positionally) - only MDT
    // reads may come back with no runs at all when nothing is modified.
    if (this.masterMDT || this.readType === C.CMD_READ_INPUT_FIELDS) {
      for (const f of this.fields) {
        if (!(f.mdt || this.readType === C.CMD_READ_INPUT_FIELDS)) continue;

        let text = this.fieldText(f);
        if (isMdtRead) {
          text = text.replace(/[ \u0000]+$/, '');
        }
        if (redact && C.isNonDisplayAttr(f.attr)) {
          text = '*'.repeat(text.length);
        }

        let signed = false;
        if (f.signedNumeric && text.endsWith('-')) {
          signed = true;
          text = text.slice(0, -1);
        }

        // READ INPUT FIELDS transmits EVERY input field at full width, in
        // format-table order - empty fields included - because the host maps
        // the runs positionally (lib5250 send_fields). Truncating empty
        // fields would shift every following run into the wrong field.
        if (text.length > 0 || isMdtRead) {
          if (isMdtRead) {
            // SBA addresses the first DATA cell (tn5250j readFormatTable,
            // lib5250 field_data) - not the attribute cell.
            out.push(C.ORDER_SBA, this.rowOf(f.dataStart) & 0xff, this.colOf(f.dataStart) & 0xff);
          }
          for (let i = 0; i < text.length; i++) {
            const ch = text[i];
            const cp = ch.codePointAt(0) ?? 0x40;
            if (signed && i === text.length - 1 && cp >= 0x30 && cp <= 0x39) {
              out.push(0xd0 | (cp & 0x0f)); // overpunch sign digit
            } else if (cp < 0x20) {
              out.push(cp); // dup char & friends pass through raw
            } else {
              out.push(this.ebcdic.uni2ebcdic(ch));
            }
          }
        } else {
          for (let i = 0; i < f.length; i++) out.push(0x40); // blank run
        }
      }
    }
    return Buffer.from(out);
  }

  /** READ SCREEN IMMEDIATE / TO PRINT: dump the whole buffer. */
  buildScreenDump(): Buffer {
    const out: number[] = [];
    let lastAttr = 0x20;
    for (let p = 0; p < this.size; p++) {
      if (this.attrPlace[p]) {
        lastAttr = this.attrs[p];
        out.push(lastAttr);
      } else {
        if (this.attrs[p] !== lastAttr) {
          lastAttr = this.attrs[p];
          out.push(lastAttr);
        }
        const ch = this.chars[p];
        const cp = ch.codePointAt(0) ?? 0x20;
        if (cp >= 0x20) out.push(this.ebcdic.uni2ebcdic(ch));
        else out.push(cp);
      }
    }
    return Buffer.from(out);
  }

  /** Mark all fields' MDT per WTD CC0 reset/null bits. */
  applyWccMdt(resetMDT: boolean, resetAll: boolean, nullMDT: boolean, nullAll: boolean): void {
    for (const f of this.fields) {
      if ((nullMDT && f.mdt) || nullAll) {
        for (let p = f.dataStart; p <= f.endPos; p++) {
          this.chars[p] = ' ';
          this.markDirty(p);
        }
      }
      if (resetAll || (resetMDT && !f.isBypass)) f.mdt = false;
    }
    if (resetAll || resetMDT) {
      this.masterMDT = this.fields.some((f) => f.mdt);
    }
  }

  /** Take a full copy of visible state (for the gateway's screen pushes). */
  snapshotCells(): { chars: string[]; attrs: number[] } {
    return { chars: [...this.chars], attrs: [...this.attrs] };
  }
}
