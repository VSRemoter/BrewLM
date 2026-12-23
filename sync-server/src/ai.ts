/**
 * BrewLM AI: AI Tall and AI Latte (pro, max) subscribers get a monthly AI allowance, spent through
 * an OpenRouter key this server creates for them (openrouter.ts).
 *
 *   GET  /v1/ai/config   → which model does each job (aiConfig.ts); public
 *   POST /v1/ai/openrouter/{chat/completions,audio/speech,audio/transcriptions,embeddings,images}
 *                        → OpenRouter's response, run on the account's key   (402 without an AI plan)
 *   GET  /v1/ai/usage    → { plan, trial, usedFraction, resetsAt, left: { chats, audioOverviews, … }, topupAdds }
 *
 * Rules (ai_accounts in D1, one row per account):
 * - A cycle is a month that starts on the account's own billing day (the
 *   anchor, its Polar renewal date), so a plan bought on the 28th gets a full
 *   month's allowance until the 28th of the next month, not a few days' worth.
 *   A yearly plan's allowance renews monthly on the same day. A mid-cycle plan
 *   change adds or removes the difference for the rest of the cycle — never
 *   below what's already spent. Coming back after the plan ended (a new
 *   payment) starts a fresh cycle on the new billing day.
 * - A renewal's cycle starts once the renewal is paid; until then the last
 *   cycle goes on with what it has left. While a payment has failed (past_due)
 *   AI waits, and the account carries on where it was when it's paid.
 * - Spending is tracked per account, not per key: a key revoked mid-month
 *   (plan lapsed, refund) carries what it spent, so a new key only gets what's
 *   left. Each key's OpenRouter limit = cap + top-ups − carried.
 * - Top-ups (Polar one-time orders, billing.ts) add to the cycle's allowance.
 *   The plan's allowance is spent first; unused top-up credit carries into
 *   the next month for as long as the plan lasts.
 * - A key lives for one cycle: the first request of a new cycle deletes it and
 *   the next AI request creates a fresh one.
 *   Keys also expire on OpenRouter a few days after their cycle, as a backstop.
 * - The slow start (AI_RAMP_* in aiConfig.ts): for the first week of an
 *   account's first paid plan, the plan's part of the allowance is held to a
 *   share of it (ramp_until); the rest unlocks after. Trials don't count.
 * - Each finished cycle's spend is kept (ai_spend) for refund quotes.
 * - The hourly cron (reconcileAll) grants new subscribers their allowance,
 *   revokes keys of lapsed plans, ends slow starts, and rolls cycles over.
 *
 * The key never leaves this server (OpenRouter's terms forbid reselling API
 * access): the app's requests come through the proxy, which allows only the
 * config's models and endpoints. It's stored encrypted (AI_KEY_SECRET) and
 * never logged.
 */
import { userForSession, type User } from "./auth";
import { AI_CONFIG, AI_ESTIMATES, AI_MONTHLY, AI_RAMP_DAYS, AI_RAMP_SHARE, AI_ROUTING, AI_TOPUP_CREDIT, AI_TRIAL } from "./aiConfig";
import { BLOCKED_MESSAGE, currentPause, isBlocked, PAUSED_MESSAGE } from "./aiGuard";
import { enter, estimateCost, leave, MAX_REPLY_TOKENS, sweepSlots } from "./aiSlots";
import { overLimit } from "./limits";
import { createKey, deleteKey, getKey, openKey, OpenRouterError, openRouterConfigured, sealKey, updateKey, usd } from "./openrouter";

const DAY = 86_400_000;
/** A renewal's webhook can lag the period end a little; AI stays on meanwhile. */
const PERIOD_GRACE_MS = DAY;
/**
 * A renewal's allowance waits for its payment, at most this long while the plan stays active: a
 * failed payment shows as past_due well before, so by then only its notice can be missing.
 */
const RENEWAL_WAIT_MS = 3 * DAY;
/** Keys expire on OpenRouter this long after their cycle ends (later than any renewal waits). */
const KEY_EXPIRY_SLACK_MS = RENEWAL_WAIT_MS + 2 * DAY;
const AI_STATUSES = ["active", "trialing"];
const CRON_BATCH = 50;
const RAMP_MS = AI_RAMP_DAYS * DAY;
/**
 * A first grant whose cycle began less than this long ago counts as a plan bought now and gets the
 * whole month (the hourly cron may grant it a while after checkout; month lengths differ by days).
 */
const FRESH_GRANT_MS = 3 * DAY;
/** Two billing days this close are the same one: short months move a renewal by up to three days. */
const SAME_DAY_MS = 4 * DAY;

export interface AiAccount {
  user_id: string;
  /** The cycle's start as an ISO date and time (UTC, to the minute): ai_spend's and ai_marks' key for it. */
  cycle: string;
  cycle_start: number;
  cycle_end: number;
  /** The billing day cycles are counted from (null on rows from before cycles followed it). */
  anchor: number | null;
  monthly: number;
  cap: number;
  topup: number;
  carried: number;
  key_hash: string | null;
  key_enc: string | null;
  key_created_at: number | null;
  /** The slow start: until then the plan's part of the allowance is held back (null = not slowed). */
  ramp_until: number | null;
  rev: number;
  updated_at: number;
}

/* --------------------------------- cycles --------------------------------- */

/** `ms` moved by `n` months, keeping its day and time; a day the month lacks becomes its last (Jan 31 → Feb 28). */
export function addMonthsClamped(ms: number, n: number): number {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + n;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return Date.UTC(y, m, Math.min(d.getUTCDate(), last), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds());
}

/** The monthly cycle counted from `anchor` (before or after it) that holds `now`. */
export function cycleAround(anchor: number, now: number): { start: number; end: number; label: string } {
  const a = new Date(anchor);
  const n = new Date(now);
  let k = (n.getUTCFullYear() - a.getUTCFullYear()) * 12 + (n.getUTCMonth() - a.getUTCMonth());
  while (addMonthsClamped(anchor, k) > now) k--;
  while (addMonthsClamped(anchor, k + 1) <= now) k++;
  const start = addMonthsClamped(anchor, k);
  return { start, end: addMonthsClamped(anchor, k + 1), label: new Date(start).toISOString().slice(0, 16) };
}

/** Share of the row's cycle still ahead, 0–1. */
export function restOfCycle(row: Pick<AiAccount, "cycle_start" | "cycle_end">, now: number): number {
  const length = row.cycle_end - row.cycle_start;
  return length > 0 ? Math.min(1, Math.max(0, (row.cycle_end - now) / length)) : 0;
}

const cycleFields = (c: { start: number; end: number; label: string }) => ({ cycle: c.label, cycle_start: c.start, cycle_end: c.end });

/* ------------------------------- allowance -------------------------------- */

/** What's known about a subscription's current period (subscription_billing; nulls = never told). */
export interface Renewal {
  started_at: number | null;
  period_start: number | null;
  paid_at: number | null;
}

/**
 * Is the subscription's current period paid for? Its first one always is
 * (Polar starts a subscription once it's paid). A renewal is once an order
 * dated in it is, or when it has been active for RENEWAL_WAIT_MS.
 */
export function renewalPaid(r: Renewal, now: number): boolean {
  if (r.period_start === null || (r.started_at !== null && r.period_start < r.started_at + DAY)) return true;
  return (r.paid_at !== null && r.paid_at >= r.period_start - 5 * 60_000) || now >= r.period_start + RENEWAL_WAIT_MS;
}

/**
 * The account's monthly AI allowance by its subscription right now (0 = none),
 * and when it first had a paid AI plan (null = never; users.ai_paid_since).
 */
export async function monthlyAllowance(
  env: Env,
  userId: string,
  now = Date.now()
): Promise<{
  monthly: number;
  plan: string | null;
  trial: boolean;
  paidSince: number | null;
  periodEnd: number | null;
  /** The last payment failed and Polar is retrying it: no AI (monthly 0) until it's paid. */
  pastDue: boolean;
  /** The current period is a renewal whose payment hasn't been confirmed yet. */
  renewing: boolean;
}> {
  const sub = await env.DB.prepare(
    `SELECT s.plan, s.status, s.current_period_end, u.ai_paid_since, b.started_at, b.period_start, b.paid_at
     FROM users u LEFT JOIN subscriptions s ON s.user_id = u.id
       LEFT JOIN subscription_billing b ON b.polar_subscription_id = s.polar_subscription_id WHERE u.id = ?`
  )
    .bind(userId)
    .first<{ plan: string | null; status: string | null; current_period_end: number | null; ai_paid_since: number | null } & Renewal>();
  const paidSince = sub?.ai_paid_since ?? null;
  const none = { monthly: 0, plan: null, trial: false, paidSince, periodEnd: null, pastDue: false, renewing: false };
  if (!sub?.plan || !sub.status || !(sub.plan in AI_MONTHLY)) return none;
  if (sub.status === "past_due") return { ...none, pastDue: true };
  if (!AI_STATUSES.includes(sub.status)) return none;
  if (sub.current_period_end !== null && sub.current_period_end + PERIOD_GRACE_MS < now) return none;
  const trial = sub.status === "trialing";
  return {
    ...none,
    monthly: trial ? AI_TRIAL : AI_MONTHLY[sub.plan],
    plan: sub.plan,
    trial,
    periodEnd: sub.current_period_end,
    renewing: !renewalPaid(sub, now),
  };
}

/** Notes the account's first paid AI plan (once). */
async function markPaid(env: Env, userId: string, now: number): Promise<void> {
  await env.DB.prepare("UPDATE users SET ai_paid_since = ? WHERE id = ? AND ai_paid_since IS NULL").bind(now, userId).run();
}

async function load(env: Env, userId: string): Promise<AiAccount | null> {
  return env.DB.prepare("SELECT * FROM ai_accounts WHERE user_id = ?").bind(userId).first<AiAccount>();
}

/** Writes `fields` if nobody else wrote the row since `rev` was read. */
async function save(env: Env, row: AiAccount, fields: Partial<Omit<AiAccount, "user_id" | "rev">>, now: number): Promise<boolean> {
  const cols = Object.keys(fields);
  const res = await env.DB.prepare(
    `UPDATE ai_accounts SET ${cols.map((c) => `${c} = ?`).join(", ")}, rev = rev + 1, updated_at = ?
     WHERE user_id = ? AND rev = ?`
  )
    .bind(...cols.map((c) => fields[c as keyof typeof fields] ?? null), now, row.user_id, row.rev)
    .run();
  return res.meta.changes === 1;
}

/** What the plan's part of the allowance is held to during the slow start. */
export const rampAmount = (monthly: number) => usd(Math.max(monthly * AI_RAMP_SHARE, Math.min(monthly, AI_TRIAL)));

type Limits = Pick<AiAccount, "cap" | "topup" | "carried" | "monthly" | "ramp_until">;

/** The plan's part of this cycle's allowance as it stands now (held back during the slow start). */
export const planPart = (row: Pick<AiAccount, "cap" | "monthly" | "ramp_until">) =>
  row.ramp_until !== null ? Math.min(row.cap, rampAmount(row.monthly)) : row.cap;

/** OpenRouter's limit for the account's key: what's left of this cycle's allowance. */
const keyLimit = (row: Limits) => usd(Math.max(0, planPart(row) + row.topup - row.carried));

/**
 * Brings the account's row (and its key's limit) in line with its plan and
 * its current cycle. Returns the row, or null when the account has no AI and
 * nothing left to track.
 */
export async function reconcile(env: Env, userId: string, now = Date.now()): Promise<AiAccount | null> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const { monthly, trial, paidSince, periodEnd, pastDue, renewing } = await monthlyAllowance(env, userId, now);
    const row = await load(env, userId);
    if (pastDue) {
      // Nothing changes until the payment goes through or the plan ends. The key goes, its spending counted.
      if (!row) return null;
      if (row.key_hash && !(await retireKey(env, row, now))) continue;
      return { ...((await load(env, userId)) ?? row), monthly: 0 };
    }
    // The account's first paid plan starts slow; a slow start ends by itself.
    const firstPaid = monthly > 0 && !trial && paidSince === null;
    const ramp = (current: number | null) => (firstPaid ? now + RAMP_MS : current !== null && current > now ? current : null);
    // Cycles follow the subscription's renewal date (Polar's current_period_end).
    const billingDay = periodEnd ?? now;

    if (!row) {
      if (monthly <= 0) return null;
      // First grant: a whole cycle from the billing day (the slow start holds back most of it at first).
      // A plan bought now starts its cycle now. One that began well before (Sync moved up to an AI
      // plan mid-period, paying only the prorated difference) gets the part of the cycle that's left,
      // as later plan changes do; otherwise a switch the day before renewal would buy a whole month.
      const c = cycleAround(billingDay, now);
      const cap = now - c.start > FRESH_GRANT_MS ? usd(monthly * restOfCycle({ cycle_start: c.start, cycle_end: c.end }, now)) : usd(monthly);
      const ins = await env.DB.prepare(
        `INSERT OR IGNORE INTO ai_accounts (user_id, cycle, cycle_start, cycle_end, anchor, monthly, cap, ramp_until, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(userId, c.label, c.start, c.end, billingDay, monthly, cap, ramp(null), now)
        .run();
      if (ins.meta.changes === 1) {
        if (firstPaid) await markPaid(env, userId, now);
        return load(env, userId);
      }
      continue; // someone else created it first
    }

    // The renewal isn't through yet: the finished cycle's leftover lasts until it is.
    if (now >= row.cycle_end && monthly > 0 && ((periodEnd !== null && periodEnd <= now) || renewing)) return row;

    // Back after the plan ended, on another billing month: a fresh cycle on the
    // new billing day. Back within the same one (a switch away and back)
    // carries on with this cycle and what it already spent.
    const billed = cycleAround(billingDay, now);
    const restarted = row.monthly <= 0 && monthly > 0 && (row.anchor === null || Math.abs(billed.start - row.cycle_start) > DAY);
    if (now >= row.cycle_end || restarted) {
      // A new cycle: the old key retires with its cycle, and spending starts
      // over. Unused top-up credit (spent after the allowance) carries over.
      let spent = row.carried;
      if (row.key_hash) {
        spent += (await getKey(env, row.key_hash))?.usage ?? 0;
      }
      // Once the row no longer names it: a write that loses a race reads the spending again.
      const dropKey = async () => {
        if (row.key_hash) await deleteKey(env, row.key_hash);
      };
      // The finished cycle, for refund quotes (the plan's allowance is spent before top-ups).
      await env.DB.prepare("INSERT OR REPLACE INTO ai_spend (user_id, cycle, plan_spent, spent, ends_at) VALUES (?, ?, ?, ?, ?)")
        .bind(userId, row.cycle, usd(Math.min(spent, row.cap)), usd(spent), Math.min(now, row.cycle_end))
        .run();
      if (monthly <= 0) {
        const del = await env.DB.prepare("DELETE FROM ai_accounts WHERE user_id = ? AND rev = ?").bind(userId, row.rev).run();
        if (del.meta.changes === 1) {
          await dropKey();
          return null;
        }
        continue;
      }
      const topup = usd(Math.max(0, row.topup - Math.max(0, spent - row.cap)));
      // The next cycle of the same billing day is a whole one. Otherwise (AI is back after a break, or
      // the billing day moved) it follows the new day, and only what's left of it is granted if it
      // began a while ago, as for a first grant.
      const usual = row.anchor === null ? null : cycleAround(row.anchor, now);
      const same = usual !== null && row.monthly > 0 && Math.abs(usual.start - billed.start) <= SAME_DAY_MS;
      const cycle = same ? usual : billed;
      const whole = same || now - billed.start <= FRESH_GRANT_MS;
      const fresh = {
        ...cycleFields(cycle),
        anchor: same ? row.anchor : billingDay,
        monthly,
        cap: whole ? monthly : usd(monthly * restOfCycle({ cycle_start: cycle.start, cycle_end: cycle.end }, now)),
        topup,
        carried: 0,
        key_hash: null,
        key_enc: null,
        key_created_at: null,
        ramp_until: ramp(row.ramp_until),
      };
      if (await save(env, row, fresh, now)) {
        await dropKey();
        if (firstPaid) await markPaid(env, userId, now);
        return load(env, userId);
      }
      continue;
    }

    const rampUntil = ramp(row.ramp_until);
    if (monthly === row.monthly) {
      if (rampUntil === row.ramp_until) return row;
      // A slow start began or ended: the key's limit follows.
      if (!(await save(env, row, { ramp_until: rampUntil }, now))) continue;
      if (firstPaid) await markPaid(env, userId, now);
      if (row.key_hash) await updateKey(env, row.key_hash, { limit: keyLimit({ ...row, ramp_until: rampUntil }) });
      return load(env, userId);
    }

    // The plan changed this cycle: add or remove the difference for the rest of it.
    const lowering = monthly < row.monthly;
    let carried = row.carried;
    let spent = carried;
    let key: Pick<AiAccount, "key_hash" | "key_enc" | "key_created_at"> = {
      key_hash: row.key_hash,
      key_enc: row.key_enc,
      key_created_at: row.key_created_at,
    };
    if (row.key_hash && lowering) {
      if (monthly <= 0) {
        // No more AI: stop the key first so the usage read is final, then delete it.
        await updateKey(env, row.key_hash, { disabled: true }).catch(() => {});
        carried += (await getKey(env, row.key_hash))?.usage ?? 0;
        spent = carried;
        key = { key_hash: null, key_enc: null, key_created_at: null };
      } else {
        spent += (await getKey(env, row.key_hash))?.usage ?? 0;
      }
    }
    let cap = row.cap + (monthly - row.monthly) * restOfCycle(row, now);
    if (lowering) cap = Math.max(cap, Math.min(row.cap, spent));
    // Back within the same period: never more than a whole month, or than it had.
    if (row.monthly <= 0) cap = Math.min(cap, Math.max(row.cap, monthly));
    const next = { monthly, cap: usd(cap), carried: usd(carried), ...key, ramp_until: rampUntil };
    if (!(await save(env, row, next, now))) continue;
    if (firstPaid) await markPaid(env, userId, now);
    if (row.key_hash && !next.key_hash) await deleteKey(env, row.key_hash);
    if (next.key_hash) await updateKey(env, next.key_hash, { limit: keyLimit({ ...row, ...next }) });
    return load(env, userId);
  }
  throw new Error("ai account busy");
}

/* -------------------------------- top-ups --------------------------------- */

/** What the account has spent this cycle: earlier keys plus the current one. */
async function spentThisCycle(env: Env, row: AiAccount): Promise<number> {
  return row.carried + (row.key_hash ? ((await getKey(env, row.key_hash))?.usage ?? 0) : 0);
}

/**
 * Dollars of the plan's own allowance (not top-ups) spent in the cycles that
 * ran at or after `since`, for refund quotes. Whole cycles: a payment made
 * mid-cycle counts that cycle's spending from its start.
 */
export async function planSpentSince(env: Env, userId: string, since: number, _now = Date.now()): Promise<number> {
  const past = await env.DB.prepare("SELECT coalesce(sum(plan_spent), 0) AS s FROM ai_spend WHERE user_id = ? AND ends_at > ?")
    .bind(userId, since)
    .first<{ s: number }>();
  const row = await load(env, userId);
  const current = row && row.cycle_end > since ? Math.min(await spentThisCycle(env, row), row.cap) : 0;
  return usd((past?.s ?? 0) + current);
}

/**
 * Adds a paid top-up order's credit, once per order (Polar may deliver the
 * same order in several events). An account without an AI plan keeps the
 * record but gets nothing; checkout only sells top-ups to Pro and Max.
 */
export async function applyTopup(env: Env, userId: string, orderId: string, credit: number, netAmount: number, now = Date.now()): Promise<void> {
  const ins = await env.DB.prepare(
    "INSERT OR IGNORE INTO ai_topups (order_id, user_id, credit, net_amount, created_at) VALUES (?, ?, ?, ?, ?)"
  )
    .bind(orderId, userId, credit, netAmount, now)
    .run();
  if (ins.meta.changes === 0) return;
  try {
    await adjustTopup(env, userId, () => credit, now);
  } catch (e) {
    // Let Polar's retry apply it again.
    await env.DB.prepare("DELETE FROM ai_topups WHERE order_id = ?").bind(orderId).run();
    throw e;
  }
}

/** Dollars of top-up credit the account hasn't used (the plan's allowance is spent first). */
export async function topupLeft(env: Env, userId: string): Promise<number> {
  const row = await load(env, userId);
  if (!row || row.topup <= 0) return 0;
  return usd(Math.min(row.topup, Math.max(0, row.cap + row.topup - (await spentThisCycle(env, row)))));
}

/** A (partial) refund of a top-up order takes back its share — never below what's already spent. */
export async function refundTopup(env: Env, userId: string, orderId: string, refundedAmount: number, now = Date.now()): Promise<void> {
  const t = await env.DB.prepare("SELECT credit, net_amount, refunded_amount FROM ai_topups WHERE order_id = ? AND user_id = ?")
    .bind(orderId, userId)
    .first<{ credit: number; net_amount: number; refunded_amount: number }>();
  if (!t || refundedAmount <= t.refunded_amount) return;
  const share = t.net_amount > 0 ? Math.min(1, (refundedAmount - t.refunded_amount) / t.net_amount) : 1;
  const res = await env.DB.prepare("UPDATE ai_topups SET refunded_amount = ? WHERE order_id = ? AND refunded_amount = ?")
    .bind(refundedAmount, orderId, t.refunded_amount)
    .run();
  if (res.meta.changes === 0) return; // another delivery of the same refund
  await adjustTopup(env, userId, (row, spent) => -Math.min(t.credit * share, Math.max(0, row.cap + row.topup - spent)), now);
}

/**
 * A refunded Pro or Max order: the refunded share of what's left of this
 * month's plan allowance goes (all of it for a full refund), once per order.
 * Top-up credit stays; ending the plan itself is Polar's subscription event.
 */
export async function refundPlanOrder(env: Env, userId: string, orderId: string, netAmount: number, refundedAmount: number, now = Date.now()): Promise<void> {
  if (refundedAmount <= 0) return;
  const prev = await env.DB.prepare("SELECT refunded_amount FROM ai_plan_refunds WHERE order_id = ?").bind(orderId).first<{ refunded_amount: number }>();
  const before = prev?.refunded_amount ?? 0;
  if (refundedAmount <= before) return;
  // Claim this refund's increase (another delivery of it changes nothing).
  const res = await env.DB.prepare(
    `INSERT INTO ai_plan_refunds (order_id, user_id, refunded_amount, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (order_id) DO UPDATE SET refunded_amount = excluded.refunded_amount WHERE ai_plan_refunds.refunded_amount = ?`
  )
    .bind(orderId, userId, refundedAmount, now, before)
    .run();
  if (res.meta.changes === 0) return;
  // This refund's share of the payment not refunded yet: a half refund then
  // the other half takes half of what's left, then all of the rest.
  const unrefunded = netAmount - before;
  const share = unrefunded > 0 ? Math.min(1, (refundedAmount - before) / unrefunded) : 1;
  for (let attempt = 0; attempt < 4; attempt++) {
    const row = await reconcile(env, userId, now);
    if (!row) return;
    const spent = await spentThisCycle(env, row);
    // The plan's allowance is spent before top-ups.
    const planLeft = Math.max(0, row.cap - Math.min(spent, row.cap));
    const cap = usd(row.cap - share * planLeft);
    if (!(await save(env, row, { cap }, now))) continue;
    if (row.key_hash) await updateKey(env, row.key_hash, { limit: keyLimit({ ...row, cap }) });
    return;
  }
  throw new Error("ai account busy");
}

/** Changes the cycle's top-up by `delta(row, spent)` and the key's limit with it. */
async function adjustTopup(env: Env, userId: string, delta: (row: AiAccount, spent: number) => number, now: number): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const row = await reconcile(env, userId, now);
    if (!row) return;
    const spent = await spentThisCycle(env, row);
    const topup = usd(Math.max(0, row.topup + delta(row, spent)));
    if (!(await save(env, row, { topup }, now))) continue;
    if (row.key_hash) await updateKey(env, row.key_hash, { limit: keyLimit({ ...row, topup }) });
    return;
  }
  throw new Error("ai account busy");
}

/* --------------------------------- routes --------------------------------- */

const json = (body: unknown, status = 200, cache = "no-store") =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": cache, "x-content-type-options": "nosniff" },
  });
const fail = (status: number, error: string) => json({ error }, status);

const NO_AI = "BrewLM AI comes with the AI Tall and AI Latte plans. Choose one in Settings → Sync, or add your own API key.";
const UNAVAILABLE = "BrewLM AI isn't available right now. Try again in a minute, or use your own API key.";

/**
 * The account's OpenRouter key, created on first use each month. It never
 * leaves this server: OpenRouter's terms don't allow handing out API access,
 * so the app sends its AI requests through proxy() instead.
 */
async function accountKey(env: Env, userId: string, now = Date.now()): Promise<{ key: string; row: AiAccount } | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = await reconcile(env, userId, now);
    if (!row || row.monthly <= 0) return null;
    if (row.key_enc) return { key: await openKey(env, row.key_enc), row };

    const created = await createKey(env, {
      name: `brewlm:${userId}`,
      limit: keyLimit(row),
      expiresAt: new Date(row.cycle_end + KEY_EXPIRY_SLACK_MS),
    });
    const sealed = await sealKey(env, created.key);
    const res = await env.DB.prepare(
      `UPDATE ai_accounts SET key_hash = ?, key_enc = ?, key_created_at = ?, rev = rev + 1, updated_at = ?
       WHERE user_id = ? AND rev = ? AND key_hash IS NULL`
    )
      .bind(created.info.hash, sealed, now, now, userId, row.rev)
      .run();
    if (res.meta.changes === 1) return { key: created.key, row: (await load(env, userId))! };
    // Another request got there first (or the row changed): drop ours, use theirs.
    await deleteKey(env, created.info.hash);
  }
  throw new Error("ai account busy");
}

/** Drops the account's key, keeping what it spent. False if the row changed meanwhile. */
async function retireKey(env: Env, row: AiAccount, now = Date.now()): Promise<boolean> {
  if (!row.key_hash) return true;
  // Stopped first, so the usage read is final.
  await updateKey(env, row.key_hash, { disabled: true }).catch(() => {});
  const spent = (await getKey(env, row.key_hash))?.usage ?? 0;
  // Written before the key goes, so its spending is never lost or counted twice.
  if (!(await save(env, row, { carried: usd(row.carried + spent), key_hash: null, key_enc: null, key_created_at: null }, now))) return false;
  await deleteKey(env, row.key_hash);
  return true;
}

/* ---------------------------------- proxy --------------------------------- */

/** The OpenRouter endpoints BrewLM's features use; nothing else is forwarded. */
const PROXIED = new Set(["chat/completions", "audio/speech", "audio/transcriptions", "embeddings", "images"]);
/** Transcription sends up to 25 MB of audio as base64 inside the JSON. */
const MAX_PROXY_BODY = 40 * 1024 * 1024;
/** Variants of an allowed model that OpenRouter serves the same way (web search). */
const MODEL_SUFFIXES = [":online"];

/** Every model the config uses (any id with a "/"; voices have none): subscribers can run these and only these. */
export const ALLOWED_MODELS: ReadonlySet<string> = (() => {
  const out = new Set<string>();
  const walk = (v: unknown): void => {
    if (typeof v === "string") {
      if (v.includes("/")) out.add(v);
    } else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(AI_CONFIG.tiers);
  walk(AI_CONFIG.roles);
  return out;
})();

/** A chat model BrewLM AI no longer offers → its tier's current model (AI_CONFIG.retired); anything else as it is. */
function currentModel(model: unknown): unknown {
  if (typeof model !== "string") return model;
  const suffix = MODEL_SUFFIXES.find((s) => model.endsWith(s)) ?? "";
  const tier = new Map<string, keyof typeof AI_CONFIG.tiers>(Object.entries(AI_CONFIG.retired)).get(model.slice(0, model.length - suffix.length));
  return tier ? AI_CONFIG.tiers[tier].model + suffix : model;
}

export function modelAllowed(model: unknown): boolean {
  if (typeof model !== "string") return false;
  const suffix = MODEL_SUFFIXES.find((s) => model.endsWith(s));
  return ALLOWED_MODELS.has(suffix ? model.slice(0, -suffix.length) : model);
}

/** A model id without its variant (":online"). */
function baseModel(model: string): string {
  const suffix = MODEL_SUFFIXES.find((s) => model.endsWith(s));
  return suffix ? model.slice(0, -suffix.length) : model;
}

/** Whether a chat request carries a recording (apps up to 5.11 transcribe with a chat model). */
const hasAudio = (body: Record<string, unknown>) =>
  Array.isArray(body.messages) &&
  body.messages.some((m: { content?: unknown } | null) => Array.isArray(m?.content) && m.content.some((p: { type?: unknown } | null) => p?.type === "input_audio"));

/**
 * Who serves a chat request, and which search engine it uses, where the app
 * didn't say (AI_ROUTING): the cheapest provider that's up, or the one the
 * config puts first with the cheapest as backup.
 */
function routeChat(body: Record<string, unknown>): void {
  const model = String(body.model);
  const route = AI_ROUTING.models[baseModel(model)];
  if (body.provider === undefined) {
    body.provider = { ...(route?.order ? { order: route.order } : {}), sort: "price" };
    // ":floor" also lets OpenRouter's flex endpoints compete on price; it can't join another variant,
    // and recordings (never tried on flex) stay on the normal service.
    if (route?.floor && model === baseModel(model) && !hasAudio(body)) body.model = `${model}:floor`;
  }
  if (Array.isArray(body.plugins))
    body.plugins = body.plugins.map((p: unknown) =>
      p && typeof p === "object" && (p as { id?: unknown }).id === "web" && (p as { engine?: unknown }).engine === undefined ? { ...p, ...AI_ROUTING.web } : p
    );
}

/** The thinking level the config sets for a tier's model, if any (used only when the app sends none). */
function defaultEffort(model: unknown): string | undefined {
  if (typeof model !== "string") return undefined;
  const id = baseModel(model);
  const tiers: { model: string; effort?: string }[] = Object.values(AI_CONFIG.tiers);
  return tiers.find((t) => t.model === id)?.effort;
}

/** Errors in OpenRouter's shape ({ error: { message, code } }), which the app already reads. */
const orFail = (status: number, message: string) =>
  new Response(JSON.stringify({ error: { message, code: status } }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });

/**
 * What a request asks for beyond what BrewLM sends, or null when it's fine.
 * OpenRouter's own tools and add-ons (PDF reading, other models as helpers,
 * hosted shells…) are billed apart, some by the page, so only web search and
 * the app's own functions go through.
 */
function refuseExtras(endpoint: string, body: Record<string, unknown>): string | null {
  if (body.models !== undefined && !Array.isArray(body.models)) return "models must be a list";
  if (body.preset !== undefined) return "presets aren't available";
  if (endpoint === "audio/speech" && String(body.input ?? "").length > MAX_SPEECH_CHARS) return "that text is too long to speak at once";
  if (endpoint === "images" && Number(body.n ?? 1) > MAX_PICTURES) return "that's too many pictures at once";
  if (endpoint !== "chat/completions") return null;
  const list = (v: unknown): Record<string, unknown>[] | null =>
    v === undefined || v === null ? [] : Array.isArray(v) && v.every((x) => x && typeof x === "object") ? v : null;
  if (!list(body.plugins)?.every((p) => p.id === "web" && Number(p.max_results ?? 5) <= MAX_WEB_RESULTS)) return "that plugin isn't available";
  if (!list(body.tools)?.every((t) => t.type === "function")) return "that tool isn't available";
  const messages = list(body.messages);
  const parts = messages?.flatMap((m) => (Array.isArray(m.content) ? m.content : []));
  if (!messages || !parts?.every((p) => CONTENT_PARTS.has((p as { type?: string } | null)?.type ?? ""))) return "that kind of attachment isn't available";
  return null;
}
const MAX_SPEECH_CHARS = 20_000;
const MAX_PICTURES = 4;
const MAX_WEB_RESULTS = 20;
/** What a message can hold; files (PDFs) are read by the app itself. */
const CONTENT_PARTS = new Set(["text", "image_url", "input_audio", "refusal", "reasoning"]);
const TOO_MANY = "Too many BrewLM AI requests at once. Wait for some to finish and try again.";

const resetDate = (at: number) => new Date(at).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });

const PAYMENT_FAILED = "Your last plan payment didn't go through, so BrewLM AI is waiting for it. Update your card in Settings → Sync → Manage billing.";
const RENEWING = "You've used this month's BrewLM AI. It refills as soon as your renewal payment goes through, usually within the hour.";

const LIMIT_REACHED = (refillsAt: number) =>
  `You've used this month's BrewLM AI. It refills on ${resetDate(refillsAt)}, or add a top-up in Settings → Sync to keep going now.`;

const RAMP_REACHED = (until: number) =>
  `New plans start with part of the month's BrewLM AI in their first week. The rest unlocks on ${new Date(until).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" })}.`;

/** "You've used it" for this account: the slow start's or the month's. */
const reached = (row: AiAccount, now: number) =>
  row.ramp_until !== null && row.ramp_until > now ? RAMP_REACHED(row.ramp_until) : row.cycle_end <= now ? RENEWING : LIMIT_REACHED(row.cycle_end);

/**
 * An error from OpenRouter, retold for the app. Its own messages can name the
 * key's dashboard page and dollar amounts, so they never pass through as-is:
 * the account's limit becomes "you've used this month's BrewLM AI" (OpenRouter
 * answers 403, scope key_limit), BrewLM's own credit running out (402) a
 * plain "unavailable", and anything else its message alone, links dropped.
 */
async function upstreamError(env: Env, res: Response, row: AiAccount, now: number): Promise<Response> {
  const raw = await res.text().catch(() => "");
  let err: { message?: unknown; metadata?: { scope?: unknown; limit_source?: unknown } } = {};
  try {
    err = (JSON.parse(raw) as { error?: typeof err }).error ?? {};
  } catch {
    /* not JSON */
  }
  const message = typeof err.message === "string" ? err.message : "";
  const keyLimit =
    err.metadata?.scope === "key_limit" || err.metadata?.limit_source === "openrouter_key_limit" || /key limit exceeded/i.test(message);
  if (keyLimit) return orFail(402, reached(row, now));
  // BrewLM's own spending cap on OpenRouter (a guardrail's budget, for every key at once):
  // not the subscriber's doing, so the same "unavailable" as BrewLM running out of credit.
  const source = `${err.metadata?.limit_source ?? ""} ${err.metadata?.scope ?? ""}`;
  if (/guardrail|budget|workspace|member/i.test(source) || /guardrail|budget/i.test(message)) {
    console.error(`ai proxy: OpenRouter's budget limit refused a request (${source.trim() || message.slice(0, 120)})`);
    return orFail(503, UNAVAILABLE);
  }
  if (res.status === 402) {
    // Usually BrewLM's OpenRouter credit, but check the key in case a limit shows up this way.
    const info = row.key_hash ? await getKey(env, row.key_hash).catch(() => null) : null;
    if (info && info.limit !== null && info.usage >= info.limit - 0.0001) return orFail(402, reached(row, now));
    console.error("ai proxy: OpenRouter refused for credit while the key has room; top up the OpenRouter account");
    return orFail(503, UNAVAILABLE);
  }
  const clean = message
    .replace(/https?:\/\/openrouter\.ai\/\S*/gi, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500);
  return orFail(res.status, clean || `The AI service said HTTP ${res.status}. Try again in a moment.`);
}

/**
 * OpenRouter holds back credit for every request in progress, across all of
 * BrewLM's keys, and refuses more (402) once a share of the account's balance
 * is held. Speech holds far more than it costs (a $4 balance allowed two lines
 * at once, 2026-12-14). Requests finish in seconds, so wait and ask again; a
 * bigger balance is the real fix.
 */
const BUSY_WAITS_MS = [1000, 2000, 4000, 6000];
async function isBusy(res: Response): Promise<boolean> {
  return (await res.clone().text().catch(() => "")).includes("in_flight_budget_exhausted");
}

/**
 * POST /v1/ai/openrouter/<endpoint>: forwards one of BrewLM's AI requests to
 * OpenRouter with the account's key, for a model the config allows. The
 * request is OpenRouter's own format, so the app only swaps the base URL and
 * sends its BrewLM session in place of a key. Streams pass straight through.
 */
/** Is a plan refunded but not ended yet (refunds.ts)? AI waits meanwhile. */
async function refundUnderway(env: Env, userId: string): Promise<boolean> {
  return !!(await env.DB.prepare(
    "SELECT 1 AS b FROM first_refunds WHERE user_id = ? AND refunded_at IS NOT NULL AND ended_at IS NULL"
  )
    .bind(userId)
    .first());
}

async function proxy(req: Request, env: Env, user: User, endpoint: string, ctx?: ExecutionContext, now = Date.now()): Promise<Response> {
  if (!PROXIED.has(endpoint)) return orFail(404, "BrewLM AI doesn't offer that.");
  if (Number(req.headers.get("content-length") ?? 0) > MAX_PROXY_BODY) return orFail(413, "That request is too large.");
  const raw = await req.text();
  if (raw.length > MAX_PROXY_BODY) return orFail(413, "That request is too large.");
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
  } catch {
    return orFail(400, "The request isn't valid JSON.");
  }
  if (endpoint === "chat/completions") {
    body.model = currentModel(body.model);
    if (Array.isArray(body.models)) body.models = body.models.map(currentModel);
  }
  if (!modelAllowed(body.model)) return orFail(403, `BrewLM AI doesn't run ${typeof body.model === "string" ? body.model : "that model"}. Pick a model in Settings → AI Model, or use your own API key.`);
  // Fallback lists would let a request reach other models.
  if (Array.isArray(body.models) && !body.models.every(modelAllowed)) return orFail(403, "BrewLM AI doesn't run one of those models.");
  const extra = refuseExtras(endpoint, body);
  if (extra) return orFail(400, `BrewLM AI can't run this request: ${extra}.`);
  for (const k of ["max_tokens", "max_completion_tokens"]) if (Number(body[k]) > MAX_REPLY_TOKENS) body[k] = MAX_REPLY_TOKENS;
  // The kill switch, and accounts BrewLM AI is turned off for (aiGuard.ts).
  if (await currentPause(env, now)) return orFail(503, PAUSED_MESSAGE);
  if (await isBlocked(env, user.id)) return orFail(403, BLOCKED_MESSAGE);
  if (await refundUnderway(env, user.id)) return orFail(403, "BrewLM AI is off on this account while your plan is being refunded.");
  // OpenRouter's per-user id, for its abuse checks; the account id is opaque.
  if (endpoint === "chat/completions" || endpoint === "audio/transcriptions") body.user = user.id;
  // Who serves it, and the search engine (the config's prices assume both);
  // OpenRouter falls back to the next provider if one fails.
  if (endpoint === "chat/completions") routeChat(body);
  // Thinking effort on Auto: the tier's own level, where the config sets one.
  if (endpoint === "chat/completions" && body.reasoning === undefined) {
    const effort = defaultEffort(body.model);
    if (effort) body.reasoning = { effort };
  }
  // Speech to text takes no sort, so the cheapest provider is named first (the others still back it up).
  if (endpoint === "audio/transcriptions" && body.provider === undefined && body.model === AI_CONFIG.roles.stt.model)
    body.provider = { order: [...AI_CONFIG.roles.stt.providers] };
  const cost = estimateCost(endpoint, body);
  const payload = JSON.stringify(body);

  // A place among the account's requests in progress (aiSlots.ts), waiting a little for one.
  const first = await accountKey(env, user.id, now);
  if (!first) return orFail(402, (await monthlyAllowance(env, user.id, now)).pastDue ? PAYMENT_FAILED : NO_AI);
  const left = async () => planPart(first.row) + first.row.topup - (await spentThisCycle(env, first.row));
  let slot = await enter(env, user.id, cost, left);
  for (const wait of SLOT_WAITS_MS) {
    if (slot || req.signal.aborted) break;
    await scheduler.wait(wait);
    slot = await enter(env, user.id, cost, left);
  }
  if (!slot) return orFail(429, TOO_MANY);
  const held = slot;
  let streaming = false;
  try {
    const res = await send(req, env, user, endpoint, payload, now);
    if (!res.ok || !res.body) return res;
    // The place is kept until the last byte. pipeTo fails when the app hangs up.
    const { readable, writable } = new IdentityTransformStream();
    const done = res.body.pipeTo(writable).then(
      () => leave(env, held),
      () => leave(env, held, true)
    );
    streaming = true;
    ctx?.waitUntil(done);
    return new Response(readable, res);
  } finally {
    if (!streaming) await leave(env, held, req.signal.aborted);
  }
}
const SLOT_WAITS_MS = [500, 1000, 2000, 4000, 6000];

/** Sends the finished request to OpenRouter on the account's key, retrying what's worth retrying. */
async function send(req: Request, env: Env, user: User, endpoint: string, payload: string, now: number): Promise<Response> {
  for (let attempt = 0, busy = 0; attempt < 2; attempt++) {
    const acct = await accountKey(env, user.id, now);
    if (!acct) return orFail(402, (await monthlyAllowance(env, user.id, now)).pastDue ? PAYMENT_FAILED : NO_AI);
    const res = await fetch(`${env.OPENROUTER_API_URL.replace(/\/$/, "")}/${endpoint}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${acct.key}`,
        "content-type": "application/json",
        "http-referer": "https://brewlm.com",
        "x-title": "BrewLM",
      },
      body: payload,
      signal: req.signal,
    });
    if (res.status === 401 && attempt === 0) {
      // The key was deleted or expired on OpenRouter's side: replace it once.
      await res.body?.cancel();
      await retireKey(env, acct.row, now);
      continue;
    }
    if (res.status === 402 && busy < BUSY_WAITS_MS.length && (await isBusy(res))) {
      await res.body?.cancel();
      await scheduler.wait(BUSY_WAITS_MS[busy++]);
      attempt--;
      continue;
    }
    if (!res.ok) return upstreamError(env, res, acct.row, now);
    const headers = new Headers({ "cache-control": "no-store", "x-content-type-options": "nosniff" });
    const type = res.headers.get("content-type");
    if (type) headers.set("content-type", type);
    return new Response(res.body, { status: res.status, headers });
  }
  return orFail(503, UNAVAILABLE);
}

/** GET /v1/ai/usage: how much of this month's allowance is left, as counts (never dollars). */
async function usage(env: Env, user: User, now = Date.now()): Promise<Response> {
  const row = await reconcile(env, user.id, now);
  const { plan, trial } = await monthlyAllowance(env, user.id, now);
  // Paused for everyone (or off for this account): the app says so instead of a meter alone.
  const paused = !!(await currentPause(env, now)) || (await isBlocked(env, user.id));
  if (!row || row.monthly <= 0) return json({ plan: null, trial: false, usedFraction: 0, resetsAt: row?.cycle_end ?? null, left: null, paused });
  const resetsAt = row.cycle_end;
  const allowance = planPart(row) + row.topup;
  const spent = await spentThisCycle(env, row);
  const remaining = Math.max(0, allowance - spent);
  const counts = (usd: number) => Object.fromEntries(Object.entries(AI_ESTIMATES).map(([k, cost]) => [k, Math.floor(usd / cost)]));
  const left = counts(remaining);
  return json({
    plan,
    trial,
    usedFraction: allowance > 0 ? Math.min(1, Math.round((spent / allowance) * 1000) / 1000) : 1,
    resetsAt,
    left,
    // What one top-up adds, in the same counts.
    topupAdds: counts(AI_TOPUP_CREDIT),
    paused,
    // The slow start: when the rest of this month's allowance unlocks (null = not slowed).
    unlocksAt: row.ramp_until,
  });
}

/** The /v1/ai routes, or null when the path isn't one. */
export async function aiRoutes(req: Request, env: Env, path: string, ctx?: ExecutionContext): Promise<Response | null> {
  if (!path.startsWith("/v1/ai/")) return null;
  if (path === "/v1/ai/config") {
    if (req.method !== "GET") return fail(405, "method not allowed");
    // forSale: the AI plans are open to everyone (signed-in accounts get their own answer from /v1/me).
    // live: Studio Live is open (off until OpenRouter's realtime access is approved; the app shows it as coming soon).
    return json({ ...AI_CONFIG, forSale: env.AI_FOR_SALE === "1", live: env.LIVE_ON === "1" }, 200, "public, max-age=300");
  }
  const proxied = path.startsWith("/v1/ai/openrouter/") ? path.slice("/v1/ai/openrouter/".length) : null;
  const route = proxied !== null ? "POST" : path === "/v1/ai/usage" ? "GET" : null;
  if (!route) return fail(404, "not found");
  if (req.method !== route) return fail(405, "method not allowed");
  const err = proxied !== null ? orFail : fail;
  const user = await userForSession(env, req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "");
  if (!user) return err(401, "Signed out of BrewLM. Sign in again in Settings → Sync.");
  const limited = await overLimit(env, user.id);
  if (limited) return err(429, limited);
  if (!openRouterConfigured(env)) return err(503, UNAVAILABLE);
  try {
    return proxied !== null ? await proxy(req, env, user, proxied, ctx) : await usage(env, user);
  } catch (e) {
    if (req.signal.aborted) return err(499, "cancelled");
    // OpenRouter's own message, never the key.
    console.error(`ai ${path}: ${e instanceof OpenRouterError ? e.message : e instanceof Error ? e.message : String(e)}`);
    return err(503, UNAVAILABLE);
  }
}

/* ---------------------------------- cron ---------------------------------- */

/**
 * Hourly: new subscribers get their allowance (counted from their billing
 * day, not first use), lapsed plans lose their keys, and finished cycles roll
 * over. Each batch is capped; the rest wait an hour.
 */
export async function reconcileAll(env: Env, now = Date.now()): Promise<{ checked: number; failed: number }> {
  if (!openRouterConfigured(env)) return { checked: 0, failed: 0 };
  const plans = Object.keys(AI_MONTHLY);
  const inPlans = plans.map(() => "?").join(", ");
  const inStatuses = AI_STATUSES.map(() => "?").join(", ");
  const queries = [
    // Subscribed, no row yet.
    env.DB.prepare(
      `SELECT s.user_id FROM subscriptions s LEFT JOIN ai_accounts a ON a.user_id = s.user_id
       WHERE a.user_id IS NULL AND s.plan IN (${inPlans}) AND s.status IN (${inStatuses})
         AND (s.current_period_end IS NULL OR s.current_period_end + ? >= ?) LIMIT ${CRON_BATCH}`
    ).bind(...plans, ...AI_STATUSES, PERIOD_GRACE_MS, now),
    // Finished cycles. In no fixed order: some may be waiting for their renewal's payment.
    env.DB.prepare(
      `SELECT a.user_id FROM ai_accounts a LEFT JOIN subscriptions s ON s.user_id = a.user_id
       WHERE a.cycle_end <= ? AND s.status IS NOT 'past_due' ORDER BY random() LIMIT ${CRON_BATCH}`
    ).bind(now),
    // A payment failed: the key goes until it's paid.
    env.DB.prepare(
      `SELECT a.user_id FROM ai_accounts a JOIN subscriptions s ON s.user_id = a.user_id
       WHERE s.status = 'past_due' AND a.key_hash IS NOT NULL LIMIT ${CRON_BATCH}`
    ),
    // Slow starts that are over: the rest of the allowance unlocks.
    env.DB.prepare(`SELECT user_id FROM ai_accounts WHERE ramp_until IS NOT NULL AND ramp_until <= ? LIMIT ${CRON_BATCH}`).bind(now),
    // Still holding an allowance, but the plan is gone.
    env.DB.prepare(
      `SELECT a.user_id FROM ai_accounts a LEFT JOIN subscriptions s ON s.user_id = a.user_id
       WHERE a.monthly > 0 AND s.status IS NOT 'past_due' AND (s.user_id IS NULL OR s.plan NOT IN (${inPlans}) OR s.status NOT IN (${inStatuses})
         OR (s.current_period_end IS NOT NULL AND s.current_period_end + ? < ?)) LIMIT ${CRON_BATCH}`
    ).bind(...plans, ...AI_STATUSES, PERIOD_GRACE_MS, now),
  ];
  await sweepSlots(env, now);
  const ids = new Set<string>();
  for (const q of queries) for (const r of (await q.all<{ user_id: string }>()).results) ids.add(r.user_id);
  let failed = 0;
  for (const id of ids) {
    try {
      await reconcile(env, id, now);
    } catch (e) {
      failed++;
      console.error(`ai reconcile ${id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { checked: ids.size, failed };
}
