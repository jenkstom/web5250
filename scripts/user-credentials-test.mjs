// End-to-end test for per-user saved sign-ons (My sign-on):
//   A. API level
//      1. meta advertises the feature; requests without an identity are refused
//      2. save validates input; a missing system is 404
//      3. list shows the user profile + state, never the password
//      4. users are isolated: bob sees none of alice's rows
//   B. WS level
//      1. alice's own credential signs her on, ahead of the system's shared account
//      2. bob (nothing saved) still gets the shared account
//      3. a rejected saved sign-on is paused (state failed) and not retried;
//         the next session falls back to the shared account; saving clears it
//   C. storage: the password is not in the SQLite file in clear text
//   D. admin: lists rows without passwords, revokes one; deleting a system
//      purges its saved sign-ons
//   E. UI (only when a Chromium binary is available): the My sign-on dialog
//
// Usage: npm run build && npm run test:usercreds
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MOCK_PORT = 18063;
const HTTP_PORT = 18110;
const ADMIN_PIN = '1234';
const ID_HEADER = 'x-test-user';
const SHARED_USER = 'SHAREDU';
const SHARED_PW = 'SHAREDPW';
const ALICE_USER = 'ALICE';
const ALICE_PW = 'Alice-Secret-77';
const STALE_PW = 'STALEPASS';
const DB = join(mkdtempSync(join(tmpdir(), 'web5250-usercreds-')), 'menu.db');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
function check(name, cond, detail = '') {
  console.log(`  [${cond ? 'ok' : 'FAIL'}] ${name}${cond ? '' : ' - ' + detail}`);
  if (!cond) failures++;
}

const procs = [];
process.on('exit', () => {
  for (const p of procs) p.kill();
});

async function waitHealthy(port) {
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) return true;
    } catch {
      /* not up yet */
    }
    await sleep(200);
  }
  return false;
}

/** HTTP helper: `as` = edge identity header value, `token` = admin bearer. */
const http = async (method, path, { body, as, token } = {}) => {
  const res = await fetch(`http://127.0.0.1:${HTTP_PORT}/${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(as ? { [ID_HEADER]: as } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {})
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let data = {};
  try {
    data = JSON.parse(text);
  } catch {
    /* non-JSON */
  }
  return { status: res.status, data, text };
};

class Term {
  rows = 24;
  cols = 80;
  cells = [];
  autoMsgs = [];
  statuses = [];
  hello = null;
  apply(msg) {
    if (msg.t === 'hello') this.hello = msg;
    else if (msg.t === 'status') this.statuses.push({ status: msg.status, detail: String(msg.detail ?? '') });
    if (msg.t === 'screen') {
      this.rows = msg.rows;
      this.cols = msg.cols;
      this.cells = new Array(this.rows * this.cols).fill(' ');
      for (const [pos, , ch] of msg.cells) this.cells[pos] = String(ch ?? ' ');
    } else if (msg.t === 'update' && Array.isArray(msg.cells)) {
      for (const [pos, , ch] of msg.cells) this.cells[pos] = String(ch ?? ' ');
    } else if (msg.t === 'auto') {
      this.autoMsgs.push(msg);
    }
  }
  text() {
    const out = [];
    for (let r = 0; r < this.rows; r++) out.push(this.cells.slice(r * this.cols, (r + 1) * this.cols).join(''));
    return out.join('\n');
  }
}

/** Open a session as `as` (Node's WebSocket cannot set headers, so use ws). */
async function openSession(systemId, as, query = `system=${systemId}`) {
  const { WebSocket } = await import('ws');
  const sock = new WebSocket(`ws://127.0.0.1:${HTTP_PORT}/ws?${query}`, {
    headers: as ? { [ID_HEADER]: as } : {}
  });
  const term = new Term();
  sock.on('message', (d) => term.apply(JSON.parse(String(d))));
  await new Promise((resolve, reject) => {
    sock.once('open', resolve);
    sock.once('error', reject);
  });
  return { sock, term };
}

async function waitFor(term, pred, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred(term)) return true;
    await sleep(60);
  }
  console.log(`  (timeout waiting for ${what}; screen:\n${term.text().slice(0, 400)}\n)`);
  return false;
}
const signedOnAs = (user) => (t) => t.text().includes(`Signed on as ${user}`);

async function main() {
  console.log('Starting mock host and gateway...');
  procs.push(
    spawn(process.execPath, ['scripts/mock-host.mjs', String(MOCK_PORT)], {
      stdio: 'inherit',
      env: { ...process.env, MOCK_REJECT_PASSWORD: STALE_PW }
    })
  );
  await sleep(300);
  procs.push(
    spawn(process.execPath, ['dist/server.js'], {
      stdio: 'inherit',
      env: {
        ...process.env,
        PORT: String(HTTP_PORT),
        IBM_I_HOST: '127.0.0.1',
        IBM_I_PORT: String(MOCK_PORT),
        IBM_I_DEV_PREFIX: 'UCRED_',
        ADMIN_PIN,
        TRUSTED_USER_HEADER: ID_HEADER,
        CREDENTIAL_KEY: 'test-credential-key-0123456789abcdef',
        // Detached sessions linger (as in production) so re-attach is testable.
        SESSION_GRACE_MS: '60000',
        WEB5250_DB: DB
      }
    })
  );
  if (!(await waitHealthy(HTTP_PORT))) {
    console.error('gateway never became healthy');
    process.exit(1);
  }

  const token = (await http('POST', 'api/admin/auth', { body: { pin: ADMIN_PIN } })).data.token;
  const created = await http('POST', 'api/admin/systems', {
    token,
    body: {
      name: 'SHARED',
      description: 'shared sign-on account',
      host: '127.0.0.1',
      port: MOCK_PORT,
      signOnUser: SHARED_USER,
      signOnPassword: SHARED_PW
    }
  });
  check('system with a shared account created', created.status === 201, JSON.stringify(created.data));
  const sysId = created.data.system.id;

  console.log('\nA. API');
  const meta = (await http('GET', 'api/meta')).data;
  check('meta advertises saved sign-ons', meta.userCredentials === true);
  check('no identity -> 401', (await http('GET', 'api/me/credentials')).status === 401);
  check(
    'no identity cannot save',
    (await http('PUT', `api/me/credentials/${sysId}`, { body: { user: 'X', password: 'Y' } })).status === 401
  );
  const bad = await http('PUT', `api/me/credentials/${sysId}`, {
    as: 'alice',
    body: { user: 'not a profile!', password: 'x' }
  });
  check('invalid user profile rejected', bad.status === 400, JSON.stringify(bad.data));
  const noPw = await http('PUT', `api/me/credentials/${sysId}`, { as: 'alice', body: { user: ALICE_USER } });
  check('missing password rejected', noPw.status === 400);
  check(
    'unknown system -> 404',
    (await http('PUT', 'api/me/credentials/99999', { as: 'alice', body: { user: 'A', password: 'B' } })).status === 404
  );
  const saved = await http('PUT', `api/me/credentials/${sysId}`, {
    as: 'alice',
    body: { user: ALICE_USER.toLowerCase(), password: ALICE_PW }
  });
  check('alice saves her sign-on', saved.status === 200 && saved.data.user === ALICE_USER, JSON.stringify(saved.data));

  const mine = await http('GET', 'api/me/credentials', { as: 'alice' });
  const row = mine.data.credentials?.[0];
  check('list shows profile + state', row?.user === ALICE_USER && row?.state === 'ok' && row?.systemName === 'SHARED');
  check('list never contains the password', !mine.text.includes(ALICE_PW));
  const bobList = await http('GET', 'api/me/credentials', { as: 'bob' });
  check('bob sees none of alice\'s rows', bobList.status === 200 && bobList.data.credentials.length === 0);
  check(
    'bob cannot delete alice\'s row',
    (await http('DELETE', `api/me/credentials/${sysId}`, { as: 'bob' })).status === 404
  );
  const aliceSys = (await http('GET', 'api/systems', { as: 'alice' })).data.systems.find((s) => s.id === sysId);
  const bobSys = (await http('GET', 'api/systems', { as: 'bob' })).data.systems.find((s) => s.id === sysId);
  check('menu flags alice\'s row as mySignOn ok', aliceSys?.mySignOn === 'ok');
  check('menu shows bob no mySignOn', bobSys?.mySignOn === null);

  console.log('\nB. Sign-on precedence');
  let s = await openSession(sysId, 'alice');
  check('alice is signed on with her own profile', await waitFor(s.term, signedOnAs(ALICE_USER), 8000, 'alice sign-on'));
  s.sock.close();
  s = await openSession(sysId, 'bob');
  check('bob still gets the shared account', await waitFor(s.term, signedOnAs(SHARED_USER), 8000, 'shared sign-on'));
  s.sock.close();
  console.log('\nB2. A session only re-attaches for its owner');
  s = await openSession(sysId, 'alice');
  await waitFor(s.term, signedOnAs(ALICE_USER), 8000, 'alice sign-on');
  const aliceToken = s.term.hello?.sessionToken;
  check("alice's session has a re-attach token", typeof aliceToken === 'string' && aliceToken.length > 0);
  s.sock.close();
  await sleep(300);
  const hijack = await openSession(sysId, 'bob', `attach=${aliceToken}&system=${sysId}`);
  check(
    "bob cannot re-attach alice's session (same browser, next login)",
    await waitFor(
      hijack.term,
      (t) => t.statuses.some((x) => x.status === 'error' && x.detail.includes('another user')),
      5000,
      'attach refusal'
    )
  );
  await sleep(300);
  check("bob never sees alice's signed-on screen", !signedOnAs(ALICE_USER)(hijack.term));
  hijack.sock.close();
  const back = await openSession(sysId, 'alice', `attach=${aliceToken}&system=${sysId}`);
  check('alice can still re-attach her own session', await waitFor(back.term, signedOnAs(ALICE_USER), 5000, 'alice re-attach'));
  back.sock.send(JSON.stringify({ t: 'end' }));
  back.sock.close();
  const used = (await http('GET', 'api/me/credentials', { as: 'alice' })).data.credentials[0];
  check('last-used is stamped', typeof used.lastUsedAt === 'number');

  console.log('\nB3. A rejected saved sign-on is paused');
  await http('PUT', `api/me/credentials/${sysId}`, { as: 'alice', body: { user: ALICE_USER, password: STALE_PW } });
  s = await openSession(sysId, 'alice');
  check(
    'the rejection is reported to the browser',
    await waitFor(
      s.term,
      (t) => t.autoMsgs.some((m) => m.reason === 'signon-failed' && String(m.detail).includes('paused')),
      10000,
      'signon-failed'
    )
  );
  s.sock.close();
  await sleep(200);
  const failed = (await http('GET', 'api/me/credentials', { as: 'alice' })).data.credentials[0];
  check('state is failed', failed.state === 'failed' && typeof failed.failedAt === 'number');
  check(
    'menu shows the pause',
    (await http('GET', 'api/systems', { as: 'alice' })).data.systems.find((x) => x.id === sysId)?.mySignOn === 'failed'
  );
  s = await openSession(sysId, 'alice');
  check(
    'paused credential is not retried (shared account used)',
    await waitFor(s.term, signedOnAs(SHARED_USER), 8000, 'fallback sign-on')
  );
  s.sock.close();
  await http('PUT', `api/me/credentials/${sysId}`, { as: 'alice', body: { user: ALICE_USER, password: ALICE_PW } });
  check(
    'saving again clears the pause',
    (await http('GET', 'api/me/credentials', { as: 'alice' })).data.credentials[0].state === 'ok'
  );

  console.log('\nC. Storage');
  await sleep(300); // let WAL settle
  const raw = Buffer.concat(
    [DB, `${DB}-wal`].filter((f) => existsSync(f)).map((f) => readFileSync(f))
  );
  check('password is not stored in clear text', !raw.includes(Buffer.from(ALICE_PW)) && !raw.includes(Buffer.from(STALE_PW)));
  check('the row itself is stored', raw.includes(Buffer.from('alice')));

  console.log('\nD. Admin');
  check('admin list needs the token', (await http('GET', 'api/admin/user-credentials')).status === 401);
  await http('PUT', `api/me/credentials/${sysId}`, { as: 'bob', body: { user: 'BOB', password: 'bob-pass-1' } });
  const all = await http('GET', 'api/admin/user-credentials', { token });
  check('admin sees both users', all.data.credentials?.length === 2);
  check('admin list has no passwords', !all.text.includes(ALICE_PW) && !all.text.includes('bob-pass-1'));
  const revoke = await http('DELETE', 'api/admin/user-credentials', {
    token,
    body: { identity: 'bob', systemKey: String(sysId) }
  });
  check('admin revokes bob\'s row', revoke.status === 200);
  check('bob\'s row is gone', (await http('GET', 'api/me/credentials', { as: 'bob' })).data.credentials.length === 0);
  const audit = await http('GET', 'api/admin/audit?limit=100', { token });
  const actions = (audit.data.entries ?? []).map((e) => e.action);
  check(
    'audit trail records save / rejected / revoke',
    ['credential.save', 'credential.rejected', 'credential.revoke'].every((a) => actions.includes(a)),
    actions.join(',')
  );
  check('audit never contains passwords', !audit.text.includes(ALICE_PW));
  await http('DELETE', `api/admin/systems/${sysId}`, { token });
  check(
    'deleting the system purges its saved sign-ons',
    (await http('GET', 'api/admin/user-credentials', { token })).data.credentials.length === 0
  );

  await uiTest(token);

  console.log(failures === 0 ? '\nAll user-credential checks passed.' : `\n${failures} check(s) FAILED.`);
  process.exit(failures === 0 ? 0 : 1);
}

/** E. The My sign-on dialog, when a Chromium binary can be found. */
async function uiTest(token) {
  const local = process.env.LOCALAPPDATA ?? '';
  const candidates = [
    process.env.PLAYWRIGHT_CHROMIUM,
    `${process.env.HOME}/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome`,
    `${local}\\ms-playwright\\chromium-1243\\chrome-win\\chrome.exe`,
    `${local}\\ms-playwright\\chromium-1243\\chrome-win64\\chrome.exe`,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  ];
  const executablePath = candidates.find((p) => p && existsSync(p));
  console.log('\nE. My sign-on dialog');
  if (!executablePath) {
    console.log('  (skipped: no Chromium binary - set PLAYWRIGHT_CHROMIUM)');
    return;
  }
  const { chromium } = await import('playwright-core');
  const created = await http('POST', 'api/admin/systems', {
    token,
    body: { name: 'UIHOST', host: '127.0.0.1', port: MOCK_PORT }
  });
  const sysId = created.data.system.id;
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
  try {
    const ctx = await browser.newContext({ extraHTTPHeaders: { [ID_HEADER]: 'carol' } });
    const page = await ctx.newPage();
    page.on('dialog', (d) => void d.accept());
    await page.goto(`http://127.0.0.1:${HTTP_PORT}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#menu:not(.hidden) .menu-row', { timeout: 10000 });
    check('My sign-on button is shown', await page.isVisible('#menu-mysignon-btn'));
    await page.locator('.menu-row', { hasText: 'UIHOST' }).click();
    await page.click('#menu-mysignon-btn');
    await page.waitForSelector('#mysignon-modal:not(.hidden)', { timeout: 5000 });
    await page.waitForFunction(
      () => (document.getElementById('mysignon-state')?.textContent ?? '').includes('Nothing saved'),
      undefined,
      { timeout: 5000 }
    );
    check('dialog says nothing saved yet', true);
    await page.fill('#mysignon-user', 'carol');
    await page.fill('#mysignon-password', 'carol-pw-9');
    await page.click('#mysignon-save');
    await page.waitForFunction(
      () => document.getElementById('mysignon-modal')?.classList.contains('hidden') === true,
      undefined,
      { timeout: 5000 }
    );
    await page.waitForFunction(
      () => [...document.querySelectorAll('.menu-row')].some((r) => (r.textContent ?? '').includes('· my sign-on')),
      undefined,
      { timeout: 5000 }
    );
    check('row shows · my sign-on after saving', true);
    const list = await http('GET', 'api/me/credentials', { as: 'carol' });
    check('saved through the UI as CAROL', list.data.credentials?.[0]?.user === 'CAROL');
    await page.locator('.menu-row', { hasText: 'UIHOST' }).click(); // already selected -> connects
    // The terminal draws on a canvas, so read the outcome from the gateway:
    // the saved row is stamped last-used when a session signs on with it.
    let usedAt = null;
    for (let i = 0; i < 50 && !usedAt; i++) {
      await sleep(200);
      usedAt = (await http('GET', 'api/me/credentials', { as: 'carol' })).data.credentials?.[0]?.lastUsedAt ?? null;
    }
    check('opening the system uses carol\'s saved sign-on', typeof usedAt === 'number');
    await http('DELETE', `api/admin/systems/${sysId}`, { token });
  } finally {
    await browser.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
