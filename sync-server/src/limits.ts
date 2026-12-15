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

export const DAILY_REQUESTS = 30_000;
/** How long an account counts as new, and how much more it may do meanwhile. */
export const NEW_ACCOUNT_DAYS = 7;
export const NEW_ACCOUNT_FACTOR = 2;

/**
 * The daily caps' multiplier for this account: NEW_ACCOUNT_FACTOR in its first
 * week, else 1. Never for a free trial (`trial`): trials cost nothing to make,
 * so each one's caps are what a run of throwaway accounts multiplies.
 */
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

/** null when the request may go ahead; otherwise the message for a 429. */
export async function overLimit(
  env: Env,
  /** The account, or just its id (no first-week allowance). */
  user: string | { id: string; created_at: number; trial?: boolean },
  now = Date.now(),
  random = Math.random
): Promise<string | null> {
  const userId = typeof user === "string" ? user : user.id;
  const cap = DAILY_REQUESTS * (typeof user === "string" ? 1 : capFactor(user, now));
  const day = dayOf(now);
  if (over.get(userId) === day) return DAILY_LIMIT;
  if (!(await env.ACCOUNT_RATE.limit({ key: userId })).success) return SLOW_DOWN;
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
