// Per-user sign-on credentials: each edge-authenticated user (the identity
// Pangolin injects as TRUSTED_USER_HEADER) may store their *own* IBM i user
// profile + password for any system on the menu, and opening that system
// signs them on with it - ahead of any shared directory / system account.
//
// Trust model:
// - Rows live in the gateway's SQLite file, keyed by (identity, system key).
//   The password is sealed with AES-256-GCM under a key derived from
//   CREDENTIAL_KEY (scrypt); the identity and system key are bound in as
//   additional authenticated data, so a ciphertext copied onto another
//   user's or system's row fails to open instead of signing them on.
// - Plaintext passwords exist only in memory, for the length of one
//   sign-on automation. No API route ever returns one - users see their
//   saved user profile name, admins see who saved what and can revoke.
// - A rejected sign-on marks the row `failed` and the gateway stops using
//   it until the user saves it again: repeated automatic retries with a
//   stale password would otherwise run the profile into the host's
//   QMAXSIGN limit and disable it.
// - Rows sealed under a different key (CREDENTIAL_KEY rotated) are kept but
//   reported as `rekey` and never used; the user simply saves again.
import { DatabaseSync } from 'node:sqlite';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** IBM i user profile names: the same charset/length the admin editor uses. */
const USER_RE = /^[A-Z0-9#$@_]{1,10}$/;
const MAX_PASSWORD = 128;
/** Cap per identity, so one user cannot grow the table without bound. */
const MAX_PER_IDENTITY = 200;
const KDF_SALT = 'web5250/user-credentials/v1';

export type CredentialState = 'ok' | 'failed' | 'rekey';

/** What users and admins get to see - never the password. */
export interface CredentialInfo {
  identity: string;
  systemKey: string;
  user: string;
  state: CredentialState;
  updatedAt: number;
  lastUsedAt: number | null;
  failedAt: number | null;
}

interface Row {
  identity: string;
  system_key: string;
  sign_on_user: string;
  iv: Buffer | Uint8Array;
  tag: Buffer | Uint8Array;
  ciphertext: Buffer | Uint8Array;
  key_id: string;
  updated_at: number;
  last_used_at: number | null;
  failed_at: number | null;
}

/** Validate a user-submitted credential (the PUT body). */
export function validateCredentialInput(
  raw: unknown
): { ok: true; user: string; password: string } | { ok: false; error: string } {
  const r = (raw ?? {}) as { user?: unknown; password?: unknown };
  const user = String(r.user ?? '').trim().toUpperCase();
  const password = String(r.password ?? '');
  if (!USER_RE.test(user)) {
    return { ok: false, error: 'User profile may only contain A-Z 0-9 # $ @ _ (1-10 chars)' };
  }
  if (!password) return { ok: false, error: 'Enter the password for this user profile' };
  if (password.length > MAX_PASSWORD) return { ok: false, error: `Password is longer than ${MAX_PASSWORD} characters` };
  if (/[\u0000-\u001f\u007f]/.test(password)) return { ok: false, error: 'Password contains control characters' };
  return { ok: true, user, password };
}

/** Menu system ids as stored keys: "12" for catalog rows, "dir:<id>" for directory hosts. */
export const systemKeyOf = (id: number | string): string => String(id);

export class UserCredentials {
  private readonly db: DatabaseSync;
  private readonly key: Buffer;
  /** Short fingerprint of the key, stored per row to detect key rotation. */
  private readonly keyId: string;

  constructor(dbPath: string, secret: string) {
    if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    // Systems opens the same file first and owns its WAL mode (see Audit).
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS user_credentials (
        identity     TEXT    NOT NULL,
        system_key   TEXT    NOT NULL,
        sign_on_user TEXT    NOT NULL,
        iv           BLOB    NOT NULL,
        tag          BLOB    NOT NULL,
        ciphertext   BLOB    NOT NULL,
        key_id       TEXT    NOT NULL,
        updated_at   INTEGER NOT NULL,
        last_used_at INTEGER,
        failed_at    INTEGER,
        PRIMARY KEY (identity, system_key)
      )
    `);
    this.key = crypto.scryptSync(secret, KDF_SALT, 32);
    this.keyId = crypto.createHmac('sha256', this.key).update('key-id').digest('hex').slice(0, 16);
  }

  /** The caller's own saved credentials (no passwords). */
  listFor(identity: string): CredentialInfo[] {
    const rows = this.db
      .prepare('SELECT * FROM user_credentials WHERE identity = ? ORDER BY system_key')
      .all(identity) as unknown as Row[];
    return rows.map((r) => this.info(r));
  }

  /** Every saved credential (admin view; no passwords). */
  listAll(): CredentialInfo[] {
    const rows = this.db
      .prepare('SELECT * FROM user_credentials ORDER BY identity, system_key')
      .all() as unknown as Row[];
    return rows.map((r) => this.info(r));
  }

  /** One row's state for the menu flag, or null when nothing is saved. */
  stateOf(identity: string, systemKey: string): CredentialState | null {
    const r = this.row(identity, systemKey);
    return r ? this.info(r).state : null;
  }

  /**
   * Save (or replace) the caller's credential for one system. Saving clears
   * a previous `failed` mark - the user has just supplied a new password.
   */
  save(identity: string, systemKey: string, user: string, password: string): { ok: true } | { ok: false; error: string } {
    const existing = this.row(identity, systemKey);
    if (!existing) {
      const n = this.db
        .prepare('SELECT COUNT(*) AS n FROM user_credentials WHERE identity = ?')
        .get(identity) as unknown as { n: number };
      if (n.n >= MAX_PER_IDENTITY) return { ok: false, error: `At most ${MAX_PER_IDENTITY} saved sign-ons per user` };
    }
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(aad(identity, systemKey, user));
    const ciphertext = Buffer.concat([cipher.update(password, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    this.db
      .prepare(
        `INSERT INTO user_credentials
           (identity, system_key, sign_on_user, iv, tag, ciphertext, key_id, updated_at, last_used_at, failed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)
         ON CONFLICT(identity, system_key) DO UPDATE SET
           sign_on_user = excluded.sign_on_user, iv = excluded.iv, tag = excluded.tag,
           ciphertext = excluded.ciphertext, key_id = excluded.key_id,
           updated_at = excluded.updated_at, last_used_at = NULL, failed_at = NULL`
      )
      .run(identity, systemKey, user, iv, tag, ciphertext, this.keyId, Date.now());
    return { ok: true };
  }

  /** Remove one saved credential. True when a row was deleted. */
  remove(identity: string, systemKey: string): boolean {
    const r = this.db
      .prepare('DELETE FROM user_credentials WHERE identity = ? AND system_key = ?')
      .run(identity, systemKey);
    return Number(r.changes) > 0;
  }

  /** Drop every user's credential for a system (the system was deleted). */
  removeSystem(systemKey: string): number {
    const r = this.db.prepare('DELETE FROM user_credentials WHERE system_key = ?').run(systemKey);
    return Number(r.changes);
  }

  /**
   * The decrypted credential for a session about to open, or null when none
   * is usable (nothing saved, paused after a failure, or sealed under an
   * older key). Stamps last-used.
   */
  resolve(identity: string, systemKey: string): { user: string; password: string } | null {
    const r = this.row(identity, systemKey);
    if (!r || r.failed_at !== null || r.key_id !== this.keyId) return null;
    let password: string;
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, Buffer.from(r.iv));
      decipher.setAAD(aad(identity, systemKey, r.sign_on_user));
      decipher.setAuthTag(Buffer.from(r.tag));
      password = Buffer.concat([decipher.update(Buffer.from(r.ciphertext)), decipher.final()]).toString('utf8');
    } catch {
      // Tampered row (or a key collision on key_id): never use it.
      return null;
    }
    this.db
      .prepare('UPDATE user_credentials SET last_used_at = ? WHERE identity = ? AND system_key = ?')
      .run(Date.now(), identity, systemKey);
    return { user: r.sign_on_user, password };
  }

  /** The host rejected this credential: pause it until the user saves again. */
  markFailed(identity: string, systemKey: string): void {
    this.db
      .prepare('UPDATE user_credentials SET failed_at = ? WHERE identity = ? AND system_key = ?')
      .run(Date.now(), identity, systemKey);
  }

  private row(identity: string, systemKey: string): Row | undefined {
    return this.db
      .prepare('SELECT * FROM user_credentials WHERE identity = ? AND system_key = ?')
      .get(identity, systemKey) as unknown as Row | undefined;
  }

  private info(r: Row): CredentialInfo {
    return {
      identity: r.identity,
      systemKey: r.system_key,
      user: r.sign_on_user,
      state: r.key_id !== this.keyId ? 'rekey' : r.failed_at !== null ? 'failed' : 'ok',
      updatedAt: Number(r.updated_at),
      lastUsedAt: r.last_used_at === null ? null : Number(r.last_used_at),
      failedAt: r.failed_at === null ? null : Number(r.failed_at)
    };
  }
}

/** Bind a ciphertext to its owner, system and user profile. */
const aad = (identity: string, systemKey: string, user: string): Buffer =>
  Buffer.from(JSON.stringify([identity, systemKey, user]), 'utf8');
