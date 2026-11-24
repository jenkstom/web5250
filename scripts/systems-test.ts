// Systems catalog: the per-system "host-assigned device" switch at store
// level - the create/update round trip, export/import parsing, and the
// in-place migration of a catalog from before the column existed - plus the
// telnet contract it relies on (no device name -> no DEVNAME request).
// Usage: node scripts/systems-test.ts
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Socket } from 'node:net';
import { loadConfig } from '../src/server/config.ts';
import { Systems, parseSystemsImport } from '../src/server/systems.ts';
import { Telnet5250 } from '../src/server/tn5250/telnet.ts';

let failures = 0;
function check(name: string, cond: boolean, detail = ''): void {
  console.log(`  [${cond ? 'ok' : 'FAIL'}] ${name}${cond ? '' : ` - ${detail}`}`);
  if (!cond) failures++;
}

const cfg = loadConfig({});

// ---------------------------------------------------------------- the store
console.log('1. create / update');
const store = new Systems(':memory:', cfg);
const a = store.create({ name: 'A', host: 'h1', devPrefix: 'P_', noDeviceName: true }, cfg);
check('create stores the switch on', a.ok && a.row.noDeviceName === true && a.row.devPrefix === 'P_');
const b = store.create({ name: 'B', host: 'h2', noDeviceName: 'true' }, cfg); // an HTML form's spelling
check('the string "true" is accepted', b.ok && b.row.noDeviceName === true);
const c = store.create({ name: 'C', host: 'h3' }, cfg);
check('a new system defaults to requesting a device name', c.ok && c.row.noDeviceName === false);

const off = store.update(a.ok ? a.row.id : 0, { name: 'A', host: 'h1', devPrefix: 'P_', noDeviceName: false }, cfg);
check('update switches it off', off.ok && off.row.noDeviceName === false && off.row.devPrefix === 'P_');
const omitted = store.update(b.ok ? b.row.id : 0, { name: 'B', host: 'h2' }, cfg);
check('an update that omits the switch turns it off (whole-row replace)', omitted.ok && omitted.row.noDeviceName === false);
const on = store.update(a.ok ? a.row.id : 0, { name: 'A', host: 'h1', devPrefix: 'P_', noDeviceName: 1 }, cfg);
check('update switches it on', on.ok && on.row.noDeviceName === true);
check(
  'get and list agree with the update',
  store.get(a.ok ? a.row.id : 0)?.noDeviceName === true &&
    store.list().find((s) => s.id === (c.ok ? c.row.id : -1))?.noDeviceName === false
);

// --------------------------------------------------------- export / import
console.log('\n2. export / import');
const exportable = store.list().map(({ id: _id, position: _pos, directory: _d, directoryRef: _dr, directoryAutoSignOn: _da, keymapId: _km, ...s }) => s);
const flagsOf = (rows: { noDeviceName: boolean }[]): string => rows.map((r) => r.noDeviceName).join();
const doc = { kind: 'web5250-config', version: 2, systems: exportable, keymaps: [] };
const parsed = parseSystemsImport(doc, cfg);
check('an export document parses', parsed.ok, parsed.ok ? '' : parsed.error);
if (parsed.ok) check('the parsed import keeps the switch', flagsOf(parsed.inputs) === flagsOf(exportable));
const swapped = store.replaceAll(doc, cfg);
check('replaceAll round-trips the switch', swapped.ok && flagsOf(swapped.rows) === flagsOf(exportable));
const older = { ...doc, systems: exportable.map(({ noDeviceName: _n, ...s }) => s) };
const legacy = store.replaceAll(older, cfg);
check('an export from before the switch imports with it off', legacy.ok && legacy.rows.every((r) => !r.noDeviceName));

// --------------------------------------------------------- catalog migration
console.log('\n3. catalog from before the switch');
const dir = mkdtempSync(join(tmpdir(), 'web5250-systems-'));
const dbPath = join(dir, 'menu.db');
{
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE systems (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      host TEXT NOT NULL,
      port INTEGER NOT NULL DEFAULT 23,
      ssl INTEGER NOT NULL DEFAULT 0,
      term_type TEXT NOT NULL,
      code_page TEXT NOT NULL,
      dev_prefix TEXT,
      position INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.prepare(
    `INSERT INTO systems (name, host, port, term_type, code_page, dev_prefix) VALUES ('OLD', 'old.example', 992, 'IBM-3477-FC', 'cp037', 'OLD_')`
  ).run();
  db.close();
}
const migrated = new Systems(dbPath, cfg);
const old = migrated.list();
check(
  'opens with its row intact',
  old.length === 1 && old[0].name === 'OLD' && old[0].host === 'old.example' && old[0].port === 992 && old[0].devPrefix === 'OLD_',
  JSON.stringify(old)
);
check('and the switch off', old.length === 1 && old[0].noDeviceName === false);
const oldId = old[0]?.id ?? 0;
const flipped = migrated.update(oldId, { name: 'OLD', host: 'old.example', port: 992, devPrefix: 'OLD_', noDeviceName: true }, cfg);
check('the migrated column is writable', flipped.ok && flipped.row.noDeviceName === true && flipped.row.port === 992);
const added = migrated.create({ name: 'NEW', host: 'new.example', noDeviceName: true }, cfg);
check('inserts carry it too', added.ok && added.row.noDeviceName === true);
{
  const db = new DatabaseSync(dbPath);
  const raw = db
    .prepare('SELECT name, no_device_name AS n FROM systems ORDER BY id')
    .all() as unknown as { name: string; n: number }[];
  db.close();
  check('stored as 0/1 in no_device_name', raw.length === 2 && raw[0].name === 'OLD' && raw[0].n === 1 && raw[1].name === 'NEW' && raw[1].n === 1, JSON.stringify(raw));
}

// ------------------------------------------------------- the wire contract
console.log('\n4. no device name -> no DEVNAME on the wire');
// The host's opening exchange from a live capture: DO NEW-ENVIRON + DO
// TERMINAL-TYPE, then both SEND requests in one segment.
const open1 = Buffer.from('fffd27fffd18', 'hex');
const open2 = Buffer.from('fffa2701034942544d52534545440b87777a5d4c4e150003fff0fffa1801fff0', 'hex');
const handshake = (deviceName: string | null): string[] => {
  const writes: string[] = [];
  const tn = new Telnet5250('IBM-3477-FC', deviceName, { onRecord: () => {} });
  tn.attach({
    destroyed: false,
    write: (b: Buffer) => {
      writes.push(b.toString('hex'));
      return true;
    }
  } as unknown as Socket);
  tn.receive(open1);
  tn.receive(open2);
  return writes;
};
const unnamed = handshake(null);
check('options are still negotiated', unnamed.includes('fffb27') && unnamed.includes('fffb18'), unnamed.join(' '));
check('the terminal type is still announced', unnamed.some((w) => w.startsWith('fffa18')), unnamed.join(' '));
check('no NEW-ENVIRON reply is sent', !unnamed.some((w) => w.startsWith('fffa27')), unnamed.join(' '));
const named = handshake('TOM1');
check('control: with a device name the DEVNAME reply goes out', named.includes('fffa2700034445564e414d4501544f4d31fff0'), named.join(' '));

console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'}`);
process.exit(failures ? 1 : 0);
