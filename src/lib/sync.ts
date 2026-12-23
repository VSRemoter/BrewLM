/**
 * BrewLM Sync engine — milestones 2a–2c: end-to-end encrypted records and
 * media, a dev server, polling.
 *
 * A sync cycle PULLS changes other devices made (server `seq` after our
 * cursor) and applies them in one transaction (src-tauri/src/sync.rs on desktop,
 * syncApply.ts on the web; both settle conflicts the same way), then PUSHES rows the change-tracking triggers
 * put in `sync_outbox` (db.ts). Pulling first means a conflicting edit made
 * elsewhere is seen before ours goes out. A cycle runs as soon as there's
 * something to upload (the outbox is checked locally every few seconds), and
 * otherwise every 30 s or when the window regains focus, to pick up other
 * devices' changes without a constant stream of requests.
 *
 * Versions are hybrid logical clocks — `<ms>:<counter>:<device id>` strings
 * that sort as text: wall-clock time, kept ahead of every version this device
 * has seen so a slow clock can't make new edits look old. Last writer wins
 * per row.
 *
 * Everything leaves the device encrypted with the vault key (vaultCrypto.ts):
 * a record `{ v, tbl, id, deleted, row }` is stored under a hidden id of
 * `tbl:id`; one too big for the change log is uploaded as an encrypted blob
 * and its record becomes `{ v, blob }`. Media files are blobs under a hidden
 * id of their content-hash name; every download is decrypted and checked
 * against that name. Rows may arrive before their files: missing files are
 * fetched as they appear, and images re-render once theirs lands.
 *
 * The vault key is kept in this install's `sync-device.json`, outside the
 * database, so it never ends up in a backup. Settings → Sync signs in by email
 * (an account = one vault, with a trial or a plan), then sets up or unlocks
 * the vault (password, recovery key, or a link code from a signed-in device —
 * see `startDeviceLink`). Without an active plan the account is read-only:
 * this device keeps pulling but doesn't upload.
 *
 * Release builds sync with https://sync.brewlm.com. Dev builds use
 * `BREWLM_SYNC_URL` (none = sync off); `BREWLM_SYNC_TOKEN` (+ `_VAULT`,
 * `_PASSWORD`) skips accounts for the two-copy dev setup.
 */
import { platform } from "../platform";
import { BLOB_PREFIX, blobRefsIn, markArrived, MAX_SYNC_FILE_BYTES, mediaBytes, mediaFileSize, putBlob } from "./blobs";
import { shareAppUrl } from "./shareLinks";
import { blobRecency, getDb, referencedBlobRefs, SYNCED_TABLES, uid } from "./db";
import { filesStayHere, isLocalRow, loadLocalScope, onLocalOnlyChange } from "./localOnly";
import {
  createEnvelope,
  decryptBlob,
  decryptRecord,
  deriveKeys,
  encryptBlob,
  encryptRecord,
  type Envelope,
  formatLinkCode,
  formatRecoveryKey,
  fromBase64,
  hiddenId,
  linkId,
  linkUri,
  newLinkSecret,
  openLink,
  parseLink,
  sealForLink,
  newRecoveryKey,
  newVaultKey,
  rewrapPassword,
  rewrapRecovery,
  toBase64,
  unlockWithPassword,
  unlockWithRecovery,
  type VaultKeys,
} from "./vaultCrypto";

interface SyncConfig {
  url: string;
  /** A session token after sign-in (or the dev token). */
  token: string;
  vault: string;
  /** Dev only: set up or unlock with this password, without the UI. */
  password?: string | null;
}

/** What the build provides: the server, and (dev) a shared token instead of an account. */
interface ServerConfig {
  url: string;
  token?: string | null;
  vault?: string;
  password?: string | null;
}

/** The signed-in account, kept in sync-device.json. */
interface Account {
  session: string;
  email: string;
  vault: string;
}

/** From GET /v1/me. */
export interface AccountInfo {
  email: string;
  plan: "trial" | "sync" | "plus" | "pro" | "max" | "none";
  /** False when the trial ended without a plan: download only. */
  canSync: boolean;
  limitBytes: number;
  usedBytes: number;
  trialEndsAt: number;
  periodEnd: number | null;
  cancelAtPeriodEnd: boolean;
  /** Paid plans: how it's billed (null when the server can't tell). */
  interval?: "month" | "year" | null;
  /** Whether BrewLM AI and the AI Tall and AI Latte plans are offered to this account (the server's for-sale switch). */
  aiForSale?: boolean;
  /**
   * Paid plans: what "Get a refund" does now. ask: sends a request to BrewLM;
   * asked: one is waiting; none: nothing to refund. full: refunds everything at
   * once (older servers only). Missing on even older ones, which can't cancel either.
   */
  refund?: { kind: "full" | "ask" | "asked" | "none"; until: number | null } | null;
}

export type PaidPlan = "sync" | "plus" | "pro" | "max";

interface Payload {
  v: 1;
  tbl: string;
  id: string;
  deleted: boolean;
  row?: Record<string, unknown>;
  /** Set instead of the fields above when the record was stored as a blob. */
  blob?: string;
}

/** What a pull changed, for views that need to reload. */
export interface RemoteChanges {
  tables: Set<string>;
  notebookIds: Set<string>;
  chatIds: Set<string>;
}

export type SyncState =
  /** No sync server configured in this build. */
  | "off"
  /** Needs an account: sign in by email. */
  | "signed-out"
  /** Server reachable, no vault yet: create one with a password. */
  | "setup"
  /** The vault exists but this device hasn't unlocked it. */
  | "locked"
  | "on";

export interface SyncStatus {
  state: SyncState;
  /** Last problem, cleared by the next good cycle. */
  error?: string;
  lastSyncAt?: number;
  syncApiKeys: boolean;
  /** Signed-in account and plan (absent in the dev-token setup). */
  account?: AccountInfo;
  /** Files on this device too large to sync (over MAX_SYNC_FILE_BYTES); they stay here. */
  tooLarge?: number;
  /** The plan's storage is full: changes that don't fit wait; the rest keeps syncing. */
  storageFull?: boolean;
  /** Recordings kept on this device because they'd fill the plan's storage (fitsInSync). */
  noRoom?: number;
  /**
   * Desktop: the size of the files this device's synced notebooks point at
   * (what the plan has to hold), measured when files are scanned. Bigger than
   * the plan's room → SyncFitDialog offers to choose which notebooks' files sync.
   */
  libraryBytes?: number;
}

/** How often the outbox is checked (locally — no request unless there's something to send). */
const TICK_MS = 3000;
/** How often other devices' changes are fetched when nothing else prompts a cycle. */
const PULL_MS = import.meta.env.DEV ? 3000 : 30_000;
const MAX_BACKOFF_MS = 60_000;
/** After "too many requests" (429) or "paused" (503): the server asked for a rest, so wait longer than for a network error. */
const BUSY_BACKOFF_MS = 5 * 60_000;
const PUSH_BATCH = 200;
/** Records per push together, in characters (the server takes 20M). */
const PUSH_CHARS = 8_000_000;
/** Records above this travel as blobs (the server's change-log cap is 1.5M chars, after base64). */
const MAX_INLINE = 1_000_000;
/** Larger than any real row; such a record is kept local and logged. */
const MAX_RECORD = 50_000_000;
/** Tables whose rows hold files themselves (an edit can drop one). Messages only matter when they carry one. */
const FILE_TABLES = new Set(["notebooks", "folders", "sources", "images", "artifacts"]);
/** Tables whose rows can point at media files (refresh views when files land). */
const MEDIA_TABLES = ["notebooks", "folders", "sources", "images", "artifacts", "messages"];
/**
 * A file the server doesn't have is asked for again after this, doubling with
 * each miss up to DOWNLOAD_RETRY_MAX_MS: one another device is still uploading
 * arrives soon, while one it keeps to itself (files too large to sync, or a
 * notebook whose files stay on that device) costs a few checks a day.
 */
const DOWNLOAD_RETRY_MS = 30_000;
const DOWNLOAD_RETRY_MAX_MS = 6 * 60 * 60_000;
/**
 * How often the plan is refreshed while syncing (and whenever Settings → Sync
 * opens). Storage use doesn't wait for this: every pull, push, upload and
 * sweep reports it (`noteUsage`).
 */
const ACCOUNT_REFRESH_MS = import.meta.env.DEV ? 60_000 : 10 * 60_000;
export const MIN_PASSWORD = 10;

/** Settings that describe this machine, never another device. */
const LOCAL_SETTINGS = new Set([
  "localBaseUrl",
  "localKey",
  "localContext",
  "localEmbedModel",
  "localEmbedBaseUrl",
  "localEmbedKey",
  "localVisionModel",
  "localVisionBaseUrl",
  "localVisionKey",
  "localTtsBaseUrl",
  "localTtsEngine",
  "localTtsKey",
  "localSttEngine",
  "builtinWhisperModel",
  "localSttBaseUrl",
  "localSttKey",
  "localSttModel",
  // A SearXNG address is this machine's; the choice follows it.
  "searchService",
  "searxngUrl",
  "imageRunsOn",
  "localImageBaseUrl",
  "localImageKey",
  "localImageModel",
  "localImageApi",
  "localImageWorkflow",
  "customModels.local",
  // Where each job runs depends on what this computer has set up.
  "visionRunsOn",
  "transcribeRunsOn",
  // Moving backgrounds may suit the desk computer and not the phone.
  "animateBackgrounds",
  // The Dock icon is this computer's.
  "appIcon",
  // Whether this install has seen the tour (tour.ts).
  "tour",
]);
const LOCAL_SETTING_PREFIXES = ["condense."]; // per-notebook caches, rebuilt on demand
const API_KEY_SETTINGS = new Set([
  "anthropicKey",
  "openaiKey",
  "openaiTtsKey",
  "openrouterKey",
  "openrouterTtsKey",
  "elevenlabsKey",
  "braveKey",
  "tavilyKey",
]);

/* --------------------------------- state --------------------------------- */

async function getState(key: string): Promise<string> {
  const d = await getDb();
  const rows = await d.select<{ value: string }[]>("SELECT value FROM sync_state WHERE key = $1", [key]);
  return rows[0]?.value ?? "";
}

async function setState(key: string, value: string): Promise<void> {
  const d = await getDb();
  await d.execute(
    "INSERT INTO sync_state (key, value) VALUES ($1, $2) ON CONFLICT(key) DO UPDATE SET value = $2",
    [key, value]
  );
}

/** This install's own values (device id, vault key, account): never in the database or backups. */
const deviceStore = platform.kv;

/**
 * This install's device id lives outside the database, so a database that
 * arrived from elsewhere (a restored backup, a copied folder) is noticed: it
 * adopts this install's id and re-pulls from the start, and last-writer-wins
 * decides, row by row, which version is newer.
 */
async function deviceId(): Promise<string> {
  let id = await deviceStore.get<string>("deviceId");
  if (!id) {
    id = uid();
    await deviceStore.set("deviceId", id);
  }
  if ((await getState("device_id")) !== id) {
    await setState("device_id", id);
    await setState("cursor", "0");
  }
  return id;
}

/* ------------------------------ clock (HLC) ------------------------------ */

const pad = (n: number, w: number) => String(n).padStart(w, "0");

class Clock {
  constructor(
    private device: string,
    private ms = 0,
    private counter = 0
  ) {}

  static parse(device: string, last: string): Clock {
    const [ms, counter] = last.split(":").map(Number);
    return new Clock(device, ms || 0, counter || 0);
  }

  /** A version newer than anything seen, and no older than `atLeastMs`. */
  next(atLeastMs: number): string {
    const ms = Math.max(Date.now(), atLeastMs);
    if (ms > this.ms) {
      this.ms = ms;
      this.counter = 0;
    } else if (++this.counter > 9999) {
      this.ms += 1;
      this.counter = 0;
    }
    return `${pad(this.ms, 13)}:${pad(this.counter, 4)}:${this.device}`;
  }

  /** Keep our next versions ahead of one seen from another device. */
  observe(hlc: string): void {
    const [ms, counter] = hlc.split(":").map(Number);
    if (ms > this.ms || (ms === this.ms && counter > this.counter)) {
      this.ms = ms;
      this.counter = counter;
    }
  }

  toString(): string {
    return `${this.ms}:${this.counter}`;
  }
}

/** Log to the console and the launching terminal (see `sync_log`). */
function log(line: string, warn = false): void {
  (warn ? console.warn : console.info)(`sync: ${line}`);
  platform.sync.log(line);
}

/* --------------------------------- server -------------------------------- */

/** Refuses to talk to the vault once this device is being erased (haltSync). */
function refuseIfHalted(): void {
  if (halted) throw new Error("Sync has stopped on this device.");
}

async function api<T>(cfg: SyncConfig, path: string, body?: unknown, method?: string): Promise<T> {
  refuseIfHalted();
  const res = await platform.fetch(`${cfg.url.replace(/\/$/, "")}/v1/vaults/${cfg.vault}/${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { authorization: `Bearer ${cfg.token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    connectTimeout: 15000,
  });
  if (!res.ok) throw await serverError(res);
  return (await res.json()) as T;
}

/** Errors worded for people; 402/413 also tell the loop to stop uploading. */
async function serverError(res: Response): Promise<Error> {
  let detail = "";
  try {
    detail = ((await res.json()) as { error?: string }).error ?? "";
  } catch {
    /* not JSON */
  }
  if (res.status === 402) return new Error(`sync server: HTTP 402 ${detail || "No active plan."}`);
  if (res.status === 413 && detail === "storage full")
    return new Error("sync server: HTTP 413 Your sync storage is full. Choose a bigger plan or remove large files.");
  if (res.status === 401) return new Error("sync server: HTTP 401 Signed out — sign in again in Settings → Sync.");
  return new Error(`sync server: HTTP ${res.status} ${detail}`.trim());
}

function blobUrl(cfg: SyncConfig, id: string): string {
  return `${cfg.url.replace(/\/$/, "")}/v1/vaults/${cfg.vault}/blobs/${encodeURIComponent(id)}`;
}

async function putRemoteBlob(cfg: SyncConfig, id: string, bytes: Uint8Array): Promise<void> {
  refuseIfHalted();
  const res = await platform.fetch(blobUrl(cfg, id), {
    method: "PUT",
    headers: { authorization: `Bearer ${cfg.token}`, "content-type": "application/octet-stream" },
    body: bytes,
    connectTimeout: 15000,
  });
  if (!res.ok) throw await serverError(res);
  // Older servers answer 204 with no body.
  if (res.headers.get("content-type")?.includes("json"))
    noteUsage(((await res.json()) as { usedBytes?: number }).usedBytes);
}

/** The server's latest count of this vault's storage, shown in Settings → Sync right away. */
function noteUsage(usedBytes: number | undefined): void {
  // Space freed (deletions, a sweep): what waited for it can try again now.
  if (typeof usedBytes === "number") {
    if (full.at && lastUsedBytes >= 0 && usedBytes < lastUsedBytes) void clearFull();
    lastUsedBytes = usedBytes;
  }
  const acct = status.account;
  if (typeof usedBytes !== "number" || !acct || acct.usedBytes === usedBytes) return;
  setStatus({ account: { ...acct, usedBytes } });
}

/** The blob's bytes, or null if the server doesn't have it (yet). */
async function getRemoteBlob(cfg: SyncConfig, id: string): Promise<Uint8Array | null> {
  refuseIfHalted();
  const res = await platform.fetch(blobUrl(cfg, id), {
    headers: { authorization: `Bearer ${cfg.token}` },
    connectTimeout: 15000,
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`sync server: download: HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

async function getEnvelope(cfg: SyncConfig): Promise<{ envelope: Envelope | null; version: number }> {
  const res = await api<{ envelope: string | null; version: number }>(cfg, "keys");
  return { envelope: res.envelope ? (JSON.parse(res.envelope) as Envelope) : null, version: res.version };
}

async function putEnvelope(cfg: SyncConfig, envelope: Envelope, expectVersion: number): Promise<void> {
  const res = await platform.fetch(`${cfg.url.replace(/\/$/, "")}/v1/vaults/${cfg.vault}/keys`, {
    method: "PUT",
    headers: { authorization: `Bearer ${cfg.token}`, "content-type": "application/json" },
    body: JSON.stringify({ envelope: JSON.stringify(envelope), expectVersion }),
    connectTimeout: 15000,
  });
  if (res.status === 409) throw new Error("Another device changed the sync password at the same time. Try again.");
  if (!res.ok) throw new Error(`sync server: HTTP ${res.status}`);
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function syncsSetting(key: string, syncKeys: boolean): boolean {
  if (LOCAL_SETTINGS.has(key) || LOCAL_SETTING_PREFIXES.some((p) => key.startsWith(p))) return false;
  return syncKeys || !API_KEY_SETTINGS.has(key);
}

/* ---------------------------------- pull --------------------------------- */

/** Records that wouldn't decrypt, logged once each (wrong vault key, tampering). */
const unreadable = new Set<string>();

async function pull(cfg: SyncConfig, keys: VaultKeys, device: string, clock: Clock, out: RemoteChanges): Promise<void> {
  const syncKeys = (await getState("sync_api_keys")) !== "0";
  let cursor = Number((await getState("cursor")) || "0");
  for (;;) {
    const res = await api<{
      changes: { key: string; hlc: string; payload: string }[];
      cursor: number;
      more: boolean;
      epoch?: number;
      generation?: number;
      usedBytes?: number;
    }>(cfg, `pull?since=${cursor}&limit=500`);
    if (await noteGeneration(res.generation)) {
      // The server's copy is gone: this device's library goes up again from the outbox.
      cursor = 0;
      continue;
    }
    await noteSweeps(res.epoch);
    noteUsage(res.usedBytes);
    const batch: { tbl: string; row_id: string; hlc: string; deleted: boolean; row?: Record<string, unknown> }[] = [];
    for (const c of res.changes) {
      clock.observe(c.hlc);
      let p: Payload;
      let pointer: string | null = null;
      try {
        p = JSON.parse(await decryptRecord(keys, c.key, c.payload));
        if (p.blob) {
          pointer = p.blob;
          const sealed = await getRemoteBlob(cfg, p.blob);
          if (!sealed) throw new Error(`record blob is missing`);
          p = JSON.parse(new TextDecoder().decode(await decryptBlob(keys, p.blob, sealed)));
        }
        // The record must be the one its (hidden) key names.
        if ((await hiddenId(keys, `${p.tbl}:${p.id}`)) !== c.key) throw new SyntaxError("key mismatch");
        // This is the server's current record for the row, whether or not it wins here.
        await setRecordBlob(p.tbl, p.id, pointer);
      } catch (e) {
        if (!(e instanceof Error) || e.message.startsWith("sync server")) throw e; // network: retry the page
        if (!unreadable.has(c.key)) log(`skipped a record that doesn't decrypt (${e.message})`, true);
        unreadable.add(c.key);
        continue;
      }
      if (p.v !== 1 || !(p.tbl in SYNCED_TABLES)) continue; // from a newer app version
      if (p.tbl === "settings" && !syncsSetting(p.id, syncKeys)) continue;
      batch.push({ tbl: p.tbl, row_id: p.id, hlc: c.hlc, deleted: p.deleted, row: p.row });
    }
    // Items kept on this device (localOnly.ts) aren't removed by another
    // device; an edit from one is taken here (and left alone on the server).
    const echoes: { tbl: string; row_id: string }[] = [];
    if (batch.length > 0) {
      const d = await getDb();
      const scope = await loadLocalScope();
      // A deletion carries no row: whether it's inside a local notebook or chat
      // is read from this device's copy (one query per table, and only when
      // something here is local at all).
      const stored = new Map<string, Record<string, unknown>>();
      if (scope.notebooks.size > 0 || scope.chats.size > 0) {
        const byTable = new Map<string, string[]>();
        for (const c of batch)
          if (c.deleted && c.tbl !== "notebooks" && c.tbl !== "settings")
            byTable.set(c.tbl, [...(byTable.get(c.tbl) ?? []), c.row_id]);
        for (const [tbl, ids] of byTable) {
          const pk = SYNCED_TABLES[tbl];
          for (let i = 0; i < ids.length; i += 500) {
            const part = ids.slice(i, i + 500);
            const found = await d.select<Record<string, unknown>[]>(
              `SELECT * FROM ${tbl} WHERE ${pk} IN (${part.map((_, j) => `$${j + 1}`).join(", ")})`,
              part
            );
            for (const r of found) stored.set(`${tbl}:${r[pk]}`, r);
          }
        }
      }
      const keep: typeof batch = [];
      for (const c of batch) {
        const here = c.deleted ? stored.get(`${c.tbl}:${c.row_id}`) : c.row;
        if (!isLocalRow(scope, c.tbl, c.row_id, here)) keep.push(c);
        else if (c.deleted)
          await d.execute("INSERT OR IGNORE INTO sync_local_gone (tbl, row_id) VALUES ($1, $2)", [c.tbl, c.row_id]);
        else {
          keep.push(c);
          // Our own earlier upload coming back says nothing about other devices.
          if (!c.hlc.endsWith(`:${device}`)) echoes.push(c);
        }
      }
      batch.splice(0, batch.length, ...keep);
    }
    if (batch.length > 0) {
      const { applied } = await platform.sync.apply(device, batch);
      for (const i of applied) {
        const { tbl, row_id, row } = batch[i];
        out.tables.add(tbl);
        if (tbl === "notebooks") out.notebookIds.add(row_id);
        if (tbl === "chats") out.chatIds.add(row_id);
        if (typeof row?.notebook_id === "string") out.notebookIds.add(row.notebook_id);
        if (typeof row?.chat_id === "string") out.chatIds.add(row.chat_id);
        if (row) for (const ref of blobRefsIn(JSON.stringify(row))) media.wanted.add(ref.slice(BLOB_PREFIX.length));
      }
    }
    if (echoes.length > 0) {
      // Another device sent it after this one stopped syncing it: that device
      // wants it synced. Its copy stays on the server (removing it again would
      // make that device delete its own copy, if it no longer keeps it local);
      // this device just never sends anything for it.
      const d = await getDb();
      for (const c of echoes)
        await d.execute("INSERT OR IGNORE INTO sync_local_gone (tbl, row_id) VALUES ($1, $2)", [c.tbl, c.row_id]);
    }
    cursor = res.cursor;
    await setState("cursor", String(cursor));
    if (!res.more) return;
  }
}

/* ---------------------------------- push --------------------------------- */

/** Rows too big to send at all (kept in the outbox and logged once). */
const oversized = new Set<string>();

/**
 * The server said storage is full. Instead of failing every cycle (which
 * also stopped edits elsewhere from uploading, and the sweep that frees
 * space from running), what doesn't fit waits: those records stay in the
 * outbox, listed in `sync_held` (db.ts), and files stay in `media.toUpload`;
 * everything else (deletions, small edits that fit) keeps syncing. Retried
 * after FULL_RETRY_MS, or as soon as the server reports less storage used.
 */
const full = { at: 0 };
/** The server's last storage figure, to notice space being freed (-1 = none yet). */
let lastUsedBytes = -1;
const FULL_RETRY_MS = 5 * 60_000;

/**
 * How long one cycle spends uploading files. A big upload (a large notebook
 * synced again) is spread over several cycles, so other devices' changes are
 * still pulled every minute or so instead of waiting hours. 0 = no limit.
 */
const CYCLE_UPLOAD_MS = 60_000;
let uploadDeadline = 0;
const pastUploadBudget = () => uploadDeadline > 0 && Date.now() > uploadDeadline;

const isStorageFull = (e: unknown) => e instanceof Error && /HTTP 413 Your sync storage is full/.test(e.message);

/** Outbox rows that aren't waiting on free space (SQL, for `sync_outbox o`). */
const NOT_HELD = "NOT EXISTS (SELECT 1 FROM sync_held h WHERE h.tbl = o.tbl AND h.row_id = o.row_id)";

function noteFull(): void {
  if (!full.at) log("sync storage is full: changes that don't fit wait until space frees up", true);
  full.at = Date.now();
  setStatus({ storageFull: true });
}

async function hold(labels: { tbl: string; row_id: string }[]): Promise<void> {
  // Space was freed meanwhile (this push's deletions): they simply go again.
  if (!full.at) return;
  const d = await getDb();
  for (const l of labels) await d.execute("INSERT OR IGNORE INTO sync_held (tbl, row_id) VALUES ($1, $2)", [l.tbl, l.row_id]);
}

async function clearFull(): Promise<void> {
  if (!full.at) return;
  full.at = 0;
  await (await getDb()).execute("DELETE FROM sync_held");
  setStatus({ storageFull: false });
  wakeSoon = true;
}

/** Things wait (rather than being retried every few seconds) while storage is full. */
async function storageFullNow(): Promise<boolean> {
  if (full.at && Date.now() - full.at >= FULL_RETRY_MS) await clearFull();
  return full.at > 0;
}

/** Push the outbox; returns how many records the server accepted. */
async function push(cfg: SyncConfig, keys: VaultKeys, device: string, clock: Clock): Promise<number> {
  const d = await getDb();
  const syncKeys = (await getState("sync_api_keys")) !== "0";
  let accepted = 0;
  await storageFullNow(); // time to try what was waiting on space again?
  for (;;) {
    const skip = [...oversized];
    const entries = await d.select<{ tbl: string; row_id: string; changed_at: number }[]>(
      `SELECT tbl, row_id, changed_at FROM sync_outbox o WHERE ${NOT_HELD}
       ${skip.length ? `AND (tbl || ':' || row_id) NOT IN (${skip.map((_, i) => `$${i + 1}`).join(", ")})` : ""}
       ORDER BY changed_at LIMIT ${PUSH_BATCH}`,
      skip
    );
    if (entries.length === 0) return accepted;

    // Current rows, per table (a missing row means it was deleted).
    const rows = new Map<string, Record<string, unknown>>();
    for (const tbl of new Set(entries.map((e) => e.tbl))) {
      const pk = SYNCED_TABLES[tbl];
      if (!pk) continue;
      const ids = entries.filter((e) => e.tbl === tbl).map((e) => e.row_id);
      const found = await d.select<Record<string, unknown>[]>(
        `SELECT * FROM ${tbl} WHERE ${pk} IN (${ids.map((_, i) => `$${i + 1}`).join(", ")})`,
        ids
      );
      for (const r of found) rows.set(`${tbl}:${r[pk]}`, r);
    }

    // What stays on this device (localOnly.ts: items kept local, notebooks
    // from a shared link), and the version of each row the server last had.
    const scope = await loadLocalScope();
    const syncedAt = new Map<string, string>();
    for (const tbl of new Set(entries.map((e) => e.tbl))) {
      const ids = entries.filter((e) => e.tbl === tbl).map((e) => e.row_id);
      const found = await d.select<{ row_id: string; hlc: string }[]>(
        `SELECT row_id, hlc FROM sync_meta WHERE tbl = $1 AND row_id IN (${ids.map((_, i) => `$${i + 2}`).join(", ")})`,
        [tbl, ...ids]
      );
      for (const r of found) syncedAt.set(`${tbl}:${r.row_id}`, r.hlc);
    }
    /** Local rows whose server copy this push removes. */
    const removing = new Set<string>();
    /** Rows that need no `sync_local_gone` entry any more. */
    const ungone: string[] = [];

    const changes: { key: string; hlc: string; payload: string }[] = [];
    /** Each record's own file (rows too big for the change log), by key. */
    const pointers = new Map<string, string | null>();
    const sent: { tbl: string; row_id: string; changed_at: number; hlc: string | null }[] = [];
    const sentByKey = new Map<string, (typeof sent)[number]>();
    /** Records that may have let go of a file (deleted, or pointing at files): sweep after. */
    const mayFreeFiles = new Set<string>();
    /** Deletions (they only ever free space), and the files each record points at, by key. */
    const deletions = new Set<string>();
    const filesOf = new Map<string, string[]>();
    /** Rows that wait for free space this time. */
    const waiting: { tbl: string; row_id: string }[] = [];
    let batchChars = 0;
    for (const e of entries) {
      // Big rows fill a push sooner; the rest wait for the next one.
      if (changes.length > 0 && batchChars >= PUSH_CHARS) break;
      const label = `${e.tbl}:${e.row_id}`;
      const row = rows.get(label);
      const local = !!row && isLocalRow(scope, e.tbl, e.row_id, row);
      // The server has no live copy: never sent, or already removed. (Settings
      // are keyed by name, so another device may have sent the same one.)
      const notOnServer = e.tbl !== "settings" && (!syncedAt.get(label) || scope.gone.has(label));
      if (
        !SYNCED_TABLES[e.tbl] ||
        (e.tbl === "settings" && !syncsSetting(e.row_id, syncKeys)) ||
        // Kept on this device, or deleted here before the server ever had it.
        ((local || !row) && notOnServer)
      ) {
        sent.push({ ...e, hlc: null }); // never leaves this device: just clear it
        if (!row && scope.gone.has(label)) ungone.push(label);
        continue;
      }
      // Kept local, but the server still has it: send a deletion instead.
      if (local) removing.add(label);
      else if (scope.gone.has(label)) ungone.push(label);
      let json = JSON.stringify({
        v: 1,
        tbl: e.tbl,
        id: e.row_id,
        deleted: !row || local,
        ...(row && !local ? { row } : {}),
      });
      if (json.length > MAX_RECORD) {
        if (!oversized.has(label)) log(`${label} is too large to sync (${json.length} chars)`, true);
        oversized.add(label);
        continue;
      }
      // A notebook whose files stay here: the row goes up without them.
      const refs = row && !local && filesStayHere(scope, row) ? [] : blobRefsIn(json);
      for (const ref of refs) media.toUpload.add(ref.slice(BLOB_PREFIX.length));
      let pointer: string | null = null;
      if (json.length > MAX_INLINE) {
        const bytes = new TextEncoder().encode(json);
        // Characters outside ASCII take up to 3 bytes: the record can still pass the server's file limit.
        if (bytes.length > MAX_SYNC_FILE_BYTES) {
          if (!oversized.has(label)) log(`${label} is too large to sync (${bytes.length} bytes)`, true);
          oversized.add(label);
          continue;
        }
        pointer = await hiddenId(keys, `rec:${await sha256Hex(bytes)}`);
        try {
          await putRemoteBlob(cfg, pointer, await encryptBlob(keys, pointer, bytes));
        } catch (err) {
          if (!isStorageFull(err)) throw err;
          noteFull();
          waiting.push(e);
          continue;
        }
        json = JSON.stringify({ v: 1, blob: pointer });
      }
      const key = await hiddenId(keys, label);
      const hlc = clock.next(e.changed_at);
      const payload = await encryptRecord(keys, key, json);
      changes.push({ key, hlc, payload });
      batchChars += payload.length;
      const s = { ...e, hlc };
      sent.push(s);
      sentByKey.set(key, s);
      pointers.set(key, pointer);
      if (!row || local) deletions.add(key);
      filesOf.set(key, refs.map((r) => r.slice(BLOB_PREFIX.length)));
      // A row in a table that holds files may have dropped one (a cover
      // replaced, say); a big record's earlier copy is left behind.
      if (!row || local || pointer || refs.length > 0 || FILE_TABLES.has(e.tbl)) mayFreeFiles.add(key);
    }

    // Files first, so a device that pulls these rows can fetch what they point at.
    await uploadMedia(cfg, keys);
    /**
     * Take a record out of this push; its row stays in the outbox. `forSpace`:
     * it waits for free space (held); otherwise it's simply tried next cycle.
     */
    const holdBack = (k: string, forSpace: boolean) => {
      const s = sentByKey.get(k)!;
      sentByKey.delete(k);
      sent.splice(sent.indexOf(s), 1);
      if (forSpace) waiting.push(s);
      const at = changes.findIndex((c) => c.key === k);
      if (at >= 0) changes.splice(at, 1);
    };
    // A record whose files haven't gone up yet waits with them: until there's
    // space, or for the next cycle (this one's upload time ran out).
    let deferred = false;
    for (const [k, names] of filesOf)
      if (names.some((n) => media.toUpload.has(n) && !media.tooLarge.has(n) && !media.noRoom.has(n))) {
        holdBack(k, full.at > 0);
        deferred ||= full.at === 0;
      }
    if (changes.length > 0) {
      let res: { accepted: number; stale: string[]; usedBytes?: number };
      try {
        res = await api(cfg, "push", { device, changes });
      } catch (err) {
        if (!isStorageFull(err)) throw err;
        // The server refuses a batch that grows storage past the plan. Deletions
        // only free space, so they go on their own; the rest waits.
        noteFull();
        for (const k of [...sentByKey.keys()]) if (!deletions.has(k)) holdBack(k, true);
        res = changes.length > 0 ? await api(cfg, "push", { device, changes }) : { accepted: 0, stale: [] };
      }
      accepted += res.accepted;
      noteUsage(res.usedBytes);
      // Stale = the server already holds a newer version; drop ours (it lost).
      for (const k of res.stale) {
        const s = sentByKey.get(k);
        if (s) s.hlc = null;
      }
      // Accepted records are now the server's current ones.
      for (const [k, s] of sentByKey) if (s.hlc !== null) await setRecordBlob(s.tbl, s.row_id, pointers.get(k) ?? null);
      // Free the space of files nothing uses now, without waiting for the next periodic sweep.
      if ([...mayFreeFiles].some((k) => sentByKey.get(k)?.hlc)) sweepWanted = true;
    }
    await platform.sync.markPushed(sent);
    if (waiting.length > 0) await hold(waiting);
    // Removed from the server: later edits to them send nothing.
    const removed = sent.filter((s) => s.hlc !== null && removing.has(`${s.tbl}:${s.row_id}`));
    for (const s of removed)
      await d.execute("INSERT OR IGNORE INTO sync_local_gone (tbl, row_id) VALUES ($1, $2)", [s.tbl, s.row_id]);
    if (removed.length > 0)
      log(`removed ${removed.length} record${removed.length === 1 ? "" : "s"} kept on this device from the server`);
    for (const label of ungone) {
      const at = label.indexOf(":");
      await d.execute("DELETE FROM sync_local_gone WHERE tbl = $1 AND row_id = $2", [label.slice(0, at), label.slice(at + 1)]);
    }
    await setState("hlc_last", clock.toString());
    // Rows left for next cycle would come straight back: end this push here.
    if (deferred || pastUploadBudget()) return accepted;
  }
}

/* ---------------------------------- media -------------------------------- */

const media = {
  /** The first cycle compares every file rows point at with this device and the server. */
  scanned: false,
  /** Files the server is known to have. */
  onServer: new Set<string>(),
  /** Local files to make sure the server has. */
  toUpload: new Set<string>(),
  /** Files rows point at; downloaded if this device lacks them. */
  wanted: new Set<string>(),
  /** Files the server didn't have yet → when to ask again. */
  retryAt: new Map<string, number>(),
  /** Times in a row the server didn't have a file (sets the next wait). */
  misses: new Map<string, number>(),
  /**
   * When each file's notebook was last used: uploads go newest first, so a
   * library bigger than the plan fills it with what's in use. Files met in a
   * push (just added or changed) aren't here and go before everything.
   */
  rank: new Map<string, number>(),
  /** Files uploaded this session (for the activity log). */
  uploaded: 0,
  /**
   * Files over the server's per-file limit: kept on this device, never
   * uploaded, listed in Settings → Data & Storage. Skipping them (instead of
   * failing the cycle) keeps everything else syncing.
   */
  tooLarge: new Set<string>(),
  /**
   * Recordings that would fill the plan's storage (fitsInSync): they stay on
   * this device, and the rows pointing at them (a transcript) sync without
   * them. Looked at again each cycle, so they go up once there's room.
   */
  noRoom: new Set<string>(),
};

/** Recordings and videos: big, and the transcript carries what the AI reads. */
const RECORDING_EXT = /\.(m4a|mp3|wav|ogg|opus|weba|webm|aac|flac|mp4|mov)$/i;

/**
 * Space always left free for notes, documents and pictures: a recording goes
 * up only if this much stays free after it (10% of the plan, at most 1 GB).
 */
export function syncReserve(limitBytes: number): number {
  return Math.min(1024 ** 3, Math.floor(limitBytes * 0.1));
}

/**
 * Whether a recording of `bytes` fits in Sync's storage, leaving the reserve
 * free; null when there's no plan to check against (Sync off, dev builds).
 * Too-big recordings stay on this device; the transcript syncs as usual.
 */
export function fitsInSync(bytes: number): boolean | null {
  const a = status.account;
  if (!a || status.state === "off") return null;
  if (bytes > MAX_SYNC_FILE_BYTES) return false;
  return a.usedBytes + bytes <= a.limitBytes - syncReserve(a.limitBytes);
}

/**
 * Files waiting to go up that may go now. A recording waiting for room
 * (`noRoom`) stays queued, so it goes once there's space, but it alone is no
 * reason to sync: counting it made every 3-second tick a full sync cycle, a
 * request flood that tripped the account's daily cap.
 */
function uploadsDue(): boolean {
  for (const n of media.toUpload) if (!media.noRoom.has(n)) return true;
  return false;
}

function markNoRoom(name: string, bytes: number): void {
  if (media.noRoom.has(name)) return;
  media.noRoom.add(name);
  log(`recording ${name} (${Math.round(bytes / 1024 / 1024)} MB) would fill your Sync storage: it stays on this device until there's room; its transcript syncs`, true);
  setStatus({ noRoom: media.noRoom.size });
}

/** Files on this device too large to sync (Settings → Data & Storage marks them). */
export function filesTooLargeToSync(): ReadonlySet<string> {
  return media.tooLarge;
}

function markTooLarge(name: string, bytes: number): void {
  media.toUpload.delete(name);
  if (media.tooLarge.has(name)) return;
  media.tooLarge.add(name);
  log(`file ${name} is ${Math.round(bytes / 1024 / 1024)} MB, over the 100 MB Sync limit: it stays on this device`, true);
  setStatus({ tooLarge: media.tooLarge.size });
}

/** A file's server-side id: hidden, so the server can't recognise it by its hash. */
const fileId = (keys: VaultKeys, name: string) => hiddenId(keys, `file:${name}`);

async function scanMedia(): Promise<void> {
  const names = (await referencedBlobRefs({ synced: true })).map((r) => r.slice(BLOB_PREFIX.length));
  const live = new Set(names);
  // What stopped syncing since the last scan (kept on this device) no longer goes up.
  for (const n of media.toUpload) if (!live.has(n)) media.toUpload.delete(n);
  for (const n of media.wanted) if (!live.has(n)) media.wanted.delete(n);
  const absent = new Set(await platform.blobs.missing(names));
  for (const n of names) (absent.has(n) ? media.wanted : media.toUpload).add(n);
  media.rank = await blobRecency();
  media.scanned = true;
  if (platform.kind === "desktop") {
    let bytes = 0;
    for (const n of names) {
      if (absent.has(n)) continue;
      const size = await mediaFileSize(n);
      if (size > 0 && size <= MAX_SYNC_FILE_BYTES) bytes += size;
    }
    setStatus({ libraryBytes: bytes });
  }
}

/** Upload files the server lacks. */
async function uploadMedia(cfg: SyncConfig, keys: VaultKeys): Promise<void> {
  // Each file leaves the queue only once it's settled, so an error keeps the rest.
  for (const n of media.toUpload) if (media.onServer.has(n) || media.tooLarge.has(n)) media.toUpload.delete(n);
  if (await storageFullNow()) return; // they wait for free space
  if (pastUploadBudget()) return; // the next cycle carries on
  // Newest first (media.rank): what's in use reaches the server before a full plan stops the rest.
  const rankOf = (n: string) => media.rank.get(n) ?? Number.MAX_SAFE_INTEGER;
  const pending = [...media.toUpload].sort((a, b) => rankOf(b) - rankOf(a));
  for (let i = 0; i < pending.length; i += 1000) {
    const names = pending.slice(i, i + 1000);
    const ids = await Promise.all(names.map((n) => fileId(keys, n)));
    const { missing } = await api<{ missing: string[] }>(cfg, "blobs/missing", { ids });
    const need = new Set(missing);
    for (const [j, name] of names.entries()) {
      if (pastUploadBudget()) return;
      if (!need.has(ids[j])) {
        media.onServer.add(name);
        media.toUpload.delete(name);
        continue;
      }
      // Measure before reading: a too-large file is never loaded or sent.
      const size = await mediaFileSize(name);
      if (size > MAX_SYNC_FILE_BYTES) {
        markTooLarge(name, size);
        continue;
      }
      // A recording that would (nearly) fill the plan waits on this device; the space stays for everything else.
      if (RECORDING_EXT.test(name)) {
        if (fitsInSync(size) === false) {
          markNoRoom(name, size);
          continue;
        }
        if (media.noRoom.delete(name)) setStatus({ noRoom: media.noRoom.size });
      }
      let bytes: Uint8Array;
      try {
        bytes = await mediaBytes(`${BLOB_PREFIX}${name}`);
      } catch {
        media.toUpload.delete(name);
        media.wanted.add(name); // not on this device either: maybe another one has it
        continue;
      }
      if (bytes.length > MAX_SYNC_FILE_BYTES) {
        markTooLarge(name, bytes.length);
        continue;
      }
      try {
        await putRemoteBlob(cfg, ids[j], await encryptBlob(keys, ids[j], bytes));
      } catch (e) {
        // The server's own limit (it may be lower than this build knows): skip the file, not the whole cycle.
        if (e instanceof Error && /HTTP 413 blob too large/.test(e.message)) {
          markTooLarge(name, bytes.length);
          continue;
        }
        // No room for a recording: it alone stays here, the rest carries on.
        if (isStorageFull(e) && RECORDING_EXT.test(name)) {
          markNoRoom(name, bytes.length);
          // This device's idea of the free space was out of date: refresh it, or
          // the next cycle would send the whole recording again.
          void refreshAccount().catch(() => {});
          continue;
        }
        // No room: this file and the rest wait (with the records pointing at them).
        if (isStorageFull(e)) {
          noteFull();
          return;
        }
        throw e;
      }
      media.onServer.add(name);
      media.toUpload.delete(name);
      media.uploaded += 1;
    }
  }
}

/**
 * Roughly how much syncing these would add to the server's storage: records
 * (encrypted, in base64) plus the files the server doesn't have yet (files
 * over the size limit never go up, so they don't count). `free` is what the
 * plan has left; null when there's no plan to check against (dev builds).
 */
export async function storageNeeded(
  fileNames: string[],
  recordChars: number
): Promise<{ bytes: number; files: number; free: number | null }> {
  let missing = [...new Set(fileNames)];
  if (cfg && vault) {
    const c = cfg;
    const keys = vault.keys;
    const all = missing;
    missing = [];
    for (let i = 0; i < all.length; i += 1000) {
      const names = all.slice(i, i + 1000);
      const ids = await Promise.all(names.map((n) => fileId(keys, n)));
      const need = new Set((await api<{ missing: string[] }>(c, "blobs/missing", { ids })).missing);
      names.forEach((n, j) => need.has(ids[j]) && missing.push(n));
    }
  }
  // base64 grows records by a third; keys and versions add a little more.
  let bytes = Math.ceil(recordChars * 1.4);
  let files = 0;
  for (const n of missing) {
    const size = await mediaFileSize(n);
    if (size <= 0 || size > MAX_SYNC_FILE_BYTES) continue;
    bytes += size;
    files += 1;
  }
  const a = status.account;
  return { bytes, files, free: a ? Math.max(0, a.limitBytes - a.usedBytes) : null };
}

/** Internals for sync.test.ts only. */
export const syncTesting = {
  media,
  uploadMedia,
  uploadsDue,
  push,
  pull,
  newClock: (device: string) => new Clock(device),
  isStorageFull: () => full.at > 0,
  /** Stand in for a cycle under way, and lift a halt again. */
  setRunning: (p: Promise<void> | null) => (running = p),
  unhalt: () => (halted = false),
  resetFull: async () => {
    full.at = 1;
    await clearFull();
    lastUsedBytes = -1;
  },
};

/**
 * The web app (on a phone) doesn't download every file up front: images come
 * right away (covers, pictures — small, and needed to browse), audio, video
 * and PDFs the first time they're opened (`fetchFileNow`, asked for by the
 * web build's service worker). Either way a file stays on the device after.
 */
const UP_FRONT_EXT = new Set(["jpg", "jpeg", "png", "webp", "gif", "svg", "avif", "heic", "bmp", "tif", "tiff"]);
const downloadsUpFront = (name: string) =>
  platform.kind === "desktop" || UP_FRONT_EXT.has(name.slice(name.lastIndexOf(".") + 1));

/** Fetch, decrypt and store one file; "absent" = the server doesn't have it (yet). */
async function fetchFile(cfg: SyncConfig, keys: VaultKeys, name: string): Promise<"landed" | "absent" | "damaged"> {
  const id = await fileId(keys, name);
  const sealed = await getRemoteBlob(cfg, id);
  if (!sealed) return "absent";
  let ref = "";
  try {
    ref = await putBlob(await decryptBlob(keys, id, sealed), name.slice(name.lastIndexOf(".") + 1));
  } catch {
    /* doesn't decrypt: reported below */
  }
  if (ref !== `${BLOB_PREFIX}${name}`) {
    log(`file ${name} arrived damaged (it doesn't decrypt to what its name says) — skipped`, true);
    return "damaged";
  }
  media.onServer.add(name);
  return "landed";
}

/** Download files rows point at that this device lacks; returns how many landed. */
/** The last download stopped at its time limit: the next cycle shouldn't wait. */
let downloadsLeft = false;

async function downloadMedia(cfg: SyncConfig, keys: VaultKeys): Promise<number> {
  downloadsLeft = false;
  if (media.wanted.size === 0) return 0;
  const now = Date.now();
  const due = [...media.wanted].filter((n) => downloadsUpFront(n) && (media.retryAt.get(n) ?? 0) <= now);
  if (due.length === 0) return 0;
  const absent = new Set(await platform.blobs.missing(due));
  // One question for many files instead of a request each: files the server
  // doesn't have wait longer every time (DOWNLOAD_RETRY_*).
  const notThere = new Set<string>();
  const toFetch = due.filter((n) => absent.has(n));
  for (let i = 0; i < toFetch.length; i += 1000) {
    const names = toFetch.slice(i, i + 1000);
    const ids = await Promise.all(names.map((n) => fileId(keys, n)));
    const missing = new Set((await api<{ missing: string[] }>(cfg, "blobs/missing", { ids })).missing);
    names.forEach((n, j) => missing.has(ids[j]) && notThere.add(n));
  }
  const missed = (name: string) => {
    const n = (media.misses.get(name) ?? 0) + 1;
    media.misses.set(name, n);
    media.retryAt.set(name, now + Math.min(DOWNLOAD_RETRY_MAX_MS, DOWNLOAD_RETRY_MS * 2 ** (n - 1)));
  };
  let landed = 0;
  // Like uploads, a big download is spread over cycles (the rest stays wanted).
  const until = now + CYCLE_UPLOAD_MS;
  for (const name of due) {
    if (Date.now() > until) {
      downloadsLeft = true;
      break;
    }
    if (!absent.has(name)) {
      media.wanted.delete(name); // already here
      continue;
    }
    if (notThere.has(name)) {
      missed(name);
      continue;
    }
    const result = await fetchFile(cfg, keys, name);
    if (result === "absent") {
      missed(name);
      continue;
    }
    media.wanted.delete(name);
    media.retryAt.delete(name);
    media.misses.delete(name);
    if (result !== "landed") continue;
    markArrived(name);
    landed += 1;
  }
  return landed;
}

const fetching = new Map<string, Promise<boolean>>();

/** A file this device lacks, needed now (it's being opened); true once it's stored here. */
function fetchFileNow(name: string): Promise<boolean> {
  if (!cfg || !vault) return Promise.resolve(false);
  const c = cfg;
  const keys = vault.keys;
  let p = fetching.get(name);
  if (!p) {
    p = fetchFile(c, keys, name)
      .then(
        (r) => {
          if (r === "landed") media.wanted.delete(name);
          return r === "landed";
        },
        (e) => {
          log(`couldn't download ${name}: ${e instanceof Error ? e.message : e}`, true);
          return false;
        }
      )
      .finally(() => fetching.delete(name));
    fetching.set(name, p);
  }
  return p;
}

/* --------------------------- unused files (sweep) -------------------------- */

/**
 * The server can't read which files the library uses, so an up-to-date device
 * tells it (sync-server/src/vault.ts, `sweep`): every media file rows point at,
 * plus each big row's own record file. Files left out (deleted media, old
 * copies of edited big rows, failed uploads) are deleted from the server and
 * stop counting against the plan. Runs every few hours, right after a change
 * that may have let go of a file (a delete, a new cover…), and when the
 * storage manager deletes something (`requestStorageSweep`). Files uploaded in
 * the last few minutes are kept a little longer (another device may be about
 * to use them); the server says when, and the sweep runs again then.
 */
const SWEEP_EVERY_MS = 6 * 60 * 60 * 1000;
/** Edits can come in bursts: at most one sweep they prompt this often. */
const SWEEP_GAP_MS = 15_000;
let sweepWanted = false;
/** When files the last sweep had to keep (too new) can go; 0 = none waiting. */
let sweepAgainAt = 0;
let lastSweepAt = 0;

/** Which file a row's current server record uses (null: the record holds the row itself). */
async function setRecordBlob(tbl: string, rowId: string, blob: string | null): Promise<void> {
  const d = await getDb();
  if (blob)
    await d.execute(
      "INSERT INTO sync_record_blobs (tbl, row_id, blob) VALUES ($1, $2, $3) ON CONFLICT (tbl, row_id) DO UPDATE SET blob = $3",
      [tbl, rowId, blob]
    );
  else await d.execute("DELETE FROM sync_record_blobs WHERE tbl = $1 AND row_id = $2", [tbl, rowId]);
}

/**
 * Devices from before record files were tracked don't know them yet: pull the
 * whole vault once (nothing is re-sent, so nothing can be overwritten) and
 * note each one. Until then this device doesn't sweep.
 */
async function startRecordBlobFill(c: SyncConfig): Promise<void> {
  const state = await getState("record_blobs");
  if (state === c.vault || state === `filling:${c.vault}`) return;
  await (await getDb()).execute("DELETE FROM sync_record_blobs");
  await setState("cursor", "0");
  await setState("record_blobs", `filling:${c.vault}`);
}

async function finishRecordBlobFill(c: SyncConfig): Promise<void> {
  if ((await getState("record_blobs")) === `filling:${c.vault}`) await setState("record_blobs", c.vault);
}

/**
 * The server deleted this vault's files and records (an account kept too long
 * without a plan; the server's retention.ts) and counts it as a new
 * generation: offer the whole local library again. True when that happened.
 */
async function noteGeneration(generation: number | undefined): Promise<boolean> {
  if (generation === undefined) return false;
  const seen = await getState("vault_generation");
  if (seen === String(generation)) return false;
  await setState("vault_generation", String(generation));
  // First time this device hears of generations: only a vault wiped before counts.
  if (seen === "" && generation === 0) return false;
  log("the sync server's copy of this library was deleted; uploading it again");
  await resendEverything();
  return true;
}

/** A sweep elsewhere deleted files: check again that the server has every file this device uses. */
async function noteSweeps(epoch: number | undefined): Promise<void> {
  if (epoch === undefined || String(epoch) === (await getState("sweep_epoch"))) return;
  media.onServer.clear();
  media.scanned = false;
  await setState("sweep_epoch", String(epoch));
}

/** Free synced storage soon: the storage manager just deleted something. */
export function requestStorageSweep(): void {
  sweepWanted = true;
  wakeSoon = true;
}

async function maybeSweep(cfg: SyncConfig, keys: VaultKeys): Promise<void> {
  const now = Date.now();
  const prompted = (sweepWanted && now - lastSweepAt >= SWEEP_GAP_MS) || (sweepAgainAt > 0 && now >= sweepAgainAt);
  if (!prompted && now - Number((await getState("swept_at")) || 0) < SWEEP_EVERY_MS) return;
  // Only from a complete, current view: every record read, nothing waiting to
  // go up — except what waits for free space, or a full vault could never
  // free any (their files are on this device, so they're counted live anyway).
  const waitingForSpace = full.at > 0;
  if ((await getState("record_blobs")) !== cfg.vault || unreadable.size > 0 || (uploadsDue() && !waitingForSpace))
    return;
  const pending = await (await getDb()).select<{ k: string }[]>(
    `SELECT tbl || ':' || row_id AS k FROM sync_outbox o WHERE ${NOT_HELD}`
  );
  if (pending.some((r) => !oversized.has(r.k))) return;

  const d = await getDb();
  const names = (await referencedBlobRefs({ synced: true })).map((r) => r.slice(BLOB_PREFIX.length));
  const recordFiles = (await d.select<{ blob: string }[]>("SELECT blob FROM sync_record_blobs")).map((r) => r.blob);
  const live = [...(await Promise.all(names.map((n) => fileId(keys, n)))), ...recordFiles];
  let res: { removed: number; freed: number; waiting?: number; retryInMs?: number; usedBytes?: number; more?: boolean };
  try {
    res = await api(cfg, "blobs/sweep", { cursor: Number((await getState("cursor")) || "0"), live });
  } catch (e) {
    // Something changed since this device last pulled (often its own push): next cycle.
    if (e instanceof Error && e.message.includes("HTTP 409")) {
      if (sweepWanted) wakeSoon = true;
      return;
    }
    // The day's clean-ups are used up: unused files go tomorrow, syncing carries on.
    if (e instanceof Error && e.message.includes("HTTP 429")) {
      sweepWanted = false;
      lastSweepAt = Date.now();
      sweepAgainAt = 0;
      await setState("swept_at", String(lastSweepAt));
      return;
    }
    throw e;
  }
  sweepWanted = false;
  lastSweepAt = Date.now();
  // `more`: the server deletes a batch at a time; the rest go in the next sweep shortly.
  sweepAgainAt = res.more ? lastSweepAt + 5000 : res.waiting ? lastSweepAt + (res.retryInMs ?? 0) + 5000 : 0;
  await setState("swept_at", String(lastSweepAt));
  if (res.removed > 0) {
    const freed = res.freed >= 1e6 ? `${(res.freed / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(res.freed / 1e3))} KB`;
    log(`freed ${freed} on the server (${res.removed} unused file${res.removed === 1 ? "" : "s"})`);
  }
  if (res.usedBytes !== undefined) noteUsage(res.usedBytes);
  else if (res.removed > 0 && account) await refreshAccount().catch(() => {});
}

/**
 * What the server counts for these media files and rows (storage manager):
 * file sizes by name, and each row's record (plus its own file, for big
 * rows) by `tbl:id`. Null when this device isn't syncing.
 */
export async function syncedSizes(
  names: string[],
  labels: string[]
): Promise<{ files: Map<string, number>; rows: Map<string, number> } | null> {
  if (!cfg || !vault) return null;
  const c = cfg;
  const keys = vault.keys;
  const files = new Map<string, number>();
  const rows = new Map<string, number>();
  const recordFiles = new Map(
    (await (await getDb()).select<{ k: string; blob: string }[]>("SELECT tbl || ':' || row_id AS k, blob FROM sync_record_blobs")).map(
      (r) => [r.k, r.blob]
    )
  );
  const fileIds = await Promise.all(names.map((n) => fileId(keys, n)));
  const rowKeys = await Promise.all(labels.map((l) => hiddenId(keys, l)));
  const extra = labels.map((l) => recordFiles.get(l)).filter((b): b is string => !!b);
  const blobIds = [...fileIds, ...extra];
  const blobSizes: Record<string, number> = {};
  const keySizes: Record<string, number> = {};
  for (let i = 0; i < Math.max(blobIds.length, rowKeys.length); i += 5000) {
    const res = await api<{ blobs: Record<string, number>; keys: Record<string, number> }>(c, "sizes", {
      blobs: blobIds.slice(i, i + 5000),
      keys: rowKeys.slice(i, i + 5000),
    });
    Object.assign(blobSizes, res.blobs);
    Object.assign(keySizes, res.keys);
  }
  names.forEach((n, i) => {
    if (blobSizes[fileIds[i]] !== undefined) files.set(n, blobSizes[fileIds[i]]);
  });
  labels.forEach((l, i) => {
    const own = recordFiles.get(l);
    const size = (keySizes[rowKeys[i]] ?? 0) + (own ? (blobSizes[own] ?? 0) : 0);
    if (size > 0) rows.set(l, size);
  });
  return { files, rows };
}

/* ------------------------------ status & loop ----------------------------- */

const changeListeners = new Set<(c: RemoteChanges) => void>();
const statusListeners = new Set<(s: SyncStatus) => void>();
let status: SyncStatus = { state: "off", syncApiKeys: true };

/** Subscribe to changes pulled from other devices; returns an unsubscribe. */
export function onRemoteChanges(fn: (c: RemoteChanges) => void): () => void {
  changeListeners.add(fn);
  return () => {
    changeListeners.delete(fn);
  };
}

/**
 * Tell open screens that rows changed outside them, as a pull from another
 * device does.
 */
export function announceChanges(c: RemoteChanges): void {
  if (c.tables.size > 0) for (const fn of changeListeners) fn(c);
}

export function getSyncStatus(): SyncStatus {
  return status;
}

/** Subscribe to sync status (Settings → Sync); returns an unsubscribe. */
export function onSyncStatus(fn: (s: SyncStatus) => void): () => void {
  statusListeners.add(fn);
  return () => {
    statusListeners.delete(fn);
  };
}

function setStatus(next: Partial<SyncStatus>): void {
  status = { ...status, ...next };
  for (const fn of statusListeners) fn(status);
}

/** The build's server settings. */
let server: ServerConfig | null = null;
/** Ready to talk to a vault: after sign-in (or with the dev token). */
let cfg: SyncConfig | null = null;
let device = "";
let clock: Clock | null = null;
/** The unlocked vault: raw key (for re-wrapping) and derived keys. */
let vault: { raw: Uint8Array; keys: VaultKeys } | null = null;
/** Each start of the loop gets a number; an older loop stops when it sees a newer one. */
let generation = 0;
let stopped = false;
/** The sync cycle under way, if any (haltSync waits for it). */
let running: Promise<void> | null = null;
/** This device is being erased: nothing more is sent to the vault or fetched from it. */
let halted = false;

// Dev: hot-swapping this module would leave views subscribed to the old copy
// while a new loop starts, so stop the old loop and reload the whole page.
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    stopped = true;
  });
  import.meta.hot.accept(() => window.location.reload());
}

/** Set when the window regains focus: fetch other devices' changes on the next tick. */
let wakeSoon = false;
if (typeof window !== "undefined") window.addEventListener("focus", () => (wakeSoon = true));
// Kept local or synced again: act on it now. A row skipped as too large may
// now only need removing from the server (a small deletion), so look again.
onLocalOnlyChange(() => {
  oversized.clear();
  // Which files sync may have changed: look again, and let the server free what stopped syncing.
  media.scanned = false;
  requestStorageSweep();
});

/** Is there anything this device should send now? (local checks only) */
async function somethingToSend(): Promise<boolean> {
  if (downloadsLeft) return true;
  if (status.account?.canSync === false) return false;
  const fullNow = await storageFullNow();
  if (uploadsDue() && !fullNow) return true;
  // Newest first: rows that can't go (too large, waiting for space) pile up at the old end.
  const rows = await (await getDb()).select<{ k: string }[]>(
    `SELECT tbl || ':' || row_id AS k FROM sync_outbox o WHERE ${NOT_HELD} ORDER BY changed_at DESC LIMIT 100`
  );
  return rows.some((r) => !oversized.has(r.k));
}

function loop(): void {
  if (!cfg || !vault || !clock) return;
  const gen = ++generation;
  const c = cfg;
  const keys = vault.keys;
  const clk = clock;
  let delay = TICK_MS;
  let accountCheckedAt = 0;
  let pulledAt = 0;
  const cycle = async () => {
    if (stopped || gen !== generation) return; // signed out, or restarted with another vault
    const due = wakeSoon || Date.now() - pulledAt >= PULL_MS || (await somethingToSend().catch(() => false));
    if (!due) {
      setTimeout(tick, TICK_MS);
      return;
    }
    wakeSoon = false;
    pulledAt = Date.now();
    const changed: RemoteChanges = { tables: new Set(), notebookIds: new Set(), chatIds: new Set() };
    try {
      if (account && Date.now() - accountCheckedAt > ACCOUNT_REFRESH_MS) {
        accountCheckedAt = Date.now();
        await refreshAccount();
      }
      await startRecordBlobFill(c);
      await pull(c, keys, device, clk, changed);
      await finishRecordBlobFill(c);
      if (!media.scanned) await scanMedia();
      const landed = await downloadMedia(c, keys);
      if (landed > 0) for (const t of MEDIA_TABLES) changed.tables.add(t);
      const before = media.uploaded;
      uploadDeadline = Date.now() + CYCLE_UPLOAD_MS;
      // Without a plan the account is read-only: keep pulling, hold uploads.
      const canUpload = status.account?.canSync !== false;
      const sent = canUpload ? await push(c, keys, device, clk) : 0;
      if (canUpload) await uploadMedia(c, keys); // files from the first scan, or left over from a failed cycle
      await maybeSweep(c, keys); // works without a plan too: it only frees space
      const uploaded = media.uploaded - before;
      if (changed.tables.size > 0 || sent > 0 || uploaded > 0)
        log(
          `pulled changes to ${[...changed.tables].join(", ") || "nothing"}; pushed ${sent}` +
            (landed || uploaded ? `; files: ${landed} down, ${uploaded} up` : "")
        );
      delay = TICK_MS;
      setStatus({ error: undefined, lastSyncAt: Date.now() });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      delay = /HTTP (429|503)/.test(msg) ? Math.max(delay, BUSY_BACKOFF_MS) : Math.min(Math.max(delay, PULL_MS) * 2, MAX_BACKOFF_MS);
      log(`${msg} — retrying in ${delay / 1000}s`, true);
      setStatus({ error: msg.replace(/^sync server: HTTP \d+ /, "") });
      if (account && /HTTP (402|413)/.test(msg)) accountCheckedAt = 0; // plan or storage changed: re-check
      if (account && msg.includes("HTTP 401")) await forgetAccount("signed-out");
    }
    announceChanges(changed);
    setTimeout(tick, delay);
  };
  const tick = () => {
    const p: Promise<void> = cycle().finally(() => {
      if (running === p) running = null;
    });
    running = p;
  };
  tick();
}

/** How long erasing waits for a sync cycle to finish before giving up. */
const HALT_WAIT_MS = 30_000;

/**
 * Stop syncing before this device is erased, and wait until the cycle under
 * way has ended. Without this, a cycle could take the erased rows for
 * deletions and send those to the account, or tell the server that none of
 * its files are used any more. Throws, with sync going again, when the cycle
 * doesn't end in time: then nothing may be erased.
 */
export async function haltSync(waitMs = HALT_WAIT_MS): Promise<void> {
  halted = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ended = await Promise.race([
    Promise.allSettled([running, ...fetching.values()]).then(() => true),
    new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), waitMs))),
  ]);
  clearTimeout(timer);
  if (!ended) {
    halted = false; // the loop carries on
    throw new Error("Sync is still finishing something, so nothing was removed. Try again in a moment.");
  }
  generation += 1; // no further cycles
}

/**
 * Whether this device has changes or files the account may not have yet.
 * Errs on the side of yes: before the first full look at the files, or when
 * something is too large or waiting for space.
 */
export async function hasUnsynced(): Promise<boolean> {
  if (!media.scanned || media.tooLarge.size > 0 || oversized.size > 0) return true;
  for (const n of media.toUpload) if (!media.onServer.has(n)) return true;
  const syncKeys = (await getState("sync_api_keys")) !== "0";
  const rows = await (await getDb()).select<{ tbl: string; row_id: string }[]>("SELECT tbl, row_id FROM sync_outbox");
  return rows.some((r) => r.tbl !== "settings" || syncsSetting(r.row_id, syncKeys));
}

/** Keep the unlocked vault key on this install and start syncing. */
async function useVault(raw: Uint8Array, fresh: boolean): Promise<void> {
  await deviceStore.set("vault", { name: requireCfg().vault, key: toBase64(raw) });
  if (fresh) await resendEverything();
  vault = { raw, keys: await deriveKeys(raw) };
  setStatus({ state: "on", error: undefined });
  loop();
}

/**
 * Joining (or creating) a vault: pull its whole history and offer every local
 * row again. Last-writer-wins keeps whichever version of each row is newer, so
 * nothing newer on either side is lost. Rows recorded before tracking began
 * have time 0, so on a device joining an existing vault the vault's copy wins.
 */
async function resendEverything(): Promise<void> {
  const d = await getDb();
  await setState("cursor", "0");
  await d.execute("UPDATE sync_meta SET hlc = ''");
  await d.execute(
    "INSERT OR IGNORE INTO sync_outbox (tbl, row_id, changed_at) SELECT tbl, row_id, changed_at FROM sync_meta WHERE deleted = 0"
  );
  media.scanned = false;
  media.onServer.clear();
  media.tooLarge.clear();
  setStatus({ tooLarge: 0 });
  oversized.clear();
  // Another vault, or a fresh copy of this one: its storage starts over.
  full.at = 1; // makes clearFull run
  await clearFull();
  lastUsedBytes = -1;
  unreadable.clear();
}

function requireCfg(): SyncConfig {
  if (!cfg) throw new Error(server ? "Sign in first." : "Sync isn't available in this build.");
  return cfg;
}

/* -------------------------------- accounts -------------------------------- */

let account: Account | null = null;
/** Bumped to abandon a sign-in that's waiting for its email link. */
let signInGeneration = 0;

async function accountApi<T>(path: string, method: string, body?: unknown, session?: string): Promise<T> {
  if (!server) throw new Error("Sync isn't available in this build.");
  const res = await platform.fetch(`${server.url.replace(/\/$/, "")}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(session ? { authorization: `Bearer ${session}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    connectTimeout: 15000,
  });
  if (!res.ok) {
    let detail = "";
    try {
      detail = ((await res.json()) as { error?: string }).error ?? "";
    } catch {
      /* not JSON */
    }
    throw new Error(detail || `The sync server said HTTP ${res.status}.`);
  }
  return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
}

/**
 * Web app: fetch a page on the open web through the sync server, which reads
 * it on the phone's behalf (browsers can't read most sites from another
 * site's page). Needs a signed-in account (or the dev token); see webFetch.ts.
 */
export async function fetchThroughServer(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string }
): Promise<Response> {
  const s = server ?? (await platform.sync.config());
  if (!s || !cfg?.token)
    throw new Error("Adding web pages and videos on this device needs BrewLM Sync: sign in under Settings → Sync.");
  const res = await platform.fetch(`${s.url.replace(/\/$/, "")}/v1/fetch`, {
    method: "POST",
    headers: { authorization: `Bearer ${cfg.token}`, "content-type": "application/json" },
    body: JSON.stringify({ url, method: init.method ?? "GET", headers: init.headers, body: init.body }),
  });
  if (res.headers.get("x-brewlm-fetch") === "error") {
    const detail = await res.json().then((j: { error?: string }) => j.error, () => undefined);
    throw new Error(detail || `The sync server couldn't fetch that page (HTTP ${res.status}).`);
  }
  return res;
}

/** The sync server's address, signed in or not (shared links are public); null when this build has none. */
export async function syncServerUrl(): Promise<string | null> {
  const s = server ?? (await platform.sync.config());
  return s ? s.url.replace(/\/$/, "") : null;
}

/** The sync server and this account's session, for shared links (shareLinks.ts); null when signed out. */
export function shareServer(): { url: string; session: string } | null {
  return server && account ? { url: server.url.replace(/\/$/, ""), session: account.session } : null;
}

/** Plan, trial and storage use for Settings; also decides whether this device uploads. */
export async function refreshAccount(): Promise<void> {
  if (!account) return;
  const me = await accountApi<AccountInfo>("/v1/me", "GET", undefined, account.session);
  // A bigger plan (or more room): what waited for space tries again now.
  const before = status.account;
  if (full.at && before && me.limitBytes - me.usedBytes > before.limitBytes - before.usedBytes) await clearFull();
  setStatus({ account: me });
}

export interface SignIn {
  pendingId: string;
  /** Shown in the app; the confirm page shows the same code. */
  code: string;
  expiresAt: number;
}

/** Email a sign-in link. Then call `waitForSignIn`. */
export async function startSignIn(email: string): Promise<SignIn> {
  signInGeneration += 1;
  return accountApi<SignIn>("/v1/auth/start", "POST", { email });
}

/** Wait until the emailed link was confirmed (true) or the attempt expired / was abandoned (false). */
export async function waitForSignIn(attempt: SignIn): Promise<boolean> {
  const mine = signInGeneration;
  while (mine === signInGeneration && Date.now() < attempt.expiresAt) {
    type Poll = { status: string; session?: string; email?: string; vault?: string };
    const res = await accountApi<Poll>("/v1/auth/poll", "POST", { pendingId: attempt.pendingId }).catch(
      (): Poll => ({ status: "pending" }) // a network blip: keep waiting
    );
    if (res.status === "ok" && res.session && res.email && res.vault) {
      await useAccount({ session: res.session, email: res.email, vault: res.vault });
      log(`signed in as ${res.email}`);
      return true;
    }
    if (res.status === "expired") return false;
    await new Promise((r) => setTimeout(r, 2000));
  }
  return false;
}

export function cancelSignIn(): void {
  signInGeneration += 1;
}

async function useAccount(a: Account): Promise<void> {
  await deviceStore.set("account", a);
  account = a;
  cfg = { url: server!.url, token: a.session, vault: a.vault };
  await refreshAccount().catch(() => {});
  await resumeVault(cfg);
}

/** Back to signed out: forget the session (and, with it, this device's vault key). */
async function forgetAccount(state: SyncState): Promise<void> {
  generation += 1;
  vault = null;
  account = null;
  cfg = null;
  await deviceStore.delete("account");
  await deviceStore.delete("vault");
  setStatus({ state, account: undefined, error: undefined });
}

/** Whether a plan includes BrewLM AI (AI Tall, AI Latte). */
export const isAiPlan = (plan: string | undefined): boolean => plan === "pro" || plan === "max";

/** How long a checkout opened here still counts as "they're buying an AI plan". */
const AI_CHECKOUT_MS = 24 * 60 * 60_000;

/**
 * Remember, on this device only, that its account is moving to an AI plan, so
 * BrewLM AI turns on when the plan arrives (aiPlan.ts), even if the app was
 * closed meanwhile. Someone already on an AI plan has made their choice of AI.
 */
async function noteAiCheckout(plan: PaidPlan): Promise<void> {
  if (!account || !isAiPlan(plan) || isAiPlan(status.account?.plan)) return;
  await deviceStore.set("aiCheckout", { vault: account.vault, at: Date.now() }).catch(() => {});
}

/** Whether this device just bought the AI plan its account is now on. True once per purchase. */
export async function takeAiCheckout(): Promise<boolean> {
  const note = await deviceStore.get<{ vault: string; at: number }>("aiCheckout");
  if (!note) return false;
  await deviceStore.delete("aiCheckout");
  return note.vault === account?.vault && Date.now() - note.at < AI_CHECKOUT_MS;
}

/** Choose a plan: opens Polar's checkout in the browser. */
export async function openCheckout(plan: PaidPlan, interval: "month" | "year"): Promise<void> {
  if (!account) throw new Error("Sign in first.");
  const { url } = await accountApi<{ url: string }>("/v1/billing/checkout", "POST", { plan, interval }, account.session);
  const noted = noteAiCheckout(plan);
  await platform.openUrl(url);
  await noted;
  watchForNewPlan();
}

/** How long, and how often, to look for the plan a checkout bought. */
const PLAN_WATCH_MS = 15 * 60_000;
const PLAN_WATCH_EVERY_MS = 10_000;
let stopPlanWatch: (() => void) | null = null;

/**
 * After a checkout opens in the browser: refresh the account every few seconds,
 * and as soon as the app is back in front, until the plan changes (Polar's
 * webhook lands within seconds of paying) or 15 minutes pass. Without this the
 * new plan, and BrewLM AI with it, only showed up at the next 10-minute
 * refresh, or never on a device that hadn't turned on sync yet.
 */
function watchForNewPlan(): void {
  stopPlanWatch?.();
  const planNow = () => `${status.account?.plan}:${status.account?.interval ?? ""}`;
  const before = planNow();
  const until = Date.now() + PLAN_WATCH_MS;
  const check = () => {
    if (!account || Date.now() > until) return stop();
    void refreshAccount()
      .then(() => planNow() !== before && stop())
      .catch(() => {});
  };
  const timer = setInterval(check, PLAN_WATCH_EVERY_MS);
  const onFocus = () => check();
  window.addEventListener("focus", onFocus);
  const stop = () => {
    clearInterval(timer);
    window.removeEventListener("focus", onFocus);
    if (stopPlanWatch === stop) stopPlanWatch = null;
  };
  stopPlanWatch = stop;
}

/**
 * Switch a paid plan to another: upgrades start now (the card is charged the
 * prorated difference), downgrades at renewal. Returns which.
 */
export async function changePlan(plan: PaidPlan, interval: "month" | "year"): Promise<"now" | "renewal"> {
  if (!account) throw new Error("Sign in first.");
  const { when } = await accountApi<{ when: "now" | "renewal" }>("/v1/billing/change", "POST", { plan, interval }, account.session);
  await noteAiCheckout(plan);
  // The webhook updates the plan within a few seconds; check twice.
  setTimeout(() => void refreshAccount().catch(() => {}), 3000);
  setTimeout(() => void refreshAccount().catch(() => {}), 12000);
  return when;
}

/** Buy a BrewLM AI top-up (AI Tall and AI Latte): opens Polar's checkout in the browser. */
export async function buyAiTopup(): Promise<void> {
  if (!account) throw new Error("Sign in first.");
  const { url } = await accountApi<{ url: string }>("/v1/billing/checkout", "POST", { plan: "topup" }, account.session);
  await platform.openUrl(url);
}

/** Stop the plan renewing (it stays until the period ends), or undo that. */
export async function cancelPlan(resume = false): Promise<void> {
  if (!account) throw new Error("Sign in first.");
  await accountApi("/v1/billing/cancel", "POST", { resume }, account.session);
  await refreshAccount().catch(() => {});
}

/**
 * Ask for a refund. "refunded": all of it is on its way back and the plan has
 * ended; "asked": BrewLM will answer by email. `why` is what they say went wrong, if anything.
 */
export async function requestRefund(why = ""): Promise<"refunded" | "asked"> {
  if (!account) throw new Error("Sign in first.");
  const { result } = await accountApi<{ result: "refunded" | "asked" }>("/v1/billing/refund", "POST", { why: why.trim() }, account.session);
  await refreshAccount().catch(() => {});
  return result;
}

/** Change plan, card or cancel: opens Polar's billing page in the browser. */
export async function openBillingPortal(): Promise<void> {
  if (!account) throw new Error("Sign in first.");
  const { url } = await accountApi<{ url: string }>("/v1/billing/portal", "POST", undefined, account.session);
  await platform.openUrl(url);
}

/** First device: create the vault. Returns the recovery key to show (once). */
export async function setUpSync(password: string): Promise<string> {
  const c = requireCfg();
  if (password.length < MIN_PASSWORD) throw new Error(`Use at least ${MIN_PASSWORD} characters.`);
  const { envelope, version } = await getEnvelope(c);
  if (envelope || version > 0) throw new Error("This sync account already has a password — unlock it instead.");
  const raw = newVaultKey();
  const recovery = newRecoveryKey();
  await putEnvelope(c, await createEnvelope(raw, password, recovery), 0);
  await useVault(raw, true);
  log("vault created");
  return formatRecoveryKey(recovery);
}

/** Another device: unlock the existing vault with the sync password. */
export async function unlockSync(password: string): Promise<void> {
  const { envelope } = await getEnvelope(requireCfg());
  if (!envelope) throw new Error("Sync hasn't been set up yet.");
  await useVault(await unlockWithPassword(envelope, password), true);
  log("vault unlocked");
}

/** Forgot the password: unlock with the recovery key and choose a new password. */
export async function recoverSync(recoveryKey: string, newPassword: string): Promise<void> {
  const c = requireCfg();
  if (newPassword.length < MIN_PASSWORD) throw new Error(`Use at least ${MIN_PASSWORD} characters.`);
  const { envelope, version } = await getEnvelope(c);
  if (!envelope) throw new Error("Sync hasn't been set up yet.");
  const raw = await unlockWithRecovery(envelope, recoveryKey);
  await putEnvelope(c, await rewrapPassword(envelope, raw, newPassword), version);
  await useVault(raw, true);
  log("vault recovered with the recovery key; password changed");
}

export async function changeSyncPassword(newPassword: string): Promise<void> {
  const c = requireCfg();
  if (!vault) throw new Error("Unlock sync first.");
  if (newPassword.length < MIN_PASSWORD) throw new Error(`Use at least ${MIN_PASSWORD} characters.`);
  const { envelope, version } = await getEnvelope(c);
  if (!envelope) throw new Error("Sync hasn't been set up yet.");
  await putEnvelope(c, await rewrapPassword(envelope, vault.raw, newPassword), version);
}

/** Replace the recovery key (the old one stops working). Returns the new one to show. */
export async function newSyncRecoveryKey(): Promise<string> {
  const c = requireCfg();
  if (!vault) throw new Error("Unlock sync first.");
  const { envelope, version } = await getEnvelope(c);
  if (!envelope) throw new Error("Sync hasn't been set up yet.");
  const recovery = newRecoveryKey();
  await putEnvelope(c, await rewrapRecovery(envelope, vault.raw, recovery), version);
  return formatRecoveryKey(recovery);
}

export interface DeviceLink {
  /** What the QR code holds. */
  uri: string;
  /** The same secret, to type. */
  code: string;
  expiresAt: number;
  id: string;
}

/** Signed-in device: make a one-time link a new device can use instead of the password. */
export async function startDeviceLink(): Promise<DeviceLink> {
  const c = requireCfg();
  if (!vault) throw new Error("Unlock sync first.");
  const secret = newLinkSecret();
  const id = await linkId(secret);
  const { expires } = await api<{ expires: number }>(c, `links/${id}`, { sealed: await sealForLink(secret, vault.raw) }, "PUT");
  return { uri: linkUri(shareAppUrl(c.url), c.vault, secret), code: formatLinkCode(secret), expiresAt: expires, id };
}

/** Is the link still waiting for its device? (false once used, cancelled or expired) */
export async function deviceLinkPending(id: string): Promise<boolean> {
  return (await api<{ pending: boolean }>(requireCfg(), `links/${id}/status`)).pending;
}

export async function cancelDeviceLink(id: string): Promise<void> {
  const c = requireCfg();
  await platform.fetch(`${c.url.replace(/\/$/, "")}/v1/vaults/${c.vault}/links/${id}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${c.token}` },
    connectTimeout: 15000,
  }).catch(() => {});
}

/** New device: join the vault with a link scanned or typed from a signed-in device. */
export async function linkThisDevice(text: string): Promise<void> {
  const c = requireCfg();
  const parsed = parseLink(text);
  if (!parsed) throw new Error("That isn't a link code — it's 52 letters and numbers.");
  if (parsed.vault && parsed.vault !== c.vault) throw new Error("That code is for a different sync account.");
  let sealed: string;
  try {
    ({ sealed } = await api<{ sealed: string }>(c, `links/${await linkId(parsed.secret)}`));
  } catch (e) {
    if (e instanceof Error && e.message.includes("HTTP 404"))
      throw new Error("That code has expired or was already used. Make a new one on your other device.");
    throw e;
  }
  await useVault(await openLink(parsed.secret, sealed), true);
  log("device linked");
}

/**
 * Stop syncing on this device and forget its copy of the vault key (and, with
 * an account, sign out of it). Local data stays.
 */
export async function signOutOfSync(): Promise<void> {
  if (account) {
    const session = account.session;
    await forgetAccount("signed-out");
    await accountApi("/v1/auth/session", "DELETE", undefined, session).catch(() => {});
    return;
  }
  generation += 1;
  vault = null;
  await deviceStore.delete("vault");
  setStatus({ state: "locked", error: undefined });
}

export async function setSyncApiKeys(on: boolean): Promise<void> {
  await setState("sync_api_keys", on ? "1" : "0");
  // Turned back on: offer the keys again (they were cleared from the outbox).
  if (on)
    await (await getDb()).execute(
      `INSERT OR IGNORE INTO sync_outbox (tbl, row_id, changed_at)
       SELECT 'settings', key, 0 FROM settings WHERE key IN (${[...API_KEY_SETTINGS].map((k) => `'${k}'`).join(", ")})`
    );
  setStatus({ syncApiKeys: on });
}

/** Start syncing if this build has a sync server configured (dev builds, for now). */
export async function startSync(): Promise<void> {
  if (server) return;
  const s = await platform.sync.config();
  if (!s) return;
  server = s;
  platform.blobs.onMissing?.(fetchFileNow);
  device = await deviceId();
  clock = Clock.parse(device, await getState("hlc_last"));
  setStatus({ syncApiKeys: (await getState("sync_api_keys")) !== "0" });

  if (s.token) {
    // Dev: shared token, fixed vault, no account.
    cfg = { url: s.url, token: s.token, vault: s.vault ?? "dev", password: s.password };
    log(`server ${s.url}, vault "${cfg.vault}" (dev token), device ${device.slice(0, 8)}`);
    await resumeVault(cfg);
    return;
  }
  log(`server ${s.url}, device ${device.slice(0, 8)}`);
  const saved = await deviceStore.get<Account>("account");
  if (!saved) return setStatus({ state: "signed-out" });
  account = saved;
  cfg = { url: s.url, token: saved.session, vault: saved.vault };
  await refreshAccount().catch((e) => {
    if (e instanceof Error && /HTTP 401|unauthorized/i.test(e.message)) void forgetAccount("signed-out");
  });
  if (cfg) await resumeVault(cfg);
}

/** Use this device's saved vault key, or find out whether the vault needs setting up or unlocking. */
async function resumeVault(c: SyncConfig): Promise<void> {
  const saved = await deviceStore.get<{ name: string; key: string }>("vault");
  if (saved?.name === c.vault) {
    vault = { raw: fromBase64(saved.key), keys: await deriveKeys(fromBase64(saved.key)) };
    setStatus({ state: "on" });
    loop();
    return;
  }
  await checkVault(c, TICK_MS);
}

/** Does the vault exist yet? Retried with backoff while the server is unreachable (offline at launch). */
async function checkVault(c: SyncConfig, delay: number): Promise<void> {
  let envelope: Envelope | null;
  try {
    ({ envelope } = await getEnvelope(c));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    setStatus({ state: status.state === "off" ? "locked" : status.state, error: `Can't reach the sync server (${msg})` });
    log(`can't reach the sync server — retrying in ${delay / 1000}s`, true);
    setTimeout(() => {
      if (cfg === c) void checkVault(c, Math.min(delay * 2, MAX_BACKOFF_MS));
    }, delay);
    return;
  }
  if (vault || cfg !== c) return; // unlocked from Settings meanwhile, or signed out
  setStatus({ state: envelope ? "locked" : "setup", error: undefined });
  if (!c.password) return;
  try {
    if (envelope) await unlockSync(c.password);
    else log(`dev: vault created; recovery key ${await setUpSync(c.password)}`);
  } catch (e) {
    setStatus({ error: e instanceof Error ? e.message : String(e) });
    log(`dev password didn't work: ${e instanceof Error ? e.message : e}`, true);
  }
}
