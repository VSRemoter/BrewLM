/**
 * Sync guard: the automatic version of the SYNC_PAUSED emergency stop.
 *
 * Every account already has daily caps (limits.ts, vault.ts, shares.ts), so
 * one account can only cost so much. What those caps can't see is many
 * accounts at once: a run of throwaway trials, or a flood of sign-ups. Every
 * 10 minutes this looks at the whole server:
 *
 * - what everything metered has cost today (the cost meter, meter.ts;
 *   request_days.cost): an email at SYNC_ALERT_COST_USD. The pauses come in
 *   two stages, so nobody can switch Sync off for paying customers with
 *   accounts that cost nothing to make:
 *     1. what accounts WITHOUT a paid plan (free trials, lapsed accounts) cost
 *        together reaching SYNC_CEILING_COST_USD pauses those accounts and new
 *        sign-ups until midnight UTC; paid accounts keep syncing;
 *     2. what accounts WITH a paid plan cost together reaching
 *        SYNC_CEILING_PAID_COST_USD pauses everyone until midnight UTC (each
 *        of those took a real payment, so only real use or a bug gets there).
 *   Callers with no account (limits.ts UNAUTH, ANON), views of shared links
 *   (pub:) and the cron jobs count toward neither: anyone can send the first
 *   two, and each has its own cap. Anything past that is the kill switch's.
 *   This sees what request counts can't: one request can write a thousand rows;
 * - new accounts in the past hour past SYNC_PAUSE_NEW_ACCOUNTS: new sign-ups
 *   stop until midnight UTC (existing accounts still sign in);
 * - requests today (request_days, limits.ts): an email at SYNC_ALERT_REQUESTS
 *   for all accounts together; SYNC_CEILING_REQUESTS from accounts without a
 *   paid plan is stage 1 above, and from paid accounts stage 2;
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
import { ANON, CRON, UNAUTH } from "./limits";
import { toNano, toUsd } from "./meter";

const HOUR_MS = 3_600_000;
/** A plan past its period end still counts as paid this long, while Polar retries the renewal. */
const RENEWAL_GRACE_MS = 3 * 24 * HOUR_MS;
/** How long one isolate trusts its copy of the pause. */
const PAUSE_TTL_MS = 10_000;
const STATE = "sync_pause";
const SIGNUP_STATE = "signup_pause";

export interface SyncPause {
  by: "admin" | "ceiling";
  /**
   * Who it stops: "all" (every route SYNC_PAUSED stops answers 503), or
   * "untrusted" (the guard's first stage: accounts without a paid plan, and
   * new sign-ups). Pauses stored before stages count as "all".
   */
  scope: "all" | "untrusted";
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
    ceilingPaidCost: toNano(num(env.SYNC_CEILING_PAID_COST_USD, 6)),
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
      if (value) value.scope = value.scope === "untrusted" ? "untrusted" : "all";
    } catch {
      /* unreadable: treat as not paused */
    }
    cache = { at: now, value };
  }
  const p = cache.value;
  return p && (p.until === null || p.until > now) ? p : null;
}

/** Does the pause in force stop an account on this tier (limits.ts Tier)? */
export async function pausesAccount(env: Env, tier: "paid" | "trial" | "none", now = Date.now()): Promise<boolean> {
  const p = await currentSyncPause(env, now);
  return !!p && (p.scope === "all" || tier !== "paid");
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
  /** Of that, accounts with a paid plan (stage 2), and accounts without one (stage 1). */
  paidCostUsd: number;
  unpaidCostUsd: number;
  /** Callers with no account (UNAUTH and ANON): shown, never paused on. */
  noAccountCostUsd: number;
  requests: number;
  paidRequests: number;
  unpaidRequests: number;
  newAccounts: number;
  signIns: number;
  shareUploads: number;
}

/** A plan that still pays (billing.ts PAYING), allowing a few days for a renewal's webhook. */
const PAID_ROW = `EXISTS (SELECT 1 FROM subscriptions s WHERE s.user_id = r.user_id
  AND s.status IN ('active', 'trialing', 'past_due') AND (s.current_period_end IS NULL OR s.current_period_end > ?3))`;

async function figures(env: Env, now: number): Promise<SyncFigures> {
  const day = dayOf(now);
  const hourAgo = now - HOUR_MS;
  // Rows that are accounts: not the no-account, cron or shared-link-view rows.
  const account = `r.user_id NOT IN ('${ANON}', '${UNAUTH}', '${CRON}') AND r.user_id NOT LIKE 'pub:%'`;
  const row = await env.DB.prepare(
    `SELECT (SELECT coalesce(sum(n), 0) FROM request_days WHERE day = ?1) AS requests,
            (SELECT coalesce(sum(cost), 0) FROM request_days WHERE day = ?1) AS cost,
            (SELECT coalesce(sum(r.cost), 0) FROM request_days r WHERE r.day = ?1 AND ${account} AND ${PAID_ROW}) AS paidCost,
            (SELECT coalesce(sum(r.cost), 0) FROM request_days r WHERE r.day = ?1 AND ${account} AND NOT ${PAID_ROW}) AS unpaidCost,
            (SELECT coalesce(sum(r.n), 0) FROM request_days r WHERE r.day = ?1 AND ${account} AND ${PAID_ROW}) AS paidRequests,
            (SELECT coalesce(sum(r.n), 0) FROM request_days r WHERE r.day = ?1 AND ${account} AND NOT ${PAID_ROW}) AS unpaidRequests,
            (SELECT coalesce(sum(cost), 0) FROM request_days WHERE day = ?1 AND user_id IN ('${ANON}', '${UNAUTH}')) AS noAccountCost,
            (SELECT count(*) FROM users WHERE created_at > ?2) AS newAccounts,
            (SELECT count(*) FROM sign_ins WHERE created_at > ?2) AS signIns,
            (SELECT coalesce(sum(n), 0) FROM share_upload_days WHERE day = ?1) AS shareUploads`
  )
    .bind(day, hourAgo, now - RENEWAL_GRACE_MS)
    .first<{
      requests: number;
      cost: number;
      paidCost: number;
      unpaidCost: number;
      paidRequests: number;
      unpaidRequests: number;
      noAccountCost: number;
      newAccounts: number;
      signIns: number;
      shareUploads: number;
    }>();
  return {
    day,
    costUsd: toUsd(row?.cost ?? 0),
    paidCostUsd: toUsd(row?.paidCost ?? 0),
    unpaidCostUsd: toUsd(row?.unpaidCost ?? 0),
    noAccountCostUsd: toUsd(row?.noAccountCost ?? 0),
    requests: row?.requests ?? 0,
    paidRequests: row?.paidRequests ?? 0,
    unpaidRequests: row?.unpaidRequests ?? 0,
    newAccounts: row?.newAccounts ?? 0,
    signIns: row?.signIns ?? 0,
    shareUploads: row?.shareUploads ?? 0,
  };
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

  const usd = (x: number) => `$${toUsd(x).toFixed(2)}`;
  const top = `  wrangler d1 execute brewlm-sync --remote --command "SELECT r.user_id, r.cost, r.n, u.email FROM request_days r LEFT JOIN users u ON u.id = r.user_id WHERE r.day = '${f.day}' ORDER BY r.cost DESC LIMIT 20"`;
  const resume = `If this is real use, raise the ceiling and resume now:\n${pauseCmd(env, false)}`;

  // Stage 2 first: it stops everyone, and a later stage 1 mustn't replace it.
  const paidCost = toNano(f.paidCostUsd);
  const stage2 =
    paidCost >= l.ceilingPaidCost
      ? `${usd(paidCost)} spent today by accounts with a paid plan, over the ${usd(l.ceilingPaidCost)} ceiling (SYNC_CEILING_PAID_COST_USD)`
      : f.paidRequests >= l.ceilingRequests
        ? `${n(f.paidRequests)} requests today from accounts with a paid plan, over the ${n(l.ceilingRequests)} ceiling (SYNC_CEILING_REQUESTS)`
        : null;
  if (stage2 && (await claim(env, "paid ceiling", f.day, now))) {
    await setSyncPause(env, { by: "ceiling", scope: "all", reason: stage2, at: now, until: nextDay(now) }, now);
    out.paused = true;
    await mail(
      env,
      `BrewLM Sync paused for everyone: ${stage2.split(",")[0]}`,
      `${stage2}, so Sync, shared links, page fetches and new sign-ins are paused for everyone until midnight UTC. Each of these accounts took a real payment, so this is real growth or a bug in the app. Devices keep their libraries and retry on their own.\n\nWho cost the most today, in billionths of a dollar:\n${top}\n\n${resume}`
    );
    return out;
  }

  const unpaidCost = toNano(f.unpaidCostUsd);
  const stage1 =
    unpaidCost >= l.ceilingCost
      ? `${usd(unpaidCost)} spent today by accounts without a paid plan, over the ${usd(l.ceilingCost)} ceiling (SYNC_CEILING_COST_USD)`
      : f.unpaidRequests >= l.ceilingRequests
        ? `${n(f.unpaidRequests)} requests today from accounts without a paid plan, over the ${n(l.ceilingRequests)} ceiling (SYNC_CEILING_REQUESTS)`
        : null;
  if (stage1 && (await claim(env, "unpaid ceiling", f.day, now))) {
    if ((await currentSyncPause(env, now))?.scope !== "all") {
      await setSyncPause(env, { by: "ceiling", scope: "untrusted", reason: stage1, at: now, until: nextDay(now) }, now);
      if (!(await signupsPaused(env, now))) await setSignupPause(env, nextDay(now), now);
    }
    out.paused = true;
    await mail(
      env,
      `BrewLM Sync paused for trials and lapsed accounts: ${stage1.split(",")[0]}`,
      `${stage1}, so until midnight UTC Sync and page fetches are paused for accounts without a paid plan (free trials, lapsed plans), and new sign-ups are stopped. Paying customers keep syncing. Usually this is a run of throwaway accounts; it can also be a lot of real trials.\n\nWho cost the most today, in billionths of a dollar:\n${top}\n\n${resume}`
    );
  }

  const cost = toNano(f.costUsd);
  if (!out.paused && cost >= l.alertCost && (await claim(env, "cost", f.day, now))) {
    out.alerted.push("cost");
    await mail(
      env,
      `BrewLM Sync: ${usd(cost)} of Cloudflare usage today`,
      `Everything the cost meter saw today (UTC) adds up to about ${usd(cost)}, past the alert at ${usd(l.alertCost)} (SYNC_ALERT_COST_USD): ${usd(paidCost)} from paid accounts (everyone pauses at ${usd(l.ceilingPaidCost)}), ${usd(unpaidCost)} from trials and lapsed accounts (they pause at ${usd(l.ceilingCost)}), ${usd(toNano(f.noAccountCostUsd))} from callers with no account (never paused on: a flood of those is a job for a Cloudflare rate-limiting rule, and past $8 the kill switch).\n\nWho cost the most (__unauth__ and __anon__ = callers with no account, pub: = views of that account's shared links, __cron__ = the cron jobs):\n${top}\n\nTo pause it now:\n${pauseCmd(env, true)}`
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
  if (!out.paused && f.requests >= l.alertRequests && (await claim(env, "requests", f.day, now))) {
    out.alerted.push("requests");
    await mail(
      env,
      `BrewLM Sync: ${n(f.requests)} requests today`,
      `All accounts together have made about ${n(f.requests)} requests today (UTC), past the alert at ${n(l.alertRequests)} (SYNC_ALERT_REQUESTS): ${n(f.paidRequests)} from paid accounts, ${n(f.unpaidRequests)} from trials and lapsed accounts. Either group reaching ${n(l.ceilingRequests)} pauses that group.\n\nTo pause it now:\n${pauseCmd(env, true)}`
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
  await setSyncPause(env, body.paused ? { by: "admin", scope: "all", reason: reason || "paused by the admin", at: now, until: null } : null, now);
  if (env.SYNC_PAUSED && env.SYNC_PAUSED !== "0" && !body.paused)
    return json({ paused: true, note: "SYNC_PAUSED is still set; run `wrangler secret delete SYNC_PAUSED` to resume." });
  return json({ paused: body.paused });
}
