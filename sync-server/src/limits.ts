/**
 * Request limits per signed-in account.
 *
 * - Per minute: the ACCOUNT_RATE binding (wrangler.jsonc), for bursts.
 * - Per UTC day: DAILY_REQUESTS. Counting every request in D1 would cost a
 *   write each, so one request in SAMPLE adds SAMPLE to the day's count
 *   (request_days). Over the cap, this isolate remembers the account until
 *   the day ends; other isolates find out at their next sample.
 *
 * Real use stays far below the daily cap: four devices syncing every 30
 * seconds all day is about 12,000 requests. A first sync of a large library
 * takes a few tens of thousands more, so a new account's first week gets
 * NEW_ACCOUNT_FACTOR times the cap (uploads and lookups too, vault.ts). The
 * cap is there for scripts: one hitting it every day costs about $0.75 a month
 * in Cloudflare requests (Workers, Durable Object and R2 reads), against
 * $2.40 at the old 100,000.
 */

import { currentMeter, toNano } from "./meter";

export const DAILY_REQUESTS = 30_000;
/** How long an account counts as new, and how much more it may do meanwhile. */
export const NEW_ACCOUNT_DAYS = 7;
export const NEW_ACCOUNT_FACTOR = 2;

/**
 * The daily caps' multiplier for this account: NEW_ACCOUNT_FACTOR in its first
 * week, else 1. Never for a free trial (`trial`): trials cost nothing to make,
 * so each one's caps are what a run of throwaway accounts multiplies.
 */
/** A new account's cost budget multiplier for its first week, trial or paid: room for a first sync. */
export const FIRST_WEEK_COST_FACTOR = 3;
export const costFactor = (user: { created_at: number }, now = Date.now()): number =>
  now - user.created_at < NEW_ACCOUNT_DAYS * 86_400_000 ? FIRST_WEEK_COST_FACTOR : 1;

export const capFactor = (user: { created_at: number; trial?: boolean }, now = Date.now()): number =>
  !user.trial && now - user.created_at < NEW_ACCOUNT_DAYS * 86_400_000 ? NEW_ACCOUNT_FACTOR : 1;

/**
 * The network a request comes from, for per-address limits: an IPv4 address
 * as it is, an IPv6 address cut to its /64. One IPv6 customer usually holds a
 * whole /64 (18 quintillion addresses), so a limit per full address limits
 * nothing.
 */
export function ipKey(ip: string): string {
  if (!ip.includes(":")) return ip;
  const [head, tail = ""] = ip.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = ip.includes("::") && tail ? tail.split(":") : [];
  // An IPv4 tail (::ffff:1.2.3.4) is two groups; it only matters past the /64.
  const groups = ip.includes("::") ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right] : left;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "") || "0").join(":")}::/64`;
}
export const SAMPLE = 50;
/** Days of counts kept (the hourly cron deletes older ones). */
const KEEP_DAYS = 2;

export const SLOW_DOWN = "Too many requests. Wait a minute and try again.";
export const DAILY_LIMIT =
  "This account has made an unusually large number of requests today, so the server is pausing it until midnight UTC. If that's a mistake, write to contact@brewlm.com.";

const dayOf = (now: number) => new Date(now).toISOString().slice(0, 10);

/** Accounts over today's cap, as this isolate knows them. */
const over = new Map<string, string>();

/**
 * What each kind of caller may cost per UTC day, in nano-dollars (meter.ts),
 * and one request at most. The account's plan decides its day: "paid" for a
 * plan, "trial", or "none" (no plan: the library can still be downloaded).
 * Callers that don't know the plan get "paid", the most any account gets.
 * Any account's first week triples it (costFactor), for a first sync.
 *
 * A normal day costs well under a cent; a whole first sync of 20,000 records
 * and 3,000 files costs about $0.08. So the most one account can cost in a
 * month is about $4.40 on a paid plan ($0.10 a day, first week tripled), about
 * $1.75 for a whole trial, and $3 without a plan, whatever a bug or a script
 * makes it do: below what a paid plan earns.
 */
export type Tier = "paid" | "trial" | "none";

function usd(v: string | undefined, fallback: number): number {
  const x = Number(v);
  return toNano(v !== undefined && v !== "" && Number.isFinite(x) && x >= 0 ? x : fallback);
}

export function costBudgets(env: Env) {
  return {
    request: usd(env.COST_REQUEST_USD, 0.02),
    paid: usd(env.COST_DAY_PAID_USD, 0.1),
    trial: usd(env.COST_DAY_TRIAL_USD, 0.05),
    none: usd(env.COST_DAY_NONE_USD, 0.1),
    /** Everyone who views one account's shared links, together (charged to `pub:<owner>`). */
    share: usd(env.COST_DAY_SHARE_USD, 0.01),
    /**
     * Sign-in emails sent to everyone together (`__anon__`): only a request
     * that sends one is charged here, so traffic that sends none (wrong
     * tokens, made-up paths, sign-in polls) can't use it up.
     */
    anon: usd(env.COST_DAY_ANON_USD, 3),
    /** The cron jobs together (`__cron__`), and one run of one job at most. */
    cron: usd(env.COST_DAY_CRON_USD, 5),
    task: usd(env.COST_TASK_USD, 0.5),
  };
}

/** "0" records costs without refusing anything (to measure real use); anything else enforces. */
export const costEnforced = (env: Env) => String(env.COST_ENFORCE ?? "1") !== "0";

/** Rows of request_days that aren't accounts. */
export const ANON = "__anon__";
/**
 * Everything else from callers with no account (wrong or expired tokens,
 * made-up paths, sign-in polls and confirm pages). Recorded so the alert email
 * shows it, but it blocks nothing and the sync guard's pauses don't count it:
 * anyone can send it, so it mustn't be a way to switch BrewLM off.
 */
export const UNAUTH = "__unauth__";
export const CRON = "__cron__";
export const shareKey = (ownerId: string) => `pub:${ownerId}`;

/** How long an isolate trusts its copy of a day's spend (plus what it spent itself since). */
const SPENT_TTL_MS = 10_000;
const spentCache = new Map<string, { at: number; cost: number }>();
/** Tests: forget this isolate's copies of the day's spend. */
export const forgetSpentCache = () => spentCache.clear();

/** What `key` has cost today (nano-dollars), as far as this isolate knows. */
export async function spentToday(env: Env, key: string, now = Date.now()): Promise<number> {
  const id = `${key}:${dayOf(now)}`;
  const hit = spentCache.get(id);
  if (hit && Math.abs(now - hit.at) < SPENT_TTL_MS) return hit.cost;
  const row = await env.DB.prepare("SELECT cost FROM request_days WHERE user_id = ? AND day = ?")
    .bind(key, dayOf(now))
    .first<{ cost: number }>();
  if (spentCache.size > 10_000) spentCache.clear();
  spentCache.set(id, { at: now, cost: row?.cost ?? 0 });
  return row?.cost ?? 0;
}

/**
 * Charge this request to `key`, whose day may cost `dayBudget`: false (and
 * nothing charged) when the day is already spent. Otherwise the request's
 * meter stops at whatever is left of the day.
 */
export async function chargeTo(env: Env, key: string, dayBudget: number, now = Date.now()): Promise<boolean> {
  const m = currentMeter();
  if (!m) return true;
  const spent = await spentToday(env, key, now);
  const enforce = costEnforced(env);
  if (enforce && spent >= dayBudget) {
    console.warn(`cost: ${key} spent its day ($${(spent / 1e9).toFixed(4)} of $${(dayBudget / 1e9).toFixed(2)})`);
    return false;
  }
  m.account = key;
  if (enforce) m.limit = Math.min(m.limit, Math.max(0, dayBudget - spent));
  return true;
}

/**
 * After the request: add what it cost to `key`'s day. One request in many
 * writes, so the database isn't written for every cheap one: a request
 * costing less than FLUSH_UNIT is written as FLUSH_UNIT with the matching
 * chance (the day's total comes out the same on average). Uses the unmetered
 * database: this write is the meter's own.
 */
const FLUSH_UNIT = 50_000;
export async function recordSpend(rawDb: D1Database, key: string, nano: number, now = Date.now(), random = Math.random): Promise<void> {
  if (!(nano > 0)) return;
  const day = dayOf(now);
  const hit = spentCache.get(`${key}:${day}`);
  if (hit) hit.cost += nano;
  let add = Math.ceil(nano);
  if (add < FLUSH_UNIT) {
    if (random() * FLUSH_UNIT >= add) return;
    add = FLUSH_UNIT;
  }
  await rawDb
    .prepare(
      `INSERT INTO request_days (user_id, day, n, cost) VALUES (?, ?, 0, ?)
       ON CONFLICT (user_id, day) DO UPDATE SET cost = cost + excluded.cost`
    )
    .bind(key, day, add)
    .run();
}

/** null when the request may go ahead; otherwise the message for a 429. */
export async function overLimit(
  env: Env,
  /** The account, or just its id (no first-week allowance, the paid day). */
  user: string | { id: string; created_at: number; trial?: boolean; tier?: Tier },
  now = Date.now(),
  random = Math.random
): Promise<string | null> {
  const userId = typeof user === "string" ? user : user.id;
  const factor = typeof user === "string" ? 1 : capFactor(user, now);
  const cap = DAILY_REQUESTS * factor;
  const day = dayOf(now);
  if (over.get(userId) === day) return DAILY_LIMIT;
  if (!(await env.ACCOUNT_RATE.limit({ key: userId })).success) return SLOW_DOWN;
  const tier = (typeof user === "string" ? undefined : user.tier) ?? "paid";
  if (!(await chargeTo(env, userId, costBudgets(env)[tier] * (typeof user === "string" ? 1 : costFactor(user, now)), now))) return DAILY_LIMIT;
  if (random() * SAMPLE >= 1) return null;
  const row = await env.DB.prepare(
    `INSERT INTO request_days (user_id, day, n) VALUES (?, ?, ?)
     ON CONFLICT (user_id, day) DO UPDATE SET n = n + excluded.n RETURNING n`
  )
    .bind(userId, day, SAMPLE)
    .first<{ n: number }>();
  if (!row || row.n <= cap) return null;
  if (over.size > 10_000) over.clear();
  over.set(userId, day);
  console.warn(`limits: ${userId} passed ${cap} requests on ${day}`);
  return DAILY_LIMIT;
}

/** Hourly: forget old days' counts. */
export async function sweepRequestDays(env: Env, now = Date.now()): Promise<void> {
  await env.DB.prepare("DELETE FROM request_days WHERE day < ?").bind(dayOf(now - KEEP_DAYS * 86_400_000)).run();
}

/** Devices one account can have signed in at once (a person's own plus a few shared). */
export const MAX_DEVICES = 8;
