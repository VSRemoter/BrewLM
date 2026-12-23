/**
 * Shared notebook links: a read-only snapshot anyone with the link can open.
 *
 * The app encrypts the snapshot (the "manifest") and each media file with a
 * random key that only the link carries, after the `#`, which browsers never
 * send. So, as with vaults, the server stores bytes it can't read, under
 * names it can't connect to files (the app derives blob ids from the key).
 *
 * Owner routes (signed in, paid plan — not the trial, so a throwaway account
 * can't host files):
 *   POST   /v1/shares                     → { id }
 *   GET    /v1/shares                     → { shares: [...] }
 *   PATCH  /v1/shares/:id                 { expiresAt: ms | null }
 *   DELETE /v1/shares/:id                 the link stops working at once (its files go; a
 *                                         record stays, so it answers 410 rather than 404)
 *   POST   /v1/shares/:id/blobs/missing   { ids } → { missing }
 *   PUT    /v1/shares/:id/blobs/:blob     (raw bytes)
 *   PUT    /v1/shares/:id/manifest?expect=<version>  (raw bytes) → { version }  (409 if stale)
 *   POST   /v1/shares/:id/sweep           { live } → { removed }  (files the new version doesn't use)
 *
 * Public routes (no account):
 *   GET  /v1/shares/:id                   → { version, bytes, updatedAt, expiresAt }
 *   GET  /v1/shares/:id/manifest          the current snapshot; `x-share-version` says which
 *   GET  /v1/shares/:id/blobs/:blob
 *   POST /v1/shares/:id/report            { reason } (emails the admin; a few a day per address)
 * A link that was stopped, taken down or has expired answers 410, and so
 * does one whose owner's plan ended over LAPSED_GRACE_MS ago (it comes back
 * if they subscribe again).
 *
 * Admin (ADMIN_TOKEN):
 *   POST /v1/admin/shares/:id             { disabled: boolean }  take a link down / bring it back
 *
 * `sweepShares` (hourly cron) stops expired links and deletes abandoned ones
 * that were never published, freeing their owners' storage, plus old reports
 * and stopped links' records after STOPPED_KEPT_MS.
 *
 * Storage: a share's bytes count against its owner's plan, together with the
 * vault (index.ts lowers the vault's limit by them). An upload holds its size
 * from the moment it's let in (`reserve`, one statement that checks every
 * limit, so uploads running at once can't share the same free space) until
 * it's recorded; the hourly sweep settles ones a crash left behind. An owner
 * has at most MAX_UPLOADS_IN_FLIGHT at once, so abandoned ones can't pile up.
 *
 * Nothing stays in storage uncounted: a file that stops being counted (a link
 * stopped while it arrived, a snapshot replaced, an upload that lost its
 * place) is listed in share_r2_deletes in the same transaction, then deleted
 * after the response (`ctx.waitUntil`, which outlives a client that hangs up)
 * and, failing that, by the hourly sweep. Two
 * uploads of one file: the copy R2 kept is the one counted (`uploaded_at`). Each manifest version is
 * its own R2 object, so a reader never sees half of an update: the new one is
 * stored first, then the version (and object name) moves, then the old one goes.
 *
 * Cost: anyone can open a link, so a public request must cost about the same
 * however big the link is. A link's file count and bytes are running totals
 * on its row (never added up file by file), files are capped per link, owners'
 * uploads and new links per day, views are counted exactly only while few,
 * and what's served comes from Cloudflare's cache when it can. Requests are
 * limited per address and per link (SHARE_RATE, wrangler.jsonc).
 */
import { chargeTo, costBudgets, ipKey, overLimit, shareKey } from "./limits";
import { isAdmin, userForSession, type User } from "./auth";
import { entitlement } from "./billing";
import { sendReportEmail } from "./email";

const SHARE_RE = /^[0-9a-f]{32}$/;
const BLOB_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Workers accept request bodies up to 100 MB. */
export const MAX_SHARE_FILE = 100 * 1024 * 1024;
/** One shared notebook, all versions' files together. */
export const MAX_SHARE_BYTES = 2 * 1024 ** 3;
export const MAX_SHARES = 50;
const MAX_IDS = 1000;
/** The longest a link can be set to last. */
const MAX_EXPIRY_MS = 366 * 24 * 60 * 60 * 1000;
/** A file this young survives a sweep: another device of the owner may be publishing. */
export const SHARE_SWEEP_GRACE_MS = 2 * 60 * 1000;
/** A link's owner without a plan for this long: the link pauses until they subscribe again. */
export const LAPSED_GRACE_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_REPORTS_PER_DAY = 5;
/** Reports kept per link per day, and for all links: past them a report is thanked but not stored. */
export const MAX_REPORTS_KEPT_PER_SHARE = 20;
export const MAX_REPORTS_KEPT_PER_DAY = 2000;
/** Report emails to the admin, per link and for all links, per day (the reports are kept either way). */
export const MAX_REPORT_EMAILS_PER_SHARE = 3;
export const MAX_REPORT_EMAILS_PER_DAY = 50;
/**
 * Files in one shared notebook. An empty file takes no storage, so the
 * storage limit alone wouldn't stop a link holding millions of them.
 */
export const MAX_SHARE_FILES = 10_000;
/** Uploads (files, new versions, sweeps) to an account's links per UTC day, as vault.ts caps the vault's. */
export const MAX_SHARE_UPLOADS_PER_DAY = 20_000;
/** Links an account can make in 24 hours (stopping one keeps its record for a year). */
export const MAX_NEW_SHARES_PER_DAY = 50;
/** Views counted one by one up to this; past it, one view in VIEW_SAMPLE adds VIEW_SAMPLE (a database write each). */
export const EXACT_VIEWS = 100;
const VIEW_SAMPLE = 20;
/** How long Cloudflare's cache keeps a served file or snapshot (each version has its own name). */
const CACHE_SECONDS = 7 * 24 * 60 * 60;
/** D1 takes up to 100 values per statement. */
const IN_BATCH = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_REASON = 2000;
/** A link created but never published is dropped after this. */
const ABANDONED_MS = 24 * 60 * 60 * 1000;
const REPORTS_KEPT_MS = 180 * 24 * 60 * 60 * 1000;
/** How long a stopped link still answers "no longer available" before it's forgotten (then: not found). */
const STOPPED_KEPT_MS = 365 * 24 * 60 * 60 * 1000;
/** Links deleted per sweep run: each costs a few storage calls. */
const SWEEP_BATCH = 25;
/** An upload still unrecorded after this is settled by the hourly sweep (vault.ts STALE_UPLOAD_MS). */
export const STALE_SHARE_UPLOAD_MS = 2 * 60 * 60 * 1000;
/** Abandoned uploads settled per sweep run: each costs a storage lookup. */
const SETTLE_BATCH = 200;
/** Uploads one owner may have let in and not yet recorded (the app sends one at a time). */
export const MAX_UPLOADS_IN_FLIGHT = 32;
/** Listed deletions handled per sweep run (one storage call per 1,000). */
const DELETE_BATCH = 1000;
/** A listed deletion younger than this is left to the request that listed it. */
const DELETE_GRACE_MS = 10 * 60 * 1000;

const PREFIX = (id: string) => `_shares/${id}/`;
/** Each upload gets its own object, so two devices publishing at once can't overwrite each other's. */
const newManifestKey = (id: string, version: number) => `${PREFIX(id)}manifest/${version}-${crypto.randomUUID()}`;
const blobKey = (id: string, blob: string) => `${PREFIX(id)}b/${blob}`;

interface ShareRow {
  id: string;
  owner_id: string;
  version: number;
  manifest_key: string;
  manifest_bytes: number;
  views: number;
  created_at: number;
  updated_at: number;
  expires_at: number | null;
  disabled_at: number | null;
  /** Stopped by its owner or expired: files gone, record kept. */
  stopped_at: number | null;
  /** Running totals of the link's files (share_blobs). */
  blob_bytes: number;
  blob_count: number;
}

function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff", ...extra },
  });
}
const fail = (status: number, error: string) => json({ error }, status);
const SLOW_DOWN = "Too many requests. Wait a minute and try again.";
const BUSY_LINK = "This shared notebook is very busy right now. Wait a minute and try again.";
const CROWDED = "Too many uploads at once. Wait a few minutes and try again.";
const UPLOADS_TODAY =
  "This account has uploaded an unusually large number of files to shared links today. Try again after midnight UTC.";
const GONE = "This shared notebook is no longer available.";
const VIEWED_OUT = "This shared notebook has had a very large number of visits today. Try again tomorrow.";

async function flooding(env: Env, key: string): Promise<boolean> {
  return !(await env.ACCOUNT_RATE.limit({ key })).success;
}

/**
 * Bytes all of an owner's shares hold: one row per link in use (a stopped
 * link holds none). Every vault request asks, so it must stay this cheap.
 */
export async function sharedBytes(env: Env, ownerId: string): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT (SELECT coalesce(sum(manifest_bytes + blob_bytes), 0) FROM shares WHERE owner_id = ?1 AND stopped_at IS NULL)
       + (${OWNER_MOVING}) AS n`
  )
    .bind(ownerId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

const shareBytes = (s: ShareRow) => s.manifest_bytes + s.blob_bytes;

/**
 * Bytes of an owner's (?1) uploads in flight to links still in use. A stopped
 * link's leftover uploads hold nothing: their files are deleted, never counted.
 */
const OWNER_MOVING = `SELECT coalesce(sum(u.size), 0) FROM share_uploads u JOIN shares s ON s.id = u.share_id
  WHERE u.owner_id = ?1 AND s.stopped_at IS NULL`;

/** Is a listed deletion's object counted (again)? SQL over share_r2_deletes `d`. */
const D_COUNTED = `CASE WHEN d.blob IS NULL
    THEN EXISTS (SELECT 1 FROM shares s WHERE s.id = d.share_id AND s.manifest_key = d.key)
    ELSE EXISTS (SELECT 1 FROM share_blobs b JOIN shares s ON s.id = b.share_id
                 WHERE b.share_id = d.share_id AND b.id = d.blob AND s.stopped_at IS NULL) END`;

/**
 * Delete listed objects that nothing counts, and forget them; ones counted
 * again by now are only forgotten; ones being uploaded right now wait. With
 * `keys`, just those (the request that listed them); otherwise the oldest
 * listed over DELETE_GRACE_MS ago (the hourly sweep).
 */
export async function drainDeletes(env: Env, keys: string[] | null = null, now = Date.now()): Promise<number> {
  if (keys && keys.length === 0) return 0;
  const where = keys ? `d.key IN (${keys.map(() => "?").join(",")})` : "d.created_at < ?";
  const { results } = await env.DB.prepare(
    `SELECT d.key, ${D_COUNTED} AS counted, EXISTS (SELECT 1 FROM share_uploads u WHERE u.key = d.key) AS moving
     FROM share_r2_deletes d WHERE ${where} ORDER BY d.created_at LIMIT ${DELETE_BATCH}`
  )
    .bind(...(keys ?? [now - DELETE_GRACE_MS]))
    .all<{ key: string; counted: number; moving: number }>();
  const gone = results.filter((r) => !r.counted && !r.moving).map((r) => r.key);
  if (gone.length) await env.BLOBS.delete(gone);
  const done = results.filter((r) => r.counted || !r.moving).map((r) => r.key);
  for (let i = 0; i < done.length; i += IN_BATCH) {
    const part = done.slice(i, i + IN_BATCH);
    await env.DB.prepare(`DELETE FROM share_r2_deletes WHERE key IN (${part.map(() => "?").join(",")})`).bind(...part).run();
  }
  return gone.length;
}

/** Run listed deletions after the response, if the request has a context to outlive it; else now. */
async function deleteListed(env: Env, ctx: ExecutionContext | undefined, keys: string[]): Promise<void> {
  if (keys.length === 0) return;
  const run = drainDeletes(env, keys).catch((e) => console.error(`shares: delete failed (the sweep retries): ${e instanceof Error ? e.message : String(e)}`));
  if (ctx) ctx.waitUntil(run.then(() => {}));
  else await run;
}

const getShare = (env: Env, id: string) => env.DB.prepare("SELECT * FROM shares WHERE id = ?").bind(id).first<ShareRow>();

const live = (s: ShareRow, now = Date.now()) =>
  s.stopped_at === null && s.disabled_at === null && (s.expires_at === null || s.expires_at > now);

/**
 * Let an upload of `size` bytes to `key` in, if it fits: under the owner's
 * plan (the vault, every link and every upload in flight together), within
 * the link's bytes and, for a new file, its file count. One statement, so
 * uploads running at once are let in one after another, each seeing the
 * others. A file no bigger than its counted copy is always let in (a retry).
 * Returns the token for `release` or the recording batch, or null if it
 * doesn't fit.
 *
 * The vault's total is read just before, so an upload to the vault at the same
 * moment can still overlap one to a link: by one file each at most.
 */
async function reserve(
  env: Env,
  user: User,
  limitBytes: number,
  share: ShareRow,
  key: string,
  blob: string | null,
  size: number
): Promise<string | null> {
  const vault = await env.VAULT.get(env.VAULT.idFromName(user.id)).usage();
  const token = crypto.randomUUID();
  const res = await env.DB.prepare(
    `INSERT INTO share_uploads (token, share_id, owner_id, key, blob, size, started)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
     WHERE EXISTS (SELECT 1 FROM shares WHERE id = ?2 AND stopped_at IS NULL)
       AND (?6 <= coalesce((SELECT size FROM share_blobs WHERE share_id = ?2 AND id = ?5), -1) OR (
         (SELECT manifest_bytes + blob_bytes FROM shares WHERE id = ?2)
           + (SELECT coalesce(sum(size), 0) FROM share_uploads WHERE share_id = ?2) + ?6 <= ?8
         AND ?9 + (SELECT coalesce(sum(manifest_bytes + blob_bytes), 0) FROM shares WHERE owner_id = ?3 AND stopped_at IS NULL)
           + (${OWNER_MOVING.replaceAll("?1", "?3")}) + ?6 <= ?10))
       AND (SELECT count(*) FROM share_uploads WHERE owner_id = ?3) < ?12
       AND (?5 IS NULL OR EXISTS (SELECT 1 FROM share_blobs WHERE share_id = ?2 AND id = ?5)
         OR (SELECT blob_count FROM shares WHERE id = ?2)
           + (SELECT count(*) FROM share_uploads WHERE share_id = ?2 AND blob IS NOT NULL) < ?11)`
  )
    .bind(token, share.id, user.id, key, blob, size, Date.now(), MAX_SHARE_BYTES, vault.total, limitBytes, MAX_SHARE_FILES, MAX_UPLOADS_IN_FLIGHT)
    .run();
  return res.meta.changes === 1 ? token : null;
}

/** An upload that won't be recorded gives its space back. */
const release = (env: Env, token: string) => env.DB.prepare("DELETE FROM share_uploads WHERE token = ?").bind(token).run();

/**
 * Record R2's copy of a link's file: take the counted copy out of the link's
 * totals, count this one unless a copy R2 stored later already is, and add
 * back whatever is counted now. Only while the link is in use and, with
 * `token`, while that upload is still let in. Statement 2 changes a row only
 * if this copy is now the counted one.
 */
function recordFile(env: Env, id: string, blob: string, size: number, uploadedAt: number, token: string | null): D1PreparedStatement[] {
  const row = "share_id = ?1 AND id = ?2";
  const held = token ? " AND EXISTS (SELECT 1 FROM share_uploads WHERE token = ?3)" : "";
  const open = `WHERE id = ?1 AND stopped_at IS NULL${held}`;
  const totals = (sign: "+" | "-") =>
    env.DB.prepare(
      `UPDATE shares SET blob_bytes = blob_bytes ${sign} coalesce((SELECT size FROM share_blobs WHERE ${row}), 0),
         blob_count = blob_count ${sign} (SELECT count(*) FROM share_blobs WHERE ${row}) ${open}`
    ).bind(id, blob, ...(token ? [token] : []));
  const n = token ? 4 : 3;
  return [
    totals("-"),
    env.DB.prepare(
      `INSERT INTO share_blobs (share_id, id, size, created_at, uploaded_at)
       SELECT ?1, ?2, ?${n}, ?${n + 1}, ?${n + 2} WHERE EXISTS (SELECT 1 FROM shares ${open})
       ON CONFLICT (share_id, id) DO UPDATE SET size = excluded.size, created_at = excluded.created_at,
         uploaded_at = excluded.uploaded_at
       WHERE excluded.uploaded_at >= share_blobs.uploaded_at`
    ).bind(id, blob, ...(token ? [token] : []), size, Date.now(), uploadedAt),
    totals("+"),
  ];
}

/**
 * Hourly: uploads let in hours ago and never recorded (cut off between
 * storing and recording). What one stored is counted if it's a newer copy of
 * a file the link holds, and deleted otherwise: storage never keeps a file
 * that no link counts.
 */
async function settleUploads(env: Env, now: number): Promise<void> {
  const { results } = await env.DB.prepare(`SELECT * FROM share_uploads WHERE started < ? ORDER BY started LIMIT ${SETTLE_BATCH}`)
    .bind(now - STALE_SHARE_UPLOAD_MS)
    .all<{ token: string; share_id: string; key: string; blob: string | null }>();
  for (const u of results) {
    const obj = await env.BLOBS.head(u.key);
    if (obj) {
      const share = await getShare(env, u.share_id);
      if (!share || share.stopped_at !== null) await env.BLOBS.delete(u.key);
      else if (u.blob === null) {
        if (share.manifest_key !== u.key) await env.BLOBS.delete(u.key);
      } else if (await env.DB.prepare("SELECT 1 FROM share_blobs WHERE share_id = ? AND id = ?").bind(u.share_id, u.blob).first())
        await env.DB.batch(recordFile(env, u.share_id, u.blob, obj.size, obj.uploaded.getTime(), null));
      else await env.BLOBS.delete(u.key);
    }
    await release(env, u.token);
  }
}

/**
 * Remove a share's files. With `keepRecord` (a link that was published) its
 * row stays, marked stopped, so the link answers 410; otherwise it goes too.
 *
 * Marked stopped first: an upload still in flight then finds the link stopped
 * when it records its file, and lists the file for deletion. Otherwise it
 * could land after the listing below and stay in storage, counted against no
 * one. Its reservation stays until then (or until the hourly sweep settles
 * it, if the upload was cut off), so the file is never forgotten.
 */
async function destroy(env: Env, id: string, keepRecord: boolean): Promise<void> {
  await env.DB.prepare("UPDATE shares SET stopped_at = coalesce(stopped_at, ?) WHERE id = ?").bind(Date.now(), id).run();
  let cursor: string | undefined;
  do {
    const page = await env.BLOBS.list({ prefix: PREFIX(id), cursor });
    if (page.objects.length) await env.BLOBS.delete(page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM share_blobs WHERE share_id = ?").bind(id),
    keepRecord
      ? env.DB.prepare("UPDATE shares SET manifest_key = '', manifest_bytes = 0, blob_bytes = 0, blob_count = 0 WHERE id = ?").bind(id)
      : env.DB.prepare("DELETE FROM shares WHERE id = ?").bind(id),
  ]);
}

/**
 * Removes every link an owner has (retention.ts): published ones answer 410
 * from then on, unpublished ones go. Up to `max` at a time; true when none are left.
 */
export async function destroyOwnerShares(env: Env, ownerId: string, max = 20): Promise<boolean> {
  const { results } = await env.DB.prepare(
    `SELECT id, version FROM shares WHERE owner_id = ? AND (manifest_bytes > 0 OR version = 0 OR stopped_at IS NULL
       OR EXISTS (SELECT 1 FROM share_blobs b WHERE b.share_id = shares.id)) LIMIT ?`
  )
    .bind(ownerId, max + 1)
    .all<{ id: string; version: number }>();
  for (const r of results.slice(0, max)) await destroy(env, r.id, r.version > 0);
  return results.length <= max;
}

/** Exactly `size` bytes of the request body into R2, or null if they didn't all arrive. */
async function store(env: Env, req: Request, key: string, size: number): Promise<R2Object | null> {
  try {
    const body = req.body && size > 0 ? req.body.pipeThrough(new FixedLengthStream(size)) : new Uint8Array(0);
    return await env.BLOBS.put(key, body);
  } catch {
    return null;
  }
}

/**
 * Count one upload against the account's daily cap; false once it's passed.
 * (A write per upload, which each upload makes anyway.)
 */
async function uploadAllowed(env: Env, userId: string, now = Date.now()): Promise<boolean> {
  const row = await env.DB.prepare(
    `INSERT INTO share_upload_days (user_id, day, n) VALUES (?, ?, 1)
     ON CONFLICT (user_id, day) DO UPDATE SET n = n + 1 RETURNING n`
  )
    .bind(userId, new Date(now).toISOString().slice(0, 10))
    .first<{ n: number }>();
  return (row?.n ?? 0) <= MAX_SHARE_UPLOADS_PER_DAY;
}

/**
 * Serve an R2 object, from Cloudflare's cache when it's there. `name` must
 * change whenever the bytes could (a manifest's key is new for each version; a
 * file's carries when it was stored). The link's state is checked before this,
 * so a stopped link's cached copies are never served.
 */
async function serve(
  req: Request,
  env: Env,
  ctx: ExecutionContext | undefined,
  key: string,
  name: string,
  headers: Record<string, string>
): Promise<Response | null> {
  const cache = typeof caches === "undefined" ? undefined : caches.default;
  const cacheKey = new Request(`${new URL(req.url).origin}/__share-cache/${encodeURIComponent(name)}`);
  const hit = await cache?.match(cacheKey).catch(() => undefined);
  if (hit?.body) {
    const size = hit.headers.get("content-length");
    return new Response(hit.body, { headers: { ...headers, ...(size ? { "content-length": size } : {}) } });
  }
  const obj = await env.BLOBS.get(key);
  if (!obj) return null;
  const size = String(obj.size);
  if (!cache || !ctx) return new Response(obj.body, { headers: { ...headers, "content-length": size } });
  const [mine, cached] = obj.body.tee();
  ctx.waitUntil(
    cache
      .put(
        cacheKey,
        new Response(cached.pipeThrough(new FixedLengthStream(obj.size)), {
          headers: { "content-length": size, "cache-control": `public, max-age=${CACHE_SECONDS}` },
        })
      )
      .catch((e) => console.warn("shares: cache put failed", e))
  );
  return new Response(mine.pipeThrough(new FixedLengthStream(obj.size)), { headers: { ...headers, "content-length": size } });
}

function contentLength(req: Request): number | Response {
  const size = Number(req.headers.get("content-length") ?? "-1");
  if (!Number.isSafeInteger(size) || size < 0) return fail(411, "content-length required");
  if (size > MAX_SHARE_FILE) return fail(413, "file too large");
  return size;
}

export async function shareRoutes(req: Request, env: Env, path: string, ctx?: ExecutionContext): Promise<Response | null> {
  if (path === "/v1/shares") return ownerRoutes(req, env, ctx, null, null);
  const admin = /^\/v1\/admin\/shares\/([0-9a-f]{32})$/.exec(path);
  if (admin) return adminRoute(req, env, admin[1]);
  const m = /^\/v1\/shares\/([^/]+)(?:\/(manifest|sweep|report|blobs\/missing|blobs\/([^/]+)))?$/.exec(path);
  if (!m) return null;
  const [, id, op, blob] = m;
  if (!SHARE_RE.test(id)) return fail(404, "no such share");
  if (blob !== undefined && !BLOB_RE.test(blob)) return fail(400, "bad blob id");
  if (op === "report") return req.method === "POST" ? report(req, env, id) : fail(405, "method not allowed");
  const publicRead = req.method === "GET" && (op === undefined || op === "manifest" || blob !== undefined);
  return publicRead ? publicRoutes(req, env, ctx, id, op, blob) : ownerRoutes(req, env, ctx, id, op ?? null, blob);
}

/** Does the owner still have a plan, or lost it under LAPSED_GRACE_MS ago? */
async function ownerActive(env: Env, ownerId: string, now = Date.now()): Promise<boolean> {
  const user = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(ownerId).first<User>();
  if (!user) return false;
  if ((await entitlement(env, user)).canSync) return true;
  const sub = await env.DB.prepare("SELECT status, current_period_end, updated_at FROM subscriptions WHERE user_id = ?")
    .bind(ownerId)
    .first<{ status: string; current_period_end: number | null; updated_at: number }>();
  // A plan that ended early (a refund) lapsed when it ended, not at the end of the period it had.
  const lapsedAt = !sub ? user.trial_ends_at : Math.min(sub.current_period_end ?? sub.updated_at, sub.status === "canceled" ? sub.updated_at : Infinity);
  return lapsedAt + LAPSED_GRACE_MS > now;
}

async function report(req: Request, env: Env, id: string): Promise<Response> {
  const ip = ipKey(req.headers.get("cf-connecting-ip") ?? "unknown");
  if (await flooding(env, `share-ip:${ip}`)) return fail(429, SLOW_DOWN);
  const body = await req.json<{ reason?: unknown }>().catch(() => ({}) as { reason?: unknown });
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (!reason || reason.length > MAX_REASON) return fail(400, "Say briefly what's wrong with this notebook.");
  const share = await getShare(env, id);
  if (!share) return fail(404, "no such share");
  const now = Date.now();
  const recent = await env.DB.prepare("SELECT count(*) AS n FROM share_reports WHERE ip = ? AND created_at > ?")
    .bind(ip, now - 24 * 60 * 60 * 1000)
    .first<{ n: number }>();
  if ((recent?.n ?? 0) >= MAX_REPORTS_PER_DAY) return fail(429, "Too many reports from here today. Try again tomorrow.");
  // Many addresses reporting at once (one link, or all of them) could fill the
  // database and the admin's inbox: past a day's share, a report is only thanked.
  const dayAgo = now - DAY_MS;
  const [forShare, forAll] = await Promise.all([
    env.DB.prepare("SELECT count(*) AS n FROM share_reports WHERE share_id = ? AND created_at > ?").bind(id, dayAgo).first<{ n: number }>(),
    env.DB.prepare("SELECT count(*) AS n FROM share_reports WHERE created_at > ?").bind(dayAgo).first<{ n: number }>(),
  ]);
  const shareToday = forShare?.n ?? 0;
  const allToday = forAll?.n ?? 0;
  if (shareToday >= MAX_REPORTS_KEPT_PER_SHARE || allToday >= MAX_REPORTS_KEPT_PER_DAY) return json({ ok: true });
  await env.DB.prepare("INSERT INTO share_reports (share_id, reason, ip, created_at) VALUES (?, ?, ?, ?)")
    .bind(id, reason, ip, now)
    .run();
  if (shareToday >= MAX_REPORT_EMAILS_PER_SHARE || allToday >= MAX_REPORT_EMAILS_PER_DAY) return json({ ok: true });
  const count = await env.DB.prepare("SELECT count(*) AS n FROM share_reports WHERE share_id = ?").bind(id).first<{ n: number }>();
  try {
    await sendReportEmail(env, id, reason, count?.n ?? 1);
  } catch (e) {
    console.error("share report email failed", e); // the report is stored either way
  }
  return json({ ok: true });
}

async function adminRoute(req: Request, env: Env, id: string): Promise<Response> {
  if (!isAdmin(req, env)) return fail(401, "unauthorized");
  if (req.method !== "POST") return fail(405, "method not allowed");
  const body = await req.json<{ disabled?: unknown }>().catch(() => ({}) as { disabled?: unknown });
  if (typeof body.disabled !== "boolean") return fail(400, "bad disabled");
  const res = await env.DB.prepare("UPDATE shares SET disabled_at = ? WHERE id = ?")
    .bind(body.disabled ? Date.now() : null, id)
    .run();
  return res.meta.changes === 1 ? json({ disabled: body.disabled }) : fail(404, "no such share");
}

/**
 * Hourly: stop expired links (their files go, their record stays), delete
 * abandoned ones, and forget old reports and old stopped links' records.
 */
export async function sweepShares(env: Env, now = Date.now()): Promise<{ removed: number }> {
  const { results } = await env.DB.prepare(
    `SELECT id, version FROM shares
     WHERE stopped_at IS NULL AND ((expires_at IS NOT NULL AND expires_at < ?1) OR (version = 0 AND created_at < ?2))
     LIMIT ${SWEEP_BATCH}`
  )
    .bind(now, now - ABANDONED_MS)
    .all<{ id: string; version: number }>();
  for (const r of results) await destroy(env, r.id, r.version > 0);
  await settleUploads(env, now);
  await drainDeletes(env, null, now);
  // Stopped links forgotten after a year: whatever storage still holds under
  // one goes first, so nothing is left there that no record points to.
  const { results: old } = await env.DB.prepare(
    `SELECT id FROM shares WHERE stopped_at IS NOT NULL AND stopped_at < ? LIMIT ${SWEEP_BATCH}`
  )
    .bind(now - STOPPED_KEPT_MS)
    .all<{ id: string }>();
  for (const { id } of old) {
    const page = await env.BLOBS.list({ prefix: PREFIX(id), limit: 1000 });
    if (page.objects.length) await env.BLOBS.delete(page.objects.map((o) => o.key));
    if (page.truncated) continue; // the rest next hour
    await env.DB.prepare("DELETE FROM shares WHERE id = ? AND NOT EXISTS (SELECT 1 FROM share_uploads WHERE share_id = ?)")
      .bind(id, id)
      .run();
  }
  await env.DB.batch([
    env.DB.prepare("DELETE FROM share_reports WHERE created_at < ?").bind(now - REPORTS_KEPT_MS),
    env.DB.prepare("DELETE FROM share_upload_days WHERE day < ?").bind(new Date(now - 2 * DAY_MS).toISOString().slice(0, 10)),
  ]);
  return { removed: results.length };
}

async function publicRoutes(
  req: Request,
  env: Env,
  ctx: ExecutionContext | undefined,
  id: string,
  op: string | undefined,
  blob: string | undefined
) {
  const ip = ipKey(req.headers.get("cf-connecting-ip") ?? "unknown");
  if (await flooding(env, `share-ip:${ip}`)) return fail(429, SLOW_DOWN);
  // Many addresses at one link: the per-address limit alone wouldn't stop them.
  if (!(await env.SHARE_RATE.limit({ key: `share:${id}` })).success) return fail(429, BUSY_LINK);
  const share = await getShare(env, id);
  if (!share) return fail(404, "no such share");
  if (!live(share) || share.version === 0) return fail(share.version === 0 && live(share) ? 404 : 410, GONE);
  // Everyone viewing one account's links shares one day's budget (limits.ts), apart from the
  // account's own: a flood of views stops at that, and the owner's syncing carries on.
  if (!(await chargeTo(env, shareKey(share.owner_id), costBudgets(env).share))) return fail(429, VIEWED_OUT);
  if (!(await ownerActive(env, share.owner_id))) return fail(410, GONE);

  if (op === undefined)
    return json({
      version: share.version,
      bytes: shareBytes(share),
      updatedAt: share.updated_at,
      expiresAt: share.expires_at,
    });

  const headers = {
    "content-type": "application/octet-stream",
    "x-content-type-options": "nosniff",
    // Files never change under one id; the manifest does with each update.
    "cache-control": blob !== undefined ? "private, max-age=86400" : "no-store",
    "x-share-version": String(share.version),
  };
  if (blob !== undefined) {
    // Only files the link holds reach storage (or the cache).
    const file = await env.DB.prepare("SELECT created_at FROM share_blobs WHERE share_id = ? AND id = ?")
      .bind(id, blob)
      .first<{ created_at: number }>();
    const res = file && (await serve(req, env, ctx, blobKey(id, blob), `${blobKey(id, blob)}@${file.created_at}`, headers));
    return res || fail(404, "no such file");
  }
  const res = await serve(req, env, ctx, share.manifest_key, share.manifest_key, headers);
  if (!res) return fail(404, "no such version");
  // A view is the snapshot fetched. Counted exactly while few; past that, sampled.
  if (share.views < EXACT_VIEWS) await env.DB.prepare("UPDATE shares SET views = views + 1 WHERE id = ?").bind(id).run();
  else if (Math.random() * VIEW_SAMPLE < 1)
    await env.DB.prepare("UPDATE shares SET views = views + ? WHERE id = ?").bind(VIEW_SAMPLE, id).run();
  return res;
}

async function ownerRoutes(req: Request, env: Env, ctx: ExecutionContext | undefined, id: string | null, op: string | null, blob?: string) {
  const user = await userForSession(env, req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "");
  if (!user) return fail(401, "unauthorized");
  const limited = await overLimit(env, user.id);
  if (limited) return fail(429, limited);

  if (id === null) {
    if (req.method === "GET") {
      const { results } = await env.DB.prepare(
        "SELECT * FROM shares WHERE owner_id = ? AND stopped_at IS NULL ORDER BY created_at DESC"
      )
        .bind(user.id)
        .all<ShareRow>();
      const shares = results.map((s) => ({
          id: s.id,
          version: s.version,
          bytes: shareBytes(s),
          views: s.views,
          createdAt: s.created_at,
          updatedAt: s.updated_at,
          expiresAt: s.expires_at,
          disabled: s.disabled_at !== null,
        }));
      return json({ shares });
    }
    if (req.method !== "POST") return fail(405, "method not allowed");
    const ent = await entitlement(env, user);
    if (!ent.canSync || ent.plan === "trial") return fail(402, "Sharing links come with a BrewLM Sync plan.");
    const count = await env.DB.prepare("SELECT count(*) AS n FROM shares WHERE owner_id = ? AND stopped_at IS NULL")
      .bind(user.id)
      .first<{ n: number }>();
    if ((count?.n ?? 0) >= MAX_SHARES) return fail(429, `You can have up to ${MAX_SHARES} shared links. Stop sharing one to make another.`);
    const now = Date.now();
    // Making and stopping links in a loop would pile up a year of stopped records.
    const made = await env.DB.prepare("SELECT count(*) AS n FROM shares WHERE owner_id = ? AND created_at > ?")
      .bind(user.id, now - DAY_MS)
      .first<{ n: number }>();
    if ((made?.n ?? 0) >= MAX_NEW_SHARES_PER_DAY)
      return fail(429, `You can make up to ${MAX_NEW_SHARES_PER_DAY} new shared links a day. Try again tomorrow.`);
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const newId = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
    await env.DB.prepare("INSERT INTO shares (id, owner_id, created_at, updated_at) VALUES (?, ?, ?, ?)")
      .bind(newId, user.id, now, now)
      .run();
    return json({ id: newId });
  }

  const share = await getShare(env, id);
  // Someone else's link looks the same as no link.
  if (!share || share.owner_id !== user.id) return fail(404, "no such share");

  if (op === null && req.method === "DELETE") {
    // Already stopped: its files went then (and nothing can be added since).
    if (share.stopped_at === null) await destroy(env, id, share.version > 0);
    return new Response(null, { status: 204 });
  }
  // A stopped link can't be changed or brought back; its owner makes a new one.
  if (share.stopped_at !== null) return fail(404, "no such share");

  if (op === null) {
    if (req.method !== "PATCH") return fail(405, "method not allowed");
    const body = await req.json<{ expiresAt?: unknown }>().catch(() => ({}) as { expiresAt?: unknown });
    const exp = body.expiresAt;
    const now = Date.now();
    if (exp !== null && !(Number.isSafeInteger(exp) && (exp as number) > now && (exp as number) <= now + MAX_EXPIRY_MS))
      return fail(400, "bad expiresAt");
    await env.DB.prepare("UPDATE shares SET expires_at = ? WHERE id = ?").bind(exp, id).run();
    return json({ expiresAt: exp });
  }

  // Everything below adds to or tidies a link the owner may still change.
  if (share.disabled_at !== null) return fail(410, "This link was taken down.");
  const ent = await entitlement(env, user);
  const mayWrite = ent.canSync && ent.plan !== "trial";

  if (op === "blobs/missing") {
    if (req.method !== "POST") return fail(405, "method not allowed");
    const body = await req.json<{ ids?: unknown }>().catch(() => ({ ids: undefined }));
    const ids = body.ids;
    if (!Array.isArray(ids) || ids.length > MAX_IDS || !ids.every((x) => typeof x === "string" && BLOB_RE.test(x)))
      return fail(400, "bad ids");
    const have = new Set<string>();
    for (let i = 0; i < ids.length; i += 100) {
      const part = ids.slice(i, i + 100) as string[];
      const { results } = await env.DB.prepare(
        `SELECT id FROM share_blobs WHERE share_id = ? AND id IN (${part.map(() => "?").join(",")})`
      )
        .bind(id, ...part)
        .all<{ id: string }>();
      results.forEach((r) => have.add(r.id));
    }
    return json({ missing: (ids as string[]).filter((x) => !have.has(x)) });
  }

  if (op === "sweep") {
    // Allowed without a plan too: it only ever frees space.
    if (req.method !== "POST") return fail(405, "method not allowed");
    const body = await req.json<{ live?: unknown }>().catch(() => ({ live: undefined }));
    const keep = body.live;
    if (!Array.isArray(keep) || keep.length > 200_000 || !keep.every((x) => typeof x === "string" && BLOB_RE.test(x)))
      return fail(400, "bad live list");
    // It reads every file row of the link, so it counts as an upload.
    if (!(await uploadAllowed(env, user.id))) return fail(429, UPLOADS_TODAY);
    const keepSet = new Set(keep as string[]);
    const cutoff = Date.now() - SHARE_SWEEP_GRACE_MS;
    // Files being uploaded right now stay, like young ones.
    const { results } = await env.DB.prepare(
      `SELECT id FROM share_blobs WHERE share_id = ?1 AND created_at < ?2
         AND id NOT IN (SELECT blob FROM share_uploads WHERE share_id = ?1 AND blob IS NOT NULL)`
    )
      .bind(id, cutoff)
      .all<{ id: string }>();
    const gone = results.map((r) => r.id).filter((x) => !keepSet.has(x));
    for (let i = 0; i < gone.length; i += IN_BATCH) {
      const part = gone.slice(i, i + IN_BATCH);
      await env.BLOBS.delete(part.map((b) => blobKey(id, b)));
      // Only rows still as old as when they were picked: a file uploaded again
      // meanwhile keeps its row (and stays counted), so storage never holds a
      // file no row counts.
      const these = `share_id = ?1 AND created_at < ?2 AND id IN (${part.map((_, j) => `?${j + 3}`).join(",")})`;
      // The totals drop by exactly the rows deleted, in the same transaction.
      await env.DB.batch([
        env.DB.prepare(
          `UPDATE shares SET blob_bytes = blob_bytes - coalesce((SELECT sum(size) FROM share_blobs WHERE ${these}), 0),
             blob_count = blob_count - (SELECT count(*) FROM share_blobs WHERE ${these}) WHERE id = ?1`
        ).bind(id, cutoff, ...part),
        env.DB.prepare(`DELETE FROM share_blobs WHERE ${these}`).bind(id, cutoff, ...part),
      ]);
    }
    return json({ removed: gone.length });
  }

  if (req.method !== "PUT") return fail(405, "method not allowed");
  if (!mayWrite) return fail(402, "Sharing links come with a BrewLM Sync plan.");
  const size = contentLength(req);
  if (size instanceof Response) return size;
  // For the message only: reserve() itself enforces it.
  const inFlight = await env.DB.prepare("SELECT count(*) AS n FROM share_uploads WHERE owner_id = ?").bind(user.id).first<{ n: number }>();
  if ((inFlight?.n ?? 0) >= MAX_UPLOADS_IN_FLIGHT) return fail(429, CROWDED);

  if (blob !== undefined) {
    const prior = await env.DB.prepare("SELECT size FROM share_blobs WHERE share_id = ? AND id = ?")
      .bind(id, blob)
      .first<{ size: number }>();
    if (!prior && share.blob_count >= MAX_SHARE_FILES)
      return fail(413, `A shared notebook can hold up to ${MAX_SHARE_FILES.toLocaleString("en-US")} files.`);
    const key = blobKey(id, blob);
    const token = await reserve(env, user, ent.limitBytes, share, key, blob, size);
    if (!token) return fail(413, "storage full");
    if (!(await uploadAllowed(env, user.id))) {
      await release(env, token);
      return fail(429, UPLOADS_TODAY);
    }
    const stored = await store(env, req, key, size);
    if (!stored) {
      await release(env, token);
      return fail(502, "upload didn't complete");
    }
    // One transaction: record the file, list it for deletion if no link in
    // use counts it now (stopped while it came in, or this upload outlived its
    // reservation), and give back the reservation. A copy R2 stored later
    // being the counted one is fine: it's under the same name.
    const results = await env.DB.batch([
      ...recordFile(env, id, blob, stored.size, stored.uploaded.getTime(), token),
      env.DB.prepare(
        `INSERT OR IGNORE INTO share_r2_deletes (key, share_id, blob, created_at)
         SELECT ?1, ?2, ?3, ?4 WHERE NOT EXISTS (SELECT 1 FROM share_blobs b JOIN shares s ON s.id = b.share_id
           WHERE b.share_id = ?2 AND b.id = ?3 AND s.stopped_at IS NULL)`
      ).bind(key, id, blob, Date.now()),
      env.DB.prepare("DELETE FROM share_uploads WHERE token = ?").bind(token),
    ]);
    if (results[3].meta.changes === 0) return json({ ok: true });
    await deleteListed(env, ctx, [key]);
    const now = await getShare(env, id);
    if (!now || now.stopped_at !== null) return fail(404, "no such share");
    return fail(502, "upload didn't complete");
  }

  // op === "manifest"
  const expect = Number(new URL(req.url).searchParams.get("expect") ?? "-1");
  if (!Number.isSafeInteger(expect) || expect < 0) return fail(400, "bad expect");
  if (expect !== share.version) return json({ error: "the link changed", version: share.version }, 409);
  // The old version stays until the new one is in place, so both count meanwhile.
  const next = expect + 1;
  const key = newManifestKey(id, next);
  const token = await reserve(env, user, ent.limitBytes, share, key, null, size);
  if (!token) return fail(413, "storage full");
  if (!(await uploadAllowed(env, user.id))) {
    await release(env, token);
    return fail(429, UPLOADS_TODAY);
  }
  const stored = await store(env, req, key, size);
  if (!stored) {
    await release(env, token);
    return fail(502, "upload didn't complete");
  }
  // One transaction: move the link to this version and list the snapshot no
  // longer used for deletion (the old one if it moved; else this upload's own:
  // another device published first, or this upload outlived its reservation).
  const now = Date.now();
  const isCurrent = "EXISTS (SELECT 1 FROM shares WHERE id = ?2 AND manifest_key = ?3)";
  const [moved, , , held] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE shares SET version = ?, manifest_key = ?, manifest_bytes = ?, updated_at = ?
       WHERE id = ? AND version = ? AND stopped_at IS NULL AND EXISTS (SELECT 1 FROM share_uploads WHERE token = ?)`
    ).bind(next, key, stored.size, now, id, expect, token),
    env.DB.prepare(
      `INSERT OR IGNORE INTO share_r2_deletes (key, share_id, blob, created_at) SELECT ?1, ?2, NULL, ?4 WHERE NOT ${isCurrent}`
    ).bind(key, id, key, now),
    env.DB.prepare(
      `INSERT OR IGNORE INTO share_r2_deletes (key, share_id, blob, created_at) SELECT ?1, ?2, NULL, ?4 WHERE ?1 != '' AND ${isCurrent}`
    ).bind(share.manifest_key, id, key, now),
    env.DB.prepare("DELETE FROM share_uploads WHERE token = ?").bind(token),
  ]);
  if (moved.meta.changes !== 1) {
    await deleteListed(env, ctx, [key]);
    if (held.meta.changes !== 1) return fail(502, "upload didn't complete");
    const cur = await getShare(env, id);
    return json({ error: "the link changed", version: cur?.version ?? 0 }, 409);
  }
  await deleteListed(env, ctx, share.manifest_key ? [share.manifest_key] : []);
  return json({ version: next });
}
