/**
 * Sync guard: the automatic version of the SYNC_PAUSED emergency stop.
 *
 * Every account already has daily caps (limits.ts, vault.ts, shares.ts), so
 * one account can only cost so much. What those caps can't see is many
 * accounts at once: a run of throwaway trials, or a flood of sign-ups. Every
 * 10 minutes this looks at the whole server:
 *
 * - what everything metered has cost today, all callers together (the cost
 *   meter, meter.ts; request_days.cost): an email at SYNC_ALERT_COST_USD, and
 *   at SYNC_CEILING_COST_USD Sync pauses until midnight UTC, like the request
 *   ceiling below. This sees what request counts can't: one request can write
 *   a thousand rows;
 * - new accounts in the past hour past SYNC_PAUSE_NEW_ACCOUNTS: new sign-ups
 *   stop until midnight UTC (existing accounts still sign in);
 * - requests today, all accounts together (request_days, limits.ts): an email
 *   at SYNC_ALERT_REQUESTS, and at SYNC_CEILING_REQUESTS Sync pauses (every
 *   route SYNC_PAUSED stops answers 503) until midnight UTC or the admin
 *   resumes it;
 * - new accounts and sign-in emails in the past hour, and uploads to shared
 *   links today: an email at SYNC_ALERT_NEW_ACCOUNTS, SYNC_ALERT_SIGN_INS and
 *   SYNC_ALERT_SHARE_UPLOADS.
 *
 * Each email goes out at most once a day. Defaults sit far above real use
 * today; raise them (wrangler.jsonc vars) as BrewLM grows.
 *
 * Admin routes (ADMIN_TOKEN):
 *   GET  /v1/admin/sync          → { paused, today, limits }
 *   POST /v1/admin/sync/pause    { paused: boolean, reason? }  or  { signups: boolean } (new sign-ups)
 */
import { isAdmin } from "./auth";
import { sendAdminEmail } from "./email";
import { toNano, toUsd } from "./meter";

const HOUR_MS = 3_600_000;
/** How long one isolate trusts its copy of the pause. */
const PAUSE_TTL_MS = 10_000;
const STATE = "sync_pause";
const SIGNUP_STATE = "signup_pause";

export interface SyncPause {
  by: "admin" | "ceiling";
  reason: string;
  at: number;
  /** When it lifts by itself (the ceiling's: the next UTC day); null = until the admin resumes. */
  until: number | null;
}

const dayOf = (now: number) => new Date(now).toISOString().slice(0, 10);
const nextDay = (now: number) => Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate() + 1);
const base = (env: Env) => env.PUBLIC_URL.replace(/\/$/, "");
const n = (x: number) => x.toLocaleString("en-US");

function num(v: string | undefined, fallback: number): number {
  const x = Number(v);
  return v !== undefined && v !== "" && Number.isFinite(x) && x > 0 ? x : fallback;
}

export function syncLimits(env: Env) {
  return {
    alertRequests: num(env.SYNC_ALERT_REQUESTS, 1_000_000),
    ceilingRequests: num(env.SYNC_CEILING_REQUESTS, 5_000_000),
    alertNewAccounts: num(env.SYNC_ALERT_NEW_ACCOUNTS, 100),
    alertSignIns: num(env.SYNC_ALERT_SIGN_INS, 300),
    alertShareUploads: num(env.SYNC_ALERT_SHARE_UPLOADS, 100_000),
    pauseNewAccounts: num(env.SYNC_PAUSE_NEW_ACCOUNTS, 300),
    alertCost: toNano(num(env.SYNC_ALERT_COST_USD, 5)),
    ceilingCost: toNano(num(env.SYNC_CEILING_COST_USD, 20)),
  };
}

/* ---------------------------------- pause --------------------------------- */

let cache: { at: number; value: SyncPause | null } | null = null;

/** The guard's pause in force, if any (SYNC_PAUSED, the secret, is checked separately in index.ts). */
export async function currentSyncPause(env: Env, now = Date.now()): Promise<SyncPause | null> {
  if (!cache || Math.abs(now - cache.at) > PAUSE_TTL_MS) {
    const row = await env.DB.prepare("SELECT value FROM ai_state WHERE name = ?").bind(STATE).first<{ value: string }>();
    let value: SyncPause | null = null;
    try {
      value = row ? (JSON.parse(row.value) as SyncPause) : null;
    } catch {
      /* unreadable: treat as not paused */
    }
    cache = { at: now, value };
  }
  const p = cache.value;
  return p && (p.until === null || p.until > now) ? p : null;
}

export async function setSyncPause(env: Env, pause: SyncPause | null, now = Date.now()): Promise<void> {
  if (pause)
    await env.DB.prepare(
      "INSERT INTO ai_state (name, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
    )
      .bind(STATE, JSON.stringify(pause), now)
      .run();
  else await env.DB.prepare("DELETE FROM ai_state WHERE name = ?").bind(STATE).run();
  cache = { at: now, value: pause };
}

let signupCache: { at: number; until: number } | null = null;

/** Whether new sign-ups are stopped (the guard, past SYNC_PAUSE_NEW_ACCOUNTS; or the admin). */
export async function signupsPaused(env: Env, now = Date.now()): Promise<boolean> {
  if (!signupCache || Math.abs(now - signupCache.at) > PAUSE_TTL_MS) {
    const row = await env.DB.prepare("SELECT value FROM ai_state WHERE name = ?").bind(SIGNUP_STATE).first<{ value: string }>();
    signupCache = { at: now, until: row ? Number(row.value) || 0 : 0 };
  }
  return signupCache.until > now;
}

/** Stop new sign-ups until `until` (0: let them in again). */
export async function setSignupPause(env: Env, until: number, now = Date.now()): Promise<void> {
  if (until > now)
    await env.DB.prepare(
      "INSERT INTO ai_state (name, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
    )
      .bind(SIGNUP_STATE, String(until), now)
      .run();
  else await env.DB.prepare("DELETE FROM ai_state WHERE name = ?").bind(SIGNUP_STATE).run();
  signupCache = { at: now, until };
}

/* ---------------------------------- watch --------------------------------- */

export interface SyncFigures {
  day: string;
  /** What everything metered has cost today, in dollars. */
  costUsd: number;
  requests: number;
  newAccounts: number;
  signIns: number;
  shareUploads: number;
}

async function figures(env: Env, now: number): Promise<SyncFigures> {
  const day = dayOf(now);
  const hourAgo = now - HOUR_MS;
  const row = await env.DB.prepare(
    `SELECT (SELECT coalesce(sum(n), 0) FROM request_days WHERE day = ?1) AS requests,
            (SELECT coalesce(sum(cost), 0) FROM request_days WHERE day = ?1) AS cost,
            (SELECT count(*) FROM users WHERE created_at > ?2) AS newAccounts,
            (SELECT count(*) FROM sign_ins WHERE created_at > ?2) AS signIns,
            (SELECT coalesce(sum(n), 0) FROM share_upload_days WHERE day = ?1) AS shareUploads`
  )
    .bind(day, hourAgo)
    .first<Omit<SyncFigures, "day" | "costUsd"> & { cost: number }>();
  return { day, costUsd: toUsd(row?.cost ?? 0), requests: row?.requests ?? 0, newAccounts: row?.newAccounts ?? 0, signIns: row?.signIns ?? 0, shareUploads: row?.shareUploads ?? 0 };
}

/** True for the one caller that marks this figure for today (each email once a day). */
async function claim(env: Env, what: string, day: string, now: number): Promise<boolean> {
  const res = await env.DB.prepare("INSERT OR IGNORE INTO ai_state (name, value, updated_at) VALUES (?, '1', ?)")
    .bind(`sync_mark:${what}:${day}`, now)
    .run();
  return res.meta.changes === 1;
}

async function mail(env: Env, subject: string, text: string): Promise<void> {
  try {
    await sendAdminEmail(env, subject, text);
  } catch (e) {
    console.error(`sync guard email "${subject}": ${e instanceof Error ? e.message : String(e)}`);
  }
}

const pauseCmd = (env: Env, paused: boolean) =>
  `curl -X POST ${base(env)}/v1/admin/sync/pause -H "authorization: Bearer $ADMIN_TOKEN" -d '{"paused":${paused}}'`;

/** Every 10 minutes. Returns the figures and what it did, for tests and the log. */
export async function syncWatch(env: Env, now = Date.now()): Promise<SyncFigures & { alerted: string[]; paused: boolean }> {
  const f = await figures(env, now);
  const l = syncLimits(env);
  const out = { ...f, alerted: [] as string[], paused: false };
  // Yesterday's marks are no use.
  await env.DB.prepare("DELETE FROM ai_state WHERE name LIKE 'sync_mark:%' AND name NOT LIKE ?").bind(`%:${f.day}`).run();

  const cost = toNano(f.costUsd);
  const usd = (x: number) => `$${toUsd(x).toFixed(2)}`;
  if (cost >= l.ceilingCost && (await claim(env, "cost ceiling", f.day, now))) {
    await setSyncPause(env, { by: "ceiling", reason: `${usd(cost)} spent today, over the ${usd(l.ceilingCost)} ceiling`, at: now, until: nextDay(now) }, now);
    out.paused = true;
    await mail(
      env,
      `BrewLM Sync paused: ${usd(cost)} of Cloudflare usage today`,
      `Everything the cost meter saw today (UTC) adds up to about ${usd(cost)} at Cloudflare's prices, over the ceiling of ${usd(l.ceilingCost)} (SYNC_CEILING_COST_USD), so Sync, shared links, page fetches and new sign-ins are paused until midnight UTC. Devices keep their libraries and retry on their own.\n\nWho cost the most today (pub: = views of that account's shared links; __anon__ = callers with no account; __cron__ = the cron jobs), in billionths of a dollar:\n  wrangler d1 execute brewlm-sync --remote --command "SELECT r.user_id, r.cost, r.n, u.email FROM request_days r LEFT JOIN users u ON u.id = r.user_id WHERE r.day = '${f.day}' ORDER BY r.cost DESC LIMIT 20"\n\nIf this is real use, raise SYNC_CEILING_COST_USD and resume now:\n${pauseCmd(env, false)}`
    );
  } else if (cost >= l.alertCost && cost < l.ceilingCost && (await claim(env, "cost", f.day, now))) {
    out.alerted.push("cost");
    await mail(
      env,
      `BrewLM Sync: ${usd(cost)} of Cloudflare usage today`,
      `Everything the cost meter saw today (UTC) adds up to about ${usd(cost)}, past the alert at ${usd(l.alertCost)} (SYNC_ALERT_COST_USD). Sync pauses itself at ${usd(l.ceilingCost)}.\n\nWho cost the most:\n  wrangler d1 execute brewlm-sync --remote --command "SELECT r.user_id, r.cost, u.email FROM request_days r LEFT JOIN users u ON u.id = r.user_id WHERE r.day = '${f.day}' ORDER BY r.cost DESC LIMIT 20"\n\nTo pause it now:\n${pauseCmd(env, true)}`
    );
  }
  if (f.newAccounts >= l.pauseNewAccounts && !(await signupsPaused(env, now)) && (await claim(env, "signup pause", f.day, now))) {
    await setSignupPause(env, nextDay(now), now);
    out.alerted.push("signup pause");
    await mail(
      env,
      `BrewLM: new sign-ups stopped (${n(f.newAccounts)} in an hour)`,
      `${n(f.newAccounts)} new accounts were made in the past hour, past SYNC_PAUSE_NEW_ACCOUNTS (${n(l.pauseNewAccounts)}), so new sign-ups are stopped until midnight UTC. Existing accounts still sign in and sync.\n\nIf this is real, let them in again:\n  curl -X POST ${base(env)}/v1/admin/sync/pause -H "authorization: Bearer $ADMIN_TOKEN" -d '{"signups":true}'`
    );
  }
  if (out.paused) return out;
  if (f.requests >= l.ceilingRequests && (await claim(env, "ceiling", f.day, now))) {
    await setSyncPause(env, { by: "ceiling", reason: `${n(f.requests)} requests today, over the ${n(l.ceilingRequests)} ceiling`, at: now, until: nextDay(now) }, now);
    out.paused = true;
    await mail(
      env,
      `BrewLM Sync paused: ${n(f.requests)} requests today`,
      `All accounts together have made about ${n(f.requests)} requests today (UTC), over the ceiling of ${n(l.ceilingRequests)} (SYNC_CEILING_REQUESTS), so Sync, shared links, page fetches and new sign-ins are paused until midnight UTC. Devices keep their libraries and retry on their own.\n\nThe accounts that made the most requests today:\n  wrangler d1 execute brewlm-sync --remote --command "SELECT r.n, u.email, u.created_at, u.trial_ends_at FROM request_days r JOIN users u ON u.id = r.user_id WHERE r.day = '${f.day}' ORDER BY r.n DESC LIMIT 20"\n\nIf this is real use, raise SYNC_CEILING_REQUESTS and resume now:\n${pauseCmd(env, false)}`
    );
  } else if (f.requests >= l.alertRequests && (await claim(env, "requests", f.day, now))) {
    out.alerted.push("requests");
    await mail(
      env,
      `BrewLM Sync: ${n(f.requests)} requests today`,
      `All accounts together have made about ${n(f.requests)} requests today (UTC), past the alert at ${n(l.alertRequests)} (SYNC_ALERT_REQUESTS). Sync pauses itself at ${n(l.ceilingRequests)}.\n\nTo pause it now:\n${pauseCmd(env, true)}`
    );
  }
  const alerts: [string, number, number, string][] = [
    ["new accounts", f.newAccounts, l.alertNewAccounts, "SYNC_ALERT_NEW_ACCOUNTS; in the past hour"],
    ["sign-in emails", f.signIns, l.alertSignIns, "SYNC_ALERT_SIGN_INS; in the past hour. Past 500 an hour, sign-in emails stop until the hour is over"],
    ["uploads to shared links", f.shareUploads, l.alertShareUploads, "SYNC_ALERT_SHARE_UPLOADS; today"],
  ];
  for (const [what, value, limit, note] of alerts)
    if (value >= limit && (await claim(env, what, f.day, now))) {
      out.alerted.push(what);
      await mail(
        env,
        `BrewLM Sync: ${n(value)} ${what}`,
        `${n(value)} ${what}, past the alert at ${n(limit)} (${note}). Nothing has been paused for this. If it's abuse, pause Sync (and sign-ins) for everyone:\n${pauseCmd(env, true)}`
      );
    }
  return out;
}

/* ---------------------------------- admin --------------------------------- */

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export async function syncAdminRoutes(req: Request, env: Env, path: string): Promise<Response | null> {
  if (path !== "/v1/admin/sync" && path !== "/v1/admin/sync/pause") return null;
  if (!isAdmin(req, env)) return json({ error: "unauthorized" }, 401);
  const now = Date.now();
  if (path === "/v1/admin/sync") {
    if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
    return json({
      paused: await currentSyncPause(env, now),
      signupsPaused: await signupsPaused(env, now),
      today: await figures(env, now),
      limits: syncLimits(env),
    });
  }
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
  const body = await req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
  if (typeof body.signups === "boolean") {
    await setSignupPause(env, body.signups ? 0 : Number.MAX_SAFE_INTEGER, now);
    return json({ signupsPaused: !body.signups });
  }
  if (typeof body.paused !== "boolean") return json({ error: "bad paused" }, 400);
  const reason = typeof body.reason === "string" ? body.reason.slice(0, 500) : "";
  await setSyncPause(env, body.paused ? { by: "admin", reason: reason || "paused by the admin", at: now, until: null } : null, now);
  if (env.SYNC_PAUSED && env.SYNC_PAUSED !== "0" && !body.paused)
    return json({ paused: true, note: "SYNC_PAUSED is still set; run `wrangler secret delete SYNC_PAUSED` to resume." });
  return json({ paused: body.paused });
}
