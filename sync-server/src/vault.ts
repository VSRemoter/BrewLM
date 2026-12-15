/**
 * One vault = one user's synced library, held by its own Durable Object.
 *
 * The server never interprets records: each change is an opaque `payload`
 * string (encrypted from milestone 2c) stored under a `key` with the HLC
 * version the device assigned. Only the newest version of each key is kept,
 * so the log compacts itself and a fresh device pulling from 0 receives the
 * current state, not history.
 *
 * Ordering: every accepted change gets the next `seq`; devices pull
 * `seq > cursor`. Conflicts are last-writer-wins on the HLC string, which
 * sorts by time, then counter, then device id.
 *
 * Storage: the vault keeps running totals of record and blob bytes and
 * refuses writes that would take it past the caller's plan limit (writes that
 * shrink it, like deletes, always go through). Each record counts its payload,
 * its key (in UTF-8 bytes, as stored) and a fixed overhead, so a flood of
 * empty records isn't free. File totals (bytes and count, landed and on their
 * way) are kept by triggers on every change to `blobs` and `uploads`, so no
 * request adds files up row by row: that cost grew with every file, and empty
 * files are free to make. A vault holds at most MAX_FILES files. A file
 * counts from the moment its upload is let in (`reserveBlob`): an upload in
 * progress holds its full size, and when it lands (`commitBlob`) the size R2
 * reports replaces it. Anything stored under the vault in R2 counts, even if
 * the upload's bookkeeping was lost (`adoptBlob`, `settleUploads`).
 *
 * Unused files: the server can't read which files the library still uses, so
 * an up-to-date device sends the list (`sweep`) and the rest are deleted. The
 * list counts only if no change has arrived since the device's cursor, and a
 * file younger than SWEEP_GRACE_MS is kept (a device may be about to use it).
 * Each sweep that deletes something bumps `epoch`, sent with every pull, so
 * devices re-check that the files they use are still here.
 *
 * Wiping (`wipe`, for data kept too long without a plan; retention.ts): every
 * file and record goes, the key envelope stays (the password still unlocks
 * it), and `generation` goes up. A device that sees a new generation in a
 * pull offers its whole library again. `seq` never goes backwards (the
 * wiped vault's last seq is kept as a floor), so no device's cursor is ahead.
 */
import { DurableObject } from "cloudflare:workers";
import { currentMeter, Meter, type MeteredResult, meteredR2, OverBudget, PRICE, runMetered, VAULT_METHODS } from "./meter";

export const HLC_RE = /^\d{13}:\d{4}:[0-9a-f-]{36}$/;
export const MAX_KEY = 256;
/** Durable Object rows cap at 2 MB; bigger records move to R2 in milestone 2b. */
export const MAX_PAYLOAD = 1_500_000;
export const MAX_PUSH = 500;
export const MAX_PULL = 500;
/** The key envelope is a few hundred bytes of JSON; anything near this is junk. */
export const MAX_ENVELOPE = 16 * 1024;
/** A device link waits this long for the new device, then is gone. */
export const LINK_TTL_MS = 10 * 60 * 1000;
const MAX_LINKS = 5;
/**
 * A file this young is never swept: its record may still be on its way. Kept
 * short so deleted files free their space soon; a file swept too early heals,
 * as the device that uploaded it sees the epoch change and uploads it again.
 */
export const SWEEP_GRACE_MS = 2 * 60 * 1000;
/** An upload still unfinished after this is checked against R2 and settled. */
export const STALE_UPLOAD_MS = 2 * 60 * 60 * 1000;
/** What a record costs beyond its payload and key (seq, version, device, row). */
export const RECORD_OVERHEAD = 100;
/** A record's counted size, in SQL over the `changes` table: UTF-8 bytes, as SQLite stores text. */
const RECORD_BYTES = `length(CAST(payload AS BLOB)) + length(CAST(key AS BLOB)) + ${RECORD_OVERHEAD}`;
/** 3: records counted in UTF-8 bytes (not characters), file totals kept by triggers. */
const ACCOUNTING_VERSION = 3;

/** UTF-8 length of a string, as SQLite stores it (a lone surrogate is stored as 3 bytes). */
export function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}
/** A change's counted size (RECORD_BYTES, before it's stored). */
const changeBytes = (c: { key: string; payload: string }) => utf8Length(c.payload) + utf8Length(c.key) + RECORD_OVERHEAD;

/**
 * Files one vault may hold (counted and on their way). Far above a real
 * library, and the most a sweep can be told about (index.ts MAX_LIVE). The
 * storage limit alone wouldn't stop millions of empty files.
 */
export const MAX_FILES = 200_000;
/**
 * Uploads let in and not yet settled, per vault. The app sends one file at a
 * time per device; an upload cut off holds its place until it's settled
 * (STALE_UPLOAD_MS), so abandoned ones can't pile up past this.
 */
export const MAX_OPEN_UPLOADS = 32;

/** Running totals of `blobs` and `uploads` (usage rows), kept on every change to either. */
const FILE_TRIGGERS = [
  `CREATE TRIGGER IF NOT EXISTS blobs_ins AFTER INSERT ON blobs BEGIN
     UPDATE usage SET v = v + NEW.size WHERE k = 'blob_bytes';
     UPDATE usage SET v = v + 1 WHERE k = 'blob_count';
   END`,
  `CREATE TRIGGER IF NOT EXISTS blobs_upd AFTER UPDATE OF size ON blobs BEGIN
     UPDATE usage SET v = v + NEW.size - OLD.size WHERE k = 'blob_bytes';
   END`,
  `CREATE TRIGGER IF NOT EXISTS blobs_del AFTER DELETE ON blobs BEGIN
     UPDATE usage SET v = v - OLD.size WHERE k = 'blob_bytes';
     UPDATE usage SET v = v - 1 WHERE k = 'blob_count';
   END`,
  `CREATE TRIGGER IF NOT EXISTS uploads_ins AFTER INSERT ON uploads BEGIN
     UPDATE usage SET v = v + NEW.size WHERE k = 'upload_bytes';
     UPDATE usage SET v = v + 1 WHERE k = 'upload_count';
   END`,
  `CREATE TRIGGER IF NOT EXISTS uploads_del AFTER DELETE ON uploads BEGIN
     UPDATE usage SET v = v - OLD.size WHERE k = 'upload_bytes';
     UPDATE usage SET v = v - 1 WHERE k = 'upload_count';
   END`,
];
const FILE_TOTALS = ["blob_bytes", "blob_count", "upload_bytes", "upload_count"];
/**
 * Records live in the Durable Object (10 GB at most, and dearer than R2):
 * whatever the plan, they stop here. The app moves rows over 1 MB to R2.
 */
export const MAX_RECORD_BYTES = 2 * 1024 ** 3;
/**
 * Uploads let in per day (UTC), times the account's cap factor (limits.ts
 * capFactor: doubled in a paid account's first week, for a first sync). Above a real
 * library's day, and a cap on what a flood costs: about $0.70 a month in R2
 * writes. Past it, uploads wait for the next day; nothing else stops.
 */
export const MAX_UPLOADS_PER_DAY = 5_000;
/**
 * Files looked up in R2 per vault per day (UTC) by "which of these are
 * missing?", times the account's cap factor. Each lookup is a billed read and
 * one request asks about up to 1,000 files, so without this a script could
 * cost $36 a day; at the cap, about $0.55 a month. Past it the
 * vault's own list answers (`checkFiles`): a first upload of a big library can
 * get here, and must not stop.
 */
export const MAX_LOOKUPS_PER_DAY = 50_000;
/**
 * Records accepted per vault per day (UTC), times the account's cap factor.
 * Each one costs about two billed row writes (the row and its seq index),
 * whatever its size, and a push can carry MAX_PUSH: without this, overwriting
 * the same records over and over cost about $30 a day per account ($60 in its
 * first week) at the request cap alone. At this cap, about $0.20 a day. Real
 * days stay far below; a first sync of a big library spreads over a few days.
 * Past it, pushes wait for the next day (the busy answer); nothing else stops.
 */
export const MAX_CHANGES_PER_DAY = 100_000;

/**
 * Sweeps per vault per day (UTC), times the account's cap factor. Each reads
 * the vault's whole file list; the app sweeps a few times a day at most.
 */
export const MAX_SWEEPS_PER_DAY = 50;
/** Files one sweep deletes at most; `more` says there are others to go. */
export const SWEEP_BATCH = 2_000;
/** A pull's records together, in UTF-8 bytes (Durable Object calls carry at most 32 MB); at least one always comes. */
export const MAX_PULL_BYTES = 8_000_000;
/** Rows of each table one wipe call deletes; `done` is false until all are gone. */
export const WIPE_ROWS = 10_000;

/**
 * The vault's SQL, metered: each query runs only if the call's budget has
 * room, and its rows read and written are charged (meter.ts). Outside a
 * metered call (the constructor, tests calling methods directly) it runs as is.
 */
function meteredSql(raw: SqlStorage): SqlStorage {
  return {
    exec(query: string, ...bindings: unknown[]) {
      const m = currentMeter();
      m?.check();
      const cursor = raw.exec(query, ...bindings);
      m?.track(cursor);
      return cursor;
    },
    get databaseSize() {
      return raw.databaseSize;
    },
  } as unknown as SqlStorage;
}

// Type aliases (not interfaces) so they satisfy SqlStorage's row constraint.
export type Change = {
  key: string;
  hlc: string;
  payload: string;
};

export type StoredChange = Change & {
  seq: number;
  device: string;
};

export class Vault extends DurableObject<Env> {
  private sql: SqlStorage;
  private blobs: R2Bucket;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = meteredSql(ctx.storage.sql);
    this.blobs = meteredR2(env.BLOBS, false);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS changes (
      key TEXT PRIMARY KEY,
      seq INTEGER NOT NULL,
      hlc TEXT NOT NULL,
      device TEXT NOT NULL,
      payload TEXT NOT NULL
    )`);
    this.sql.exec("CREATE INDEX IF NOT EXISTS changes_seq ON changes(seq)");
    // The vault key, wrapped by the password and by the recovery key (see the
    // app's vaultCrypto.ts). The server can't unwrap it; it only stores it.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS vault_keys (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      envelope TEXT NOT NULL,
      version INTEGER NOT NULL
    )`);
    // One-time device links: the vault key sealed with a secret only the QR
    // code carries, waiting (briefly) for the new device to take it.
    this.sql.exec("CREATE TABLE IF NOT EXISTS usage (k TEXT PRIMARY KEY, v INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS blobs (id TEXT PRIMARY KEY, size INTEGER NOT NULL)");
    // When each file was (last) written, for the sweep's grace period. Files
    // from before this column count as old.
    const blobCols = this.sql.exec<{ name: string }>("PRAGMA table_info(blobs)").toArray();
    if (!blobCols.some((c) => c.name === "created_at"))
      this.sql.exec("ALTER TABLE blobs ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0");
    // R2's upload time of the counted copy: when two uploads of one file
    // overlap, the one R2 stored last is the one counted.
    if (!blobCols.some((c) => c.name === "uploaded_at"))
      this.sql.exec("ALTER TABLE blobs ADD COLUMN uploaded_at INTEGER NOT NULL DEFAULT 0");
    // Uploads let in but not landed yet; each holds its size until it settles.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS uploads (
      token TEXT PRIMARY KEY,
      id TEXT NOT NULL,
      size INTEGER NOT NULL,
      started INTEGER NOT NULL
    )`);
    this.sql.exec("INSERT OR IGNORE INTO usage (k, v) VALUES ('epoch', 0)");
    for (const k of FILE_TOTALS) this.sql.exec("INSERT OR IGNORE INTO usage (k, v) VALUES (?, 0)", k);
    for (const t of FILE_TRIGGERS) this.sql.exec(t);
    // New vaults, and ones counted the old way: (re)count records and files once.
    const acct = this.sql.exec<{ v: number }>("SELECT v FROM usage WHERE k = 'accounting'").toArray()[0]?.v ?? 0;
    if (acct < ACCOUNTING_VERSION)
      this.ctx.storage.transactionSync(() => {
        this.sql.exec(
          `INSERT OR REPLACE INTO usage (k, v) SELECT 'records', coalesce(sum(${RECORD_BYTES}), 0) FROM changes`
        );
        this.sql.exec("INSERT OR REPLACE INTO usage (k, v) SELECT 'blob_bytes', coalesce(sum(size), 0) FROM blobs");
        this.sql.exec("INSERT OR REPLACE INTO usage (k, v) SELECT 'blob_count', count(*) FROM blobs");
        this.sql.exec("INSERT OR REPLACE INTO usage (k, v) SELECT 'upload_bytes', coalesce(sum(size), 0) FROM uploads");
        this.sql.exec("INSERT OR REPLACE INTO usage (k, v) SELECT 'upload_count', count(*) FROM uploads");
        this.sql.exec("INSERT OR REPLACE INTO usage (k, v) VALUES ('accounting', ?)", ACCOUNTING_VERSION);
      });
    this.sql.exec(`CREATE TABLE IF NOT EXISTS links (
      id TEXT PRIMARY KEY,
      sealed TEXT NOT NULL,
      expires INTEGER NOT NULL
    )`);
  }

  /**
   * The Worker's only way in (meter.ts meteredVaults): run `method` under a
   * meter with `budget` nano-dollars, and report what it cost, the object's
   * running time included. A call past its budget stops before the query
   * that would pass it (a transaction it was in rolls back).
   */
  async metered(method: string, args: unknown[], budget: number): Promise<MeteredResult> {
    if (!VAULT_METHODS.has(method)) return { error: "no such method", cost: 0 };
    const m = new Meter(budget, "vault call");
    const started = Date.now();
    const cost = () => Math.ceil(m.close() + Math.max(0, Date.now() - started) * PRICE.doMs);
    try {
      const fn = (this as unknown as Record<string, (...a: unknown[]) => unknown>)[method];
      const value = await runMetered(m, () => fn.apply(this, args));
      return { value, cost: cost() };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e), over: e instanceof OverBudget, cost: cost() };
    }
  }

  private purgeLinks(): void {
    this.sql.exec("DELETE FROM links WHERE expires <= ?", Date.now());
  }

  putLink(id: string, sealed: string): { ok: boolean; expires: number } {
    this.purgeLinks();
    const open = this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM links WHERE id != ?", id).one().n;
    if (open >= MAX_LINKS) return { ok: false, expires: 0 };
    const expires = Date.now() + LINK_TTL_MS;
    this.sql.exec(
      "INSERT INTO links (id, sealed, expires) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET sealed = excluded.sealed, expires = excluded.expires",
      id,
      sealed,
      expires
    );
    return { ok: true, expires };
  }

  /** Hand the sealed key over once: it's deleted as it's read. */
  takeLink(id: string): string | null {
    this.purgeLinks();
    const row = this.sql.exec<{ sealed: string }>("SELECT sealed FROM links WHERE id = ?", id).toArray()[0];
    if (row) this.sql.exec("DELETE FROM links WHERE id = ?", id);
    return row?.sealed ?? null;
  }

  /** Still waiting? (false once used, cancelled or expired) */
  linkPending(id: string): boolean {
    this.purgeLinks();
    return this.sql.exec("SELECT 1 FROM links WHERE id = ?", id).toArray().length > 0;
  }

  cancelLink(id: string): void {
    this.sql.exec("DELETE FROM links WHERE id = ?", id);
  }

  getKeys(): { envelope: string | null; version: number } {
    const row = this.sql.exec<{ envelope: string; version: number }>("SELECT envelope, version FROM vault_keys").toArray()[0];
    return { envelope: row?.envelope ?? null, version: row?.version ?? 0 };
  }

  /**
   * Replace the envelope only if the caller saw the current version (0 = none
   * yet), so two devices can't overwrite each other's password change.
   */
  putKeys(envelope: string, expectVersion: number): { ok: boolean; version: number } {
    const { version } = this.getKeys();
    if (version !== expectVersion) return { ok: false, version };
    this.sql.exec(
      `INSERT INTO vault_keys (id, envelope, version) VALUES (1, ?, ?)
       ON CONFLICT (id) DO UPDATE SET envelope = excluded.envelope, version = excluded.version`,
      envelope,
      version + 1
    );
    return { ok: true, version: version + 1 };
  }

  /** Bytes stored: records (the change log) and blobs (files in R2, landed or on their way). Running totals only. */
  usage(): { records: number; blobs: number; total: number } {
    const records = this.counter("records");
    const blobs = this.counter("blob_bytes") + this.counter("upload_bytes");
    return { records, blobs, total: records + blobs };
  }

  /** Files counted and on their way (running totals). */
  fileCount(): { files: number; uploading: number } {
    return { files: this.counter("blob_count"), uploading: this.counter("upload_count") };
  }

  /**
   * Let an upload of `size` bytes in, if it fits under `limit`: it counts in
   * full until it settles, even when it replaces a copy of the same file. A
   * file that's no bigger than its counted copy is always let in (a retry).
   * Returns the token for `commitBlob` / `abortBlob`.
   */
  async reserveBlob(
    vault: string,
    id: string,
    size: number,
    limit: number,
    factor = 1,
    now = Date.now()
  ): Promise<{ ok: boolean; token: string; busy?: boolean; crowded?: boolean; tooMany?: boolean }> {
    const day = `uploads:${new Date(now).toISOString().slice(0, 10)}`;
    // Before settling: a refused upload costs no storage lookups.
    if (this.counter(day) >= MAX_UPLOADS_PER_DAY * factor) return { ok: false, token: "", busy: true };
    await this.settleUploads(vault, now);
    const { files, uploading } = this.fileCount();
    if (uploading >= MAX_OPEN_UPLOADS) return { ok: false, token: "", crowded: true };
    const counted = this.sql.exec<{ size: number }>("SELECT size FROM blobs WHERE id = ?", id).toArray()[0]?.size ?? -1;
    if (counted < 0 && files + uploading >= MAX_FILES) return { ok: false, token: "", tooMany: true };
    if (size > counted && this.usage().total + size > limit) return { ok: false, token: "" };
    const token = crypto.randomUUID();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("INSERT INTO uploads (token, id, size, started) VALUES (?, ?, ?, ?)", token, id, size, now);
      // One counter per day; earlier days' go.
      this.sql.exec("DELETE FROM usage WHERE k LIKE 'uploads:%' AND k != ?", day);
      this.sql.exec("INSERT INTO usage (k, v) VALUES (?, 1) ON CONFLICT (k) DO UPDATE SET v = v + 1", day);
    });
    return { ok: true, token };
  }

  /** The upload landed: count the size R2 stored instead of the reservation. Returns bytes used. */
  commitBlob(token: string, id: string, size: number, uploadedAt: number, now = Date.now()): number {
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM uploads WHERE token = ?", token);
      this.countBlob(id, size, uploadedAt, now);
    });
    return this.usage().total;
  }

  /** The upload failed: give its reservation back (the file's earlier copy, if any, still counts). */
  abortBlob(token: string): void {
    this.sql.exec("DELETE FROM uploads WHERE token = ?", token);
  }

  /** A file found in R2 that isn't counted (bookkeeping lost along the way) counts from now on. */
  adoptBlob(id: string, size: number, uploadedAt: number, now = Date.now()): void {
    if (this.sql.exec("SELECT 1 FROM blobs WHERE id = ?", id).toArray().length > 0) return;
    this.countBlob(id, size, uploadedAt, now);
  }

  /** Count R2's copy of a file unless a later one is already counted. */
  private countBlob(id: string, size: number, uploadedAt: number, now: number): void {
    this.sql.exec(
      `INSERT INTO blobs (id, size, created_at, uploaded_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET size = excluded.size, created_at = excluded.created_at,
         uploaded_at = excluded.uploaded_at
       WHERE excluded.uploaded_at >= blobs.uploaded_at`,
      id,
      size,
      now,
      uploadedAt
    );
  }

  private settling: Promise<void> | null = null;

  /**
   * Uploads unfinished for hours were most likely cut off before their
   * bookkeeping: count whatever R2 holds for them and drop the reservation.
   * One at a time: a call made while one runs waits for it instead of looking
   * up the same files again.
   */
  private settleUploads(vault: string, now: number): Promise<void> {
    this.settling ??= this.settleNow(vault, now).finally(() => (this.settling = null));
    return this.settling;
  }

  private async settleNow(vault: string, now: number): Promise<void> {
    const stale = this.sql
      .exec<{ token: string; id: string }>(
        `SELECT token, id FROM uploads WHERE started < ? LIMIT ${MAX_OPEN_UPLOADS}`,
        now - STALE_UPLOAD_MS
      )
      .toArray();
    for (const u of stale) {
      const obj = await this.blobs.head(`${vault}/${u.id}`);
      this.ctx.storage.transactionSync(() => {
        if (obj) this.countBlob(u.id, obj.size, obj.uploaded.getTime(), now);
        this.sql.exec("DELETE FROM uploads WHERE token = ?", u.token);
      });
    }
  }

  /**
   * Delete every file not in `live` (older than the grace period, and not
   * being uploaded right now), if the vault hasn't changed since `cursor`: the
   * caller's view is current. Files go from R2 first and stop counting after,
   * so an interrupted sweep can only leave a file counted, never stored free.
   * `waiting` files are unused but too new; `retryInMs` says when they can go.
   */
  async sweep(
    vault: string,
    cursor: number,
    live: string[],
    factor = 1,
    now = Date.now()
  ): Promise<
    | { ok: false; busy?: boolean }
    | { ok: true; removed: number; freed: number; waiting: number; retryInMs: number; usedBytes: number; more: boolean }
  > {
    // Each sweep reads the whole file list: a few a day is all the app needs.
    const day = `sweeps:${new Date(now).toISOString().slice(0, 10)}`;
    if (this.counter(day) >= MAX_SWEEPS_PER_DAY * factor) return { ok: false, busy: true };
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM usage WHERE k LIKE 'sweeps:%' AND k != ?", day);
      this.sql.exec("INSERT INTO usage (k, v) VALUES (?, 1) ON CONFLICT (k) DO UPDATE SET v = v + 1", day);
    });
    if (cursor !== this.cursor()) return { ok: false };
    const keep = new Set(live);
    const moving = new Set(this.sql.exec<{ id: string }>("SELECT id FROM uploads").toArray().map((u) => u.id));
    const unused = this.sql
      .exec<{ id: string; size: number; created_at: number }>("SELECT id, size, created_at FROM blobs")
      .toArray()
      .filter((b) => !keep.has(b.id) && !moving.has(b.id));
    const allOld = unused.filter((b) => b.created_at < now - SWEEP_GRACE_MS);
    const old = allOld.slice(0, SWEEP_BATCH);
    const young = unused.filter((b) => b.created_at >= now - SWEEP_GRACE_MS);
    // A loop, not Math.min(...list): spreading a long list overflows the stack.
    let youngest = Infinity;
    for (const b of young) if (b.created_at < youngest) youngest = b.created_at;
    const retryInMs = young.length ? Math.max(0, youngest + SWEEP_GRACE_MS - now) : 0;
    let removed = 0;
    let freed = 0;
    if (old.length > 0) {
      for (let i = 0; i < old.length; i += 1000)
        await this.blobs.delete(old.slice(i, i + 1000).map((b) => `${vault}/${b.id}`));
      this.ctx.storage.transactionSync(() => {
        for (const b of old) {
          // Rewritten while R2 was deleting it: devices re-check after the epoch bump.
          const same = this.sql.exec("SELECT 1 FROM blobs WHERE id = ? AND created_at = ?", b.id, b.created_at).toArray();
          if (same.length === 0) continue;
          this.sql.exec("DELETE FROM blobs WHERE id = ?", b.id);
          removed += 1;
          freed += b.size;
        }
        this.sql.exec("UPDATE usage SET v = v + 1 WHERE k = 'epoch'");
      });
    }
    return { ok: true, removed, freed, waiting: young.length, retryInMs, usedBytes: this.usage().total, more: allOld.length > old.length };
  }

  /** Counted sizes of the given files and records (absent ones are left out). */
  sizes(blobIds: string[], keys: string[]): { blobs: Record<string, number>; keys: Record<string, number> } {
    const blobs: Record<string, number> = {};
    const out: Record<string, number> = {};
    for (const id of new Set(blobIds)) {
      const row = this.sql.exec<{ size: number }>("SELECT size FROM blobs WHERE id = ?", id).toArray()[0];
      if (row) blobs[id] = row.size;
    }
    for (const k of new Set(keys)) {
      const row = this.sql.exec<{ len: number }>(`SELECT ${RECORD_BYTES} AS len FROM changes WHERE key = ?`, k).toArray()[0];
      if (row) out[k] = row.len;
    }
    return { blobs, keys: out };
  }

  /**
   * Which of these files are counted, and whether the caller may look them up
   * in R2 (`lookup`; taken off today's MAX_LOOKUPS_PER_DAY). When it may not,
   * `counted` is the answer: nearly always the same as R2's.
   */
  checkFiles(ids: string[], factor = 1, now = Date.now()): { counted: string[]; lookup: boolean } {
    const counted = ids.filter((id) => this.sql.exec("SELECT 1 FROM blobs WHERE id = ?", id).toArray().length > 0);
    const day = `lookups:${new Date(now).toISOString().slice(0, 10)}`;
    if (this.counter(day) + ids.length > MAX_LOOKUPS_PER_DAY * factor) return { counted, lookup: false };
    if (ids.length > 0)
      this.ctx.storage.transactionSync(() => {
        // One counter per day; earlier days' go.
        this.sql.exec("DELETE FROM usage WHERE k LIKE 'lookups:%' AND k != ?", day);
        this.sql.exec("INSERT INTO usage (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = v + excluded.v", day, ids.length);
      });
    return { counted, lookup: true };
  }

  private epoch(): number {
    return this.sql.exec<{ v: number }>("SELECT v FROM usage WHERE k = 'epoch'").one().v;
  }

  private cursor(): number {
    const top = (this.sql.exec<{ s: number | null }>("SELECT max(seq) AS s FROM changes").one().s ?? 0) as number;
    return Math.max(top, this.counter("seq_floor"));
  }

  private counter(k: string): number {
    return this.sql.exec<{ v: number }>("SELECT v FROM usage WHERE k = ?", k).toArray()[0]?.v ?? 0;
  }

  /**
   * Deletes every file and record (not the key envelope). Files go from R2 a
   * page at a time; call again until `done`. Returns what's left counted.
   */
  async wipe(vault: string): Promise<{ done: boolean; usedBytes: number }> {
    const page = await this.blobs.list({ prefix: `${vault}/`, limit: 1000 });
    if (page.objects.length) await this.blobs.delete(page.objects.map((o) => o.key));
    if (page.truncated) return { done: false, usedBytes: this.usage().total };
    // WIPE_ROWS of each table per call, so each call's cost has a ceiling. The
    // per-row triggers are off meanwhile (each would add two writes a row);
    // the totals are set once everything is gone.
    let left = false;
    this.ctx.storage.transactionSync(() => {
      // The floor first: no device's cursor may end up ahead of the vault.
      this.sql.exec("INSERT OR REPLACE INTO usage (k, v) VALUES ('seq_floor', ?)", this.cursor());
      this.sql.exec("DROP TRIGGER IF EXISTS blobs_del");
      this.sql.exec("DROP TRIGGER IF EXISTS uploads_del");
      for (const t of ["changes", "blobs", "uploads"])
        this.sql.exec(`DELETE FROM ${t} WHERE rowid IN (SELECT rowid FROM ${t} LIMIT ${WIPE_ROWS})`);
      for (const t of FILE_TRIGGERS) this.sql.exec(t);
      left = ["changes", "blobs", "uploads"].some((t) => this.sql.exec(`SELECT 1 FROM ${t} LIMIT 1`).toArray().length > 0);
      if (left) return;
      this.sql.exec("DELETE FROM links");
      for (const k of ["records", ...FILE_TOTALS]) this.sql.exec("INSERT OR REPLACE INTO usage (k, v) VALUES (?, 0)", k);
      this.sql.exec("UPDATE usage SET v = v + 1 WHERE k = 'epoch'");
      this.sql.exec("INSERT INTO usage (k, v) VALUES ('generation', 1) ON CONFLICT (k) DO UPDATE SET v = v + 1");
    });
    return { done: !left, usedBytes: this.usage().total };
  }

  /**
   * Store changes that are newer than what the vault holds; report the rest as
   * stale. The whole batch is refused (`full`) if it would grow the vault past
   * `limit` bytes.
   */
  push(
    device: string,
    changes: Change[],
    limit = Number.MAX_SAFE_INTEGER,
    factor = 1,
    now = Date.now()
  ): { accepted: number; stale: string[]; cursor: number; usedBytes: number; full?: boolean; busy?: boolean } {
    const stale: string[] = [];
    // Checked before anything is written, so a refused push costs no writes; a
    // push let in at the edge can pass the cap by at most MAX_PUSH.
    const day = `changes:${new Date(now).toISOString().slice(0, 10)}`;
    if (changes.length > 0 && this.counter(day) >= MAX_CHANGES_PER_DAY * factor)
      return { accepted: 0, stale: [], cursor: this.cursor(), usedBytes: this.usage().total, busy: true };
    // Decide every change, and the storage it adds, before writing any: a push
    // refused for space must cost no writes. (Rows written and then rolled back
    // are still billed, and a refused push never reaches the daily cap.)
    const seen = new Map<string, { hlc: string; len: number } | null>();
    const take: Change[] = [];
    let delta = 0;
    for (const c of changes) {
      let cur = seen.get(c.key);
      if (cur === undefined)
        cur =
          this.sql
            .exec<{ hlc: string; len: number }>(`SELECT hlc, ${RECORD_BYTES} AS len FROM changes WHERE key = ?`, c.key)
            .toArray()[0] ?? null;
      if (cur && cur.hlc >= c.hlc) {
        seen.set(c.key, cur);
        stale.push(c.key);
        continue;
      }
      const len = changeBytes(c);
      delta += len - (cur?.len ?? 0);
      seen.set(c.key, { hlc: c.hlc, len });
      take.push(c);
    }
    if (delta > 0) {
      const used = this.usage();
      if (used.total + delta > limit || used.records + delta > MAX_RECORD_BYTES)
        return { accepted: 0, stale: [], cursor: this.cursor(), usedBytes: used.total, full: true };
    }
    if (take.length > 0)
      this.ctx.storage.transactionSync(() => {
        let seq = this.cursor();
        for (const c of take) {
          seq += 1;
          this.sql.exec(
            `INSERT INTO changes (key, seq, hlc, device, payload) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (key) DO UPDATE SET seq = excluded.seq, hlc = excluded.hlc,
               device = excluded.device, payload = excluded.payload`,
            c.key,
            seq,
            c.hlc,
            device,
            c.payload
          );
        }
        this.sql.exec("UPDATE usage SET v = v + ? WHERE k = 'records'", delta);
        // One counter per day; earlier days' go.
        this.sql.exec("DELETE FROM usage WHERE k LIKE 'changes:%' AND k != ?", day);
        this.sql.exec(
          "INSERT INTO usage (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = v + excluded.v",
          day,
          take.length
        );
      });
    return { accepted: take.length, stale, cursor: this.cursor(), usedBytes: this.usage().total };
  }

  /**
   * Changes after `since`, oldest first; `epoch` counts sweeps that deleted
   * files; `generation` counts wipes; `usedBytes` the vault's storage.
   */
  pull(
    since: number,
    limit: number
  ): { changes: StoredChange[]; cursor: number; more: boolean; epoch: number; generation: number; usedBytes: number } {
    // Read row by row, up to `limit` and MAX_PULL_BYTES (always at least one
    // row): a call carries 32 MB at most, and rows can be 1.5 MB each.
    const cursor = this.sql.exec<StoredChange>(
      "SELECT key, seq, hlc, device, payload FROM changes WHERE seq > ? ORDER BY seq LIMIT ?",
      since,
      limit + 1
    );
    const changes: StoredChange[] = [];
    let bytes = 0;
    let more = false;
    for (const row of cursor) {
      bytes += utf8Length(row.payload) + utf8Length(row.key);
      if (changes.length >= limit || (changes.length > 0 && bytes > MAX_PULL_BYTES)) {
        more = true;
        break;
      }
      changes.push(row);
    }
    return {
      changes,
      cursor: changes.length ? changes[changes.length - 1].seq : since,
      more,
      epoch: this.epoch(),
      generation: this.counter("generation"),
      usedBytes: this.usage().total,
    };
  }
}
