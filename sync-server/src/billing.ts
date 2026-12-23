/**
 * Plans, the free trial and Polar billing.
 *
 * - Trial: 14 days from sign-up, no card, Sync only (2 GB). Plans: Sync
 *   (10 GB), Sync Latte (50 GB), and AI Tall (10 GB) and AI Latte (50 GB) with
 *   BrewLM AI included (ai.ts), each billed monthly or yearly (ten months'
 *   price) through Polar, the merchant of record. In code and Polar's env vars
 *   they're sync, plus, pro and max. The AI plans have no trial. The AI top-up
 *   is a one-time product. Polar products are named by env vars
 *   (POLAR_PRODUCT_*).
 * - Checkout and the billing portal are Polar-hosted pages the app opens in
 *   the browser; Polar's webhooks keep `subscriptions` current.
 * - An account has one subscription: checkout refuses a second, and
 *   POST /v1/billing/change switches plans instead — upgrades now (Polar
 *   charges the prorated difference first), downgrades at the next renewal.
 * - Without an active plan or trial, sync is read-only: devices can still
 *   download their library but not upload.
 * - Refund abuse: top-ups open AI_TOPUP_WAIT_DAYS after the first paid AI
 *   plan, AI_TOPUPS_PER_MONTH at most in one AI month; accounts BrewLM AI is turned off for
 *   (aiGuard.ts blocks) can't buy Pro, Max or top-ups. Paid plan orders are
 *   kept (plan_orders) so GET /v1/admin/billing/refund-quote?email= can say
 *   what to refund: the payment minus the larger of the time used and the AI
 *   used (valued at the top-up's price).
 * - Cancelling and the refund button are in refunds.ts; payment disputes,
 *   which block the account, in disputes.ts.
 */
import { applyTopup, monthlyAllowance, planSpentSince, reconcile, refundPlanOrder, refundTopup, renewalPaid, type Renewal } from "./ai";
import { AI_TOPUP_CREDIT, AI_TOPUP_PRICE, AI_TOPUP_WAIT_DAYS, AI_TOPUPS_PER_MONTH } from "./aiConfig";
import { BLOCKED_MESSAGE, isBlocked, purchasesBlocked, PURCHASES_BLOCKED_MESSAGE } from "./aiGuard";
import { isAdmin, page, type User } from "./auth";
import { disputeEvent } from "./disputes";
import { sendAdminEmail } from "./email";
import { polar, PolarError } from "./polar";

const DAY = 86_400_000;
const longDate = (ms: number) => new Date(ms).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });

/** pro (AI Tall) and max (AI Latte) are sync (Sync) and plus (Sync Latte) with BrewLM AI included (ai.ts). */
export type Plan = "trial" | "sync" | "plus" | "pro" | "max" | "none";

const GB = 1024 ** 3;
export const LIMITS: Record<Plan, number> = {
  trial: 2 * GB,
  sync: 10 * GB,
  plus: 50 * GB,
  pro: 10 * GB,
  max: 50 * GB,
  none: 10 * GB,
};
/**
 * Polar keeps retrying a failed renewal for a while; don't cut sync off at once. Counted from the
 * first failure (Polar moves the period on before it charges), or from a period that ended without word.
 */
const GRACE_MS = 7 * 24 * 60 * 60 * 1000;
const PAYING = new Set(["active", "trialing", "past_due"]);

export interface Entitlement {
  plan: Plan;
  /** May this account upload? */
  canSync: boolean;
  limitBytes: number;
  trialEndsAt: number;
  /** Paid plans: when the current period ends (renewal or cancellation). */
  periodEnd: number | null;
  cancelAtPeriodEnd: boolean;
  /** Paid plans: how it's billed (null when unknown, e.g. a product this server doesn't list). */
  interval: Interval | null;
}

type PaidPlan = "sync" | "plus" | "pro" | "max";
const PAID_PLANS: PaidPlan[] = ["sync", "plus", "pro", "max"];
/** Higher is more: moving up a rank is an upgrade. */
const RANK: Record<PaidPlan, number> = { sync: 1, plus: 2, pro: 3, max: 4 };
type Interval = "month" | "year";

interface SubscriptionRow {
  plan: PaidPlan;
  status: string;
  current_period_end: number | null;
  cancel_at_period_end: number;
  product_id: string | null;
  updated_at: number;
  past_due_since: number | null;
}

/** Where a subscription's payments stand (subscription_billing), joined to its row `s`. */
const BILLING = "LEFT JOIN subscription_billing b ON b.polar_subscription_id = s.polar_subscription_id";

export async function entitlement(env: Env, user: User): Promise<Entitlement> {
  const now = Date.now();
  const sub = await env.DB.prepare(
    `SELECT s.plan, s.status, s.current_period_end, s.cancel_at_period_end, s.product_id, s.updated_at, b.past_due_since
     FROM subscriptions s ${BILLING} WHERE s.user_id = ?`
  )
    .bind(user.id)
    .first<SubscriptionRow>();
  const base = { trialEndsAt: user.trial_ends_at, periodEnd: null, cancelAtPeriodEnd: false, interval: null };
  if (sub && isLive(sub, now))
    return {
      ...base,
      plan: sub.plan,
      canSync: true,
      limitBytes: LIMITS[sub.plan],
      periodEnd: sub.current_period_end,
      cancelAtPeriodEnd: sub.cancel_at_period_end === 1,
      interval: sub.product_id ? (planForProduct(env, sub.product_id)?.interval ?? null) : null,
    };
  if (user.trial_ends_at > now) return { ...base, plan: "trial", canSync: true, limitBytes: LIMITS.trial };
  return { ...base, plan: "none", canSync: false, limitBytes: LIMITS.none };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

function envString(env: Env, key: string): string | undefined {
  const id = env[key as keyof Env];
  return typeof id === "string" && id ? id : undefined;
}

function productFor(env: Env, plan: PaidPlan, interval: Interval): string | undefined {
  return envString(env, `POLAR_PRODUCT_${plan.toUpperCase()}_${interval === "year" ? "YEARLY" : "MONTHLY"}`);
}

function planForProduct(env: Env, productId: string): { plan: PaidPlan; interval: Interval } | null {
  for (const plan of PAID_PLANS)
    for (const interval of ["month", "year"] as const) if (productId === productFor(env, plan, interval)) return { plan, interval };
  return null;
}

const isPaidPlan = (p: string): p is PaidPlan => (PAID_PLANS as string[]).includes(p);
const isInterval = (i: string): i is Interval => i === "month" || i === "year";

/** The account's subscription when it still counts (so a second one would double-bill). */
async function liveSubscription(env: Env, userId: string) {
  const sub = await env.DB.prepare(
    `SELECT s.polar_subscription_id, s.plan, s.status, s.current_period_end, s.cancel_at_period_end, s.product_id, s.updated_at,
       b.past_due_since, b.started_at, b.period_start, b.paid_at
     FROM subscriptions s ${BILLING} WHERE s.user_id = ?`
  )
    .bind(userId)
    .first<SubscriptionRow & Renewal & { polar_subscription_id: string }>();
  return sub && PAYING.has(sub.status) ? sub : null;
}

/**
 * POST /v1/billing/checkout → { url }
 *   { plan: "sync"|"plus"|"pro"|"max", interval: "month"|"year" }   a new subscription
 *   { plan: "topup" }                                                more AI this month (Pro/Max only)
 */
/**
 * Are the AI plans (Pro, Max) offered to this account? Off until launch:
 * AI_FOR_SALE=1 opens them to everyone; AI_EARLY_ACCESS (comma-separated
 * emails) lets those accounts see and buy them first. Both are secrets, so
 * `wrangler secret put AI_FOR_SALE` flips the switch without a deploy.
 * Accounts already on Pro or Max always keep theirs (checked by callers).
 */
export function aiForSale(env: Env, user: Pick<User, "email"> | null): boolean {
  if (env.AI_FOR_SALE === "1") return true;
  if (!user) return false;
  return (env.AI_EARLY_ACCESS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
    .includes(user.email.toLowerCase());
}

const NOT_FOR_SALE = "BrewLM AI plans aren't available yet.";
const isAiPlan = (p: string) => p === "pro" || p === "max";

/** Why this account can't buy a top-up now (a response to send), or null when it can. */
async function topupRefused(env: Env, user: User, now = Date.now()): Promise<Response | null> {
  const ai = await monthlyAllowance(env, user.id, now);
  if (ai.monthly <= 0) return json({ error: "AI top-ups are for the AI Tall and AI Latte plans." }, 402);
  if (await isBlocked(env, user.id)) return json({ error: BLOCKED_MESSAGE }, 403);
  const opens = ai.paidSince === null ? null : ai.paidSince + AI_TOPUP_WAIT_DAYS * DAY;
  if (ai.trial || opens === null)
    return json({ error: `Top-ups open ${AI_TOPUP_WAIT_DAYS} days after your plan's first payment.` }, 403);
  if (opens > now) return json({ error: `Top-ups open on ${longDate(opens)}, ${AI_TOPUP_WAIT_DAYS} days after your plan started.` }, 403);
  // Counted per AI month, which starts on the account's billing day (ai.ts).
  const row = await reconcile(env, user.id, now);
  if (!row) return json({ error: "AI top-ups are for the AI Tall and AI Latte plans." }, 402);
  const bought = await env.DB.prepare("SELECT count(*) AS n FROM ai_topups WHERE user_id = ? AND created_at >= ?")
    .bind(user.id, row.cycle_start)
    .first<{ n: number }>();
  if ((bought?.n ?? 0) >= AI_TOPUPS_PER_MONTH)
    return json({ error: `You've added ${AI_TOPUPS_PER_MONTH} top-ups this month, the most for one month. More open on ${longDate(row.cycle_end)}.` }, 429);
  return null;
}

export async function checkout(req: Request, env: Env, user: User): Promise<Response> {
  const body = await req.json<{ plan?: unknown; interval?: unknown }>().catch(() => ({}) as Record<string, unknown>);
  const plan = String(body.plan ?? "");
  const interval = String(body.interval ?? "");
  if (await purchasesBlocked(env, user.id)) return json({ error: PURCHASES_BLOCKED_MESSAGE }, 403);
  let product: string | undefined;
  let kind = "subscription";
  if (plan === "topup") {
    const refused = await topupRefused(env, user);
    if (refused) return refused;
    product = envString(env, "POLAR_PRODUCT_AI_TOPUP");
    kind = "ai_topup";
  } else {
    if (!isPaidPlan(plan) || !isInterval(interval)) return json({ error: "bad plan" }, 400);
    if (isAiPlan(plan) && !aiForSale(env, user)) return json({ error: NOT_FOR_SALE }, 403);
    if (isAiPlan(plan) && (await isBlocked(env, user.id))) return json({ error: BLOCKED_MESSAGE }, 403);
    const sub = await liveSubscription(env, user.id);
    // A payment that failed: Polar's page is where the card is changed and the payment made.
    if (sub?.status === "past_due") return portal(env, user);
    if (sub)
      return json({ error: "You already have a plan. Change it instead of buying a second one.", change: true }, 409);
    product = productFor(env, plan, interval);
  }
  if (!product) return json({ error: "That plan isn't set up on this server yet." }, 503);
  try {
    const res = await polar(env, "/v1/checkouts/", {
      products: [product],
      customer_email: user.email,
      external_customer_id: user.id,
      success_url: `${env.PUBLIC_URL.replace(/\/$/, "")}/v1/billing/done`,
      metadata: { user_id: user.id, kind },
    });
    return json({ url: res.url });
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 502);
  }
}

/**
 * POST /v1/billing/change { plan, interval } → { ok, when: "now"|"renewal" }
 *
 * Moves the account's subscription to another plan. Up a rank (or monthly →
 * yearly) applies now and Polar charges the prorated difference first: if
 * that payment fails, nothing changes (402). Down a rank (or yearly →
 * monthly) waits for the renewal, so nobody upgrades, spends Max's AI
 * allowance and drops back before paying. A pending cancellation is undone
 * first (Polar won't change a plan that's set to cancel).
 */
export async function changePlan(req: Request, env: Env, user: User): Promise<Response> {
  const body = await req.json<{ plan?: unknown; interval?: unknown }>().catch(() => ({}) as Record<string, unknown>);
  const plan = String(body.plan ?? "");
  const interval = String(body.interval ?? "");
  if (!isPaidPlan(plan) || !isInterval(interval)) return json({ error: "bad plan" }, 400);
  const product = productFor(env, plan, interval);
  if (!product) return json({ error: "That plan isn't set up on this server yet." }, 503);
  if (await purchasesBlocked(env, user.id)) return json({ error: PURCHASES_BLOCKED_MESSAGE }, 403);
  const sub = await liveSubscription(env, user.id);
  if (!sub) return json({ error: "You don't have a plan to change. Choose one instead." }, 409);
  // A change is priced as if the current period were paid, so that comes first.
  if (sub.status === "past_due")
    return json({ error: "Your last payment didn't go through. Update your card in Manage billing, then change your plan." }, 402);
  if (!renewalPaid(sub, Date.now())) return json({ error: "Your renewal payment is still going through. Try again in an hour." }, 409);
  // Before launch, only early access (or someone already on an AI plan) may move to one.
  if (isAiPlan(plan) && !isAiPlan(sub.plan) && !aiForSale(env, user)) return json({ error: NOT_FOR_SALE }, 403);
  if (isAiPlan(plan) && !isAiPlan(sub.plan) && (await isBlocked(env, user.id))) return json({ error: BLOCKED_MESSAGE }, 403);
  // Unknown for subscriptions last updated before product ids were stored.
  const current = await currentInterval(env, sub.polar_subscription_id);
  if (sub.plan === plan && current === interval) return json({ error: "You're already on that plan." }, 400);
  const down = RANK[plan] < RANK[sub.plan] || (RANK[plan] === RANK[sub.plan] && current === "year" && interval === "month");
  const path = `/v1/subscriptions/${encodeURIComponent(sub.polar_subscription_id)}`;
  try {
    if (sub.cancel_at_period_end) await polar(env, path, { cancel_at_period_end: false }, "PATCH");
    await polar(env, path, { product_id: product, proration_behavior: down ? "next_period" : "invoice" }, "PATCH");
    return json({ ok: true, when: down ? "renewal" : "now" });
  } catch (e) {
    if (e instanceof PolarError && (e.status === 402 || e.status === 400 || e.status === 422))
      return json({ error: "The payment for the change didn't go through. Check your card in Manage billing and try again." }, 402);
    return json({ error: e instanceof Error ? e.message : String(e) }, 502);
  }
}

/** The billing interval of the subscription's current product, as last seen by a webhook. */
async function currentInterval(env: Env, subscriptionId: string): Promise<Interval | null> {
  const row = await env.DB.prepare("SELECT product_id FROM subscriptions WHERE polar_subscription_id = ?")
    .bind(subscriptionId)
    .first<{ product_id: string | null }>();
  return row?.product_id ? (planForProduct(env, row.product_id)?.interval ?? null) : null;
}

/** POST /v1/billing/portal → { url } (Polar's page to change plan, card, or cancel) */
export async function portal(env: Env, user: User): Promise<Response> {
  try {
    const res = await polar(env, "/v1/customer-sessions/", {
      external_customer_id: user.id,
      return_url: `${env.PUBLIC_URL.replace(/\/$/, "")}/v1/billing/done`,
    });
    return json({ url: res.customer_portal_url });
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 502);
  }
}

export function billingDone(): Response {
  return page("Thank you", `<h1>All set</h1><p>Return to BrewLM. Your plan updates there within a minute.</p>`);
}

/* -------------------------------- webhooks -------------------------------- */

function b64(bytes: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

function b64decode(s: string): Uint8Array | null {
  try {
    return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

/**
 * Standard Webhooks signature check: HMAC-SHA256 over "<id>.<timestamp>.<body>",
 * sent as "v1,<base64>" entries. Polar's newer secrets are standard
 * ("whsec_" + base64 key); older ones use the UTF-8 bytes of the whole string.
 * Both are tried. Deliveries older than 5 minutes are refused (replay).
 */
export async function verifyWebhook(secret: string, headers: Headers, body: string, now = Date.now()): Promise<boolean> {
  const id = headers.get("webhook-id");
  const ts = headers.get("webhook-timestamp");
  const sigs = (headers.get("webhook-signature") ?? "")
    .split(" ")
    .map((s) => s.split(",")[1])
    .filter(Boolean);
  if (!id || !ts || sigs.length === 0 || !secret) return false;
  if (Math.abs(now / 1000 - Number(ts)) > 5 * 60) return false;
  const keys = [b64decode(secret.replace(/^whsec_/, "")), new TextEncoder().encode(secret)].filter(
    (k): k is Uint8Array => !!k && k.length > 0
  );
  const data = new TextEncoder().encode(`${id}.${ts}.${body}`);
  for (const k of keys) {
    const key = await crypto.subtle.importKey("raw", k as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const expected = new TextEncoder().encode(b64(await crypto.subtle.sign("HMAC", key, data)));
    for (const s of sigs) {
      const given = new TextEncoder().encode(s);
      if (given.length === expected.length && crypto.subtle.timingSafeEqual(given, expected)) return true;
    }
  }
  return false;
}

interface PolarSubscription {
  id: string;
  status: string;
  product_id: string;
  current_period_start?: string | null;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
  past_due_at?: string | null;
  modified_at: string | null;
  created_at: string;
  metadata?: Record<string, unknown>;
  customer?: { external_id?: string | null };
}

interface PolarOrder {
  id: string;
  status: string;
  paid?: boolean;
  product_id: string | null;
  subscription_id?: string | null;
  /** Cents, before tax. */
  net_amount: number;
  refunded_amount: number;
  created_at?: string;
  metadata?: Record<string, unknown>;
  customer?: { external_id?: string | null };
}

const userIdOf = (d: { customer?: { external_id?: string | null }; metadata?: Record<string, unknown> }) =>
  d.customer?.external_id || (typeof d.metadata?.user_id === "string" ? d.metadata.user_id : "");

async function knownUser(env: Env, userId: string): Promise<boolean> {
  return !!userId && !!(await env.DB.prepare("SELECT id FROM users WHERE id = ?").bind(userId).first());
}

/** POST /v1/webhooks/polar */
export async function polarWebhook(req: Request, env: Env): Promise<Response> {
  // Polar's events are a few kilobytes; nothing bigger is read or hashed.
  const MAX_WEBHOOK = 1024 * 1024;
  if (Number(req.headers.get("content-length") ?? "0") > MAX_WEBHOOK) return json({ error: "too large" }, 413);
  const body = await req.text();
  if (body.length > MAX_WEBHOOK) return json({ error: "too large" }, 413);
  if (!(await verifyWebhook(env.POLAR_WEBHOOK_SECRET ?? "", req.headers, body))) return json({ error: "bad signature" }, 403);
  const event = JSON.parse(body) as { type?: string; data?: unknown };
  const fresh = await env.DB.prepare("INSERT OR IGNORE INTO webhook_events (id, received_at) VALUES (?, ?)")
    .bind(req.headers.get("webhook-id"), Date.now())
    .run();
  if (fresh.meta.changes === 0) return json({ ok: true, duplicate: true });
  let res: Response;
  if (!event.data) res = json({ ok: true, ignored: event.type });
  else if (event.type?.startsWith("subscription.")) res = await subscriptionEvent(env, event.data as PolarSubscription);
  else if (event.type === "order.paid" || event.type === "order.refunded" || event.type === "order.updated")
    res = await orderEvent(env, event.data as PolarOrder);
  else if (event.type === "dispute.created" || event.type === "dispute.updated")
    res = await disputeEvent(env, event.data as Parameters<typeof disputeEvent>[1]);
  else res = json({ ok: true, ignored: event.type });
  // Not handled: forget the delivery so Polar's retry isn't taken for a duplicate.
  if (res.status >= 500) await env.DB.prepare("DELETE FROM webhook_events WHERE id = ?").bind(req.headers.get("webhook-id")).run();
  return res;
}

/** A subscription's state as stored (subscriptions, extra_subscriptions). */
interface SubState {
  polar_subscription_id: string;
  plan: PaidPlan;
  status: string;
  current_period_end: number | null;
  cancel_at_period_end: number;
  product_id: string | null;
  updated_at: number;
  past_due_since: number | null;
}

/** Still paid for (or within the grace after its period, while Polar retries a renewal)? */
function isLive(s: Pick<SubState, "status" | "current_period_end" | "updated_at" | "past_due_since">, now = Date.now()): boolean {
  if (!PAYING.has(s.status)) return false;
  if (s.status === "past_due" && (s.past_due_since ?? s.updated_at) + GRACE_MS <= now) return false;
  return s.current_period_end === null || s.current_period_end + GRACE_MS > now;
}

const ms = (iso: string | null | undefined): number | null => (iso && Date.parse(iso)) || null;

/** Keeps a subscription's period and failed payment (newest event wins). Returns when its payment first failed. */
async function noteBilling(env: Env, sub: PolarSubscription, at: number): Promise<number | null> {
  const failed = sub.status === "past_due" ? (ms(sub.past_due_at) ?? at) : null;
  // A retry that fails too doesn't move the first failure.
  await env.DB.prepare(
    `INSERT INTO subscription_billing (polar_subscription_id, started_at, period_start, past_due_since, state_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (polar_subscription_id) DO UPDATE SET started_at = coalesce(excluded.started_at, started_at),
       period_start = coalesce(excluded.period_start, period_start), state_at = excluded.state_at,
       past_due_since = CASE WHEN excluded.past_due_since IS NULL THEN NULL ELSE min(excluded.past_due_since, coalesce(past_due_since, excluded.past_due_since)) END
     WHERE excluded.state_at >= subscription_billing.state_at`
  )
    .bind(sub.id, ms(sub.created_at), ms(sub.current_period_start), failed, at)
    .run();
  const row = await env.DB.prepare("SELECT past_due_since FROM subscription_billing WHERE polar_subscription_id = ?")
    .bind(sub.id)
    .first<{ past_due_since: number | null }>();
  return row?.past_due_since ?? null;
}

/** A plan's order was paid: its subscription is paid up to the period the order is in. */
async function notePaid(env: Env, subscriptionId: string, orderedAt: number): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO subscription_billing (polar_subscription_id, paid_at) VALUES (?, ?)
     ON CONFLICT (polar_subscription_id) DO UPDATE SET paid_at = max(excluded.paid_at, coalesce(paid_at, 0))`
  )
    .bind(subscriptionId, orderedAt)
    .run();
}

async function writeMain(env: Env, userId: string, s: SubState): Promise<void> {
  // Deliveries can arrive out of order: keep the most recently modified state.
  await env.DB.prepare(
    `INSERT INTO subscriptions (user_id, polar_subscription_id, plan, status, current_period_end, cancel_at_period_end, updated_at, product_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET polar_subscription_id = excluded.polar_subscription_id, plan = excluded.plan,
       status = excluded.status, current_period_end = excluded.current_period_end,
       cancel_at_period_end = excluded.cancel_at_period_end, updated_at = excluded.updated_at,
       product_id = excluded.product_id
     WHERE excluded.updated_at >= subscriptions.updated_at OR excluded.polar_subscription_id != subscriptions.polar_subscription_id`
  )
    .bind(userId, s.polar_subscription_id, s.plan, s.status, s.current_period_end, s.cancel_at_period_end, s.updated_at, s.product_id)
    .run();
}

async function writeExtra(env: Env, userId: string, s: SubState): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO extra_subscriptions (polar_subscription_id, user_id, plan, status, current_period_end, cancel_at_period_end, product_id, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (polar_subscription_id) DO UPDATE SET plan = excluded.plan, status = excluded.status,
       current_period_end = excluded.current_period_end, cancel_at_period_end = excluded.cancel_at_period_end,
       product_id = excluded.product_id, updated_at = excluded.updated_at
     WHERE excluded.updated_at >= extra_subscriptions.updated_at`
  )
    .bind(s.polar_subscription_id, userId, s.plan, s.status, s.current_period_end, s.cancel_at_period_end, s.product_id, s.updated_at)
    .run();
}

/** Tell the admin, once per extra subscription, which one to refund. */
async function reportDuplicate(env: Env, userId: string, kept: SubState, extra: SubState): Promise<void> {
  const claim = await env.DB.prepare(
    "UPDATE extra_subscriptions SET notified_at = ? WHERE polar_subscription_id = ? AND notified_at IS NULL"
  )
    .bind(Date.now(), extra.polar_subscription_id)
    .run();
  if (claim.meta.changes === 0) return;
  const user = await env.DB.prepare("SELECT email FROM users WHERE id = ?").bind(userId).first<{ email: string }>();
  const text = `${user?.email ?? userId} has two BrewLM subscriptions at once (usually two checkouts opened before either was paid):

  In use:  ${kept.plan} (Polar subscription ${kept.polar_subscription_id})
  Extra:   ${extra.plan} (Polar subscription ${extra.polar_subscription_id})

BrewLM gives them the ${kept.plan} plan and ignores the extra one, so nothing's broken for them. They're paying twice, though: in Polar, revoke the extra subscription and refund its payment. If they meant to change plans, they can do that from Settings → Sync in BrewLM.`;
  try {
    await sendAdminEmail(env, `BrewLM: ${user?.email ?? userId} has two subscriptions`, text);
  } catch (e) {
    console.error(`duplicate subscription email: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * A subscription webhook. One account has one plan (`subscriptions`). A
 * second subscription that's live while the first is too goes to
 * `extra_subscriptions`: BrewLM uses the better plan of the two (never
 * downgrading someone for paying twice), emails the admin to refund the
 * extra, and promotes it if the plan in use ends while it's still paid for.
 */
async function subscriptionEvent(env: Env, sub: PolarSubscription): Promise<Response> {
  const userId = userIdOf(sub);
  const product = planForProduct(env, sub.product_id);
  if (!userId || !product) return json({ ok: true, ignored: "not a BrewLM subscription" });
  if (!(await knownUser(env, userId))) return json({ ok: true, ignored: "unknown user" });

  const now = Date.now();
  const updatedAt = ms(sub.modified_at ?? sub.created_at) ?? now;
  const incoming: SubState = {
    polar_subscription_id: sub.id,
    plan: product.plan,
    status: sub.status,
    current_period_end: sub.current_period_end ? Date.parse(sub.current_period_end) : null,
    cancel_at_period_end: sub.cancel_at_period_end ? 1 : 0,
    product_id: sub.product_id,
    updated_at: updatedAt,
    past_due_since: await noteBilling(env, sub, updatedAt),
  };
  const main = await env.DB.prepare(
    `SELECT s.polar_subscription_id, s.plan, s.status, s.current_period_end, s.cancel_at_period_end, s.product_id, s.updated_at, b.past_due_since
     FROM subscriptions s ${BILLING} WHERE s.user_id = ?`
  )
    .bind(userId)
    .first<SubState>();

  if (!main || main.polar_subscription_id === incoming.polar_subscription_id || !isLive(main, now)) {
    // The plan in use (or a new one replacing a plan that has ended).
    await writeMain(env, userId, incoming);
    await env.DB.prepare("DELETE FROM extra_subscriptions WHERE polar_subscription_id = ?").bind(incoming.polar_subscription_id).run();
    if (!isLive(incoming, now)) {
      // It ended: a still-paid extra subscription takes over.
      const { results } = await env.DB.prepare(
        `SELECT s.polar_subscription_id, s.plan, s.status, s.current_period_end, s.cancel_at_period_end, s.product_id, s.updated_at, b.past_due_since
         FROM extra_subscriptions s ${BILLING} WHERE s.user_id = ?`
      )
        .bind(userId)
        .all<SubState>();
      const next = results.filter((x) => isLive(x, now)).sort((a, b) => RANK[b.plan] - RANK[a.plan])[0];
      if (next) {
        await writeMain(env, userId, { ...next, updated_at: Math.max(next.updated_at, incoming.updated_at) });
        await env.DB.prepare("DELETE FROM extra_subscriptions WHERE polar_subscription_id = ?").bind(next.polar_subscription_id).run();
      }
    }
  } else if (!isLive(incoming, now)) {
    // An extra subscription ending (or an old one's late delivery): the plan in use stays.
    await writeExtra(env, userId, incoming);
  } else if (RANK[incoming.plan] > RANK[main.plan]) {
    // Two live subscriptions, the new one better: use it, and park the other.
    await writeExtra(env, userId, main);
    await writeMain(env, userId, incoming);
    await reportDuplicate(env, userId, incoming, main);
  } else {
    await writeExtra(env, userId, incoming);
    await reportDuplicate(env, userId, main, incoming);
  }
  // The AI allowance follows the plan right away (the hourly cron retries a failure).
  await reconcile(env, userId).catch((e) => console.error(`ai reconcile ${userId}: ${e instanceof Error ? e.message : String(e)}`));
  return json({ ok: true });
}

/**
 * Orders. AI top-ups: a paid order adds AI_TOPUP_CREDIT to the account's
 * allowance; a refund takes back the refunded share (never below what's
 * already spent). A refunded Pro or Max payment takes back that share of
 * what's left of this month's plan allowance (ai.ts refundPlanOrder). To stop
 * AI in later months too, revoke the subscription in Polar (the refund button
 * does, and so does Polar when it refunds to head off a chargeback); its
 * webhook ends the plan.
 */
async function orderEvent(env: Env, order: PolarOrder): Promise<Response> {
  const topupProduct = envString(env, "POLAR_PRODUCT_AI_TOPUP");
  const planned = order.product_id ? planForProduct(env, order.product_id) : null;
  const paid = order.paid === true || ["paid", "refunded", "partially_refunded"].includes(order.status);
  if (planned) {
    const userId = userIdOf(order);
    if (!(await knownUser(env, userId))) return json({ ok: true, ignored: "unknown user" });
    const orderedAt = ms(order.created_at) ?? Date.now();
    if (paid && order.subscription_id) {
      await notePaid(env, order.subscription_id, orderedAt);
      // A renewal's AI starts now that it's paid (the hourly cron retries a failure).
      if (isAiPlan(planned.plan) && !order.refunded_amount)
        await reconcile(env, userId).catch((e) => console.error(`ai reconcile ${userId}: ${e instanceof Error ? e.message : String(e)}`));
    }
    // Kept for refund quotes (each payment once; renewals are orders too).
    if (paid && order.net_amount > 0)
      await env.DB.prepare(
        "INSERT OR IGNORE INTO plan_orders (order_id, user_id, plan, interval, net_amount, paid_at) VALUES (?, ?, ?, ?, ?, ?)"
      )
        .bind(order.id, userId, planned.plan, planned.interval, order.net_amount, orderedAt)
        .run();
    if (isAiPlan(planned.plan) && order.refunded_amount > 0) {
      // A refunded Pro/Max payment takes back that share of this month's AI.
      try {
        await refundPlanOrder(env, userId, order.id, order.net_amount, order.refunded_amount);
      } catch (e) {
        console.error(`ai plan refund ${order.id}: ${e instanceof Error ? e.message : String(e)}`);
        return json({ error: "try again" }, 503);
      }
    }
    return json({ ok: true });
  }
  if (!topupProduct || order.product_id !== topupProduct) return json({ ok: true, ignored: "not an AI top-up" });
  const userId = userIdOf(order);
  if (!(await knownUser(env, userId))) return json({ ok: true, ignored: "unknown user" });
  if (!paid) return json({ ok: true, ignored: "not paid yet" });
  try {
    await applyTopup(env, userId, order.id, AI_TOPUP_CREDIT, order.net_amount);
    if (order.refunded_amount > 0) await refundTopup(env, userId, order.id, order.refunded_amount);
  } catch (e) {
    // Polar retries the delivery; applying is idempotent per order.
    console.error(`ai topup ${order.id}: ${e instanceof Error ? e.message : String(e)}`);
    return json({ error: "try again" }, 503);
  }
  return json({ ok: true });
}

/* ------------------------------ refund quotes ----------------------------- */

interface PlanOrder {
  order_id: string;
  plan: PaidPlan;
  interval: Interval;
  net_amount: number;
  paid_at: number;
}

const addMonths = (ms: number, n: number) => {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds());
};

/**
 * What to refund for the account's latest plan payment, in cents before tax:
 * the payment minus the larger of the share of its period already used and
 * the BrewLM AI used since it (valued at the top-up's price), minus anything
 * refunded already. Null when no paid order is on record.
 */
export async function refundQuote(env: Env, userId: string, now = Date.now()) {
  const order = await env.DB.prepare(
    "SELECT order_id, plan, interval, net_amount, paid_at FROM plan_orders WHERE user_id = ? ORDER BY paid_at DESC LIMIT 1"
  )
    .bind(userId)
    .first<PlanOrder>();
  if (!order) return null;
  const periodEnd = addMonths(order.paid_at, order.interval === "year" ? 12 : 1);
  const usedShare = Math.min(1, Math.max(0, (now - order.paid_at) / (periodEnd - order.paid_at)));
  const aiSpentUsd = isAiPlan(order.plan) ? await planSpentSince(env, userId, order.paid_at, now) : 0;
  const aiValueCents = Math.round(aiSpentUsd * (AI_TOPUP_PRICE / AI_TOPUP_CREDIT) * 100);
  const timeValueCents = Math.round(usedShare * order.net_amount);
  const keptCents = Math.min(order.net_amount, Math.max(timeValueCents, aiValueCents));
  const done = await env.DB.prepare("SELECT refunded_amount FROM ai_plan_refunds WHERE order_id = ?")
    .bind(order.order_id)
    .first<{ refunded_amount: number }>();
  const alreadyRefundedCents = done?.refunded_amount ?? 0;
  const refundCents = Math.max(0, order.net_amount - keptCents - alreadyRefundedCents);
  return {
    orderId: order.order_id,
    plan: order.plan,
    interval: order.interval,
    paidAt: order.paid_at,
    periodEnd,
    paidCents: order.net_amount,
    usedShare: Math.round(usedShare * 1000) / 1000,
    timeValueCents,
    aiSpentUsd,
    aiValueCents,
    alreadyRefundedCents,
    refundCents,
  };
}

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/** GET /v1/admin/billing/refund-quote?email= (ADMIN_TOKEN). */
export async function billingAdminRoutes(req: Request, env: Env, path: string): Promise<Response | null> {
  if (path !== "/v1/admin/billing/refund-quote") return null;
  if (!isAdmin(req, env)) return json({ error: "unauthorized" }, 401);
  if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
  const email = (new URL(req.url).searchParams.get("email") ?? "").trim().toLowerCase();
  const user = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first<{ id: string }>();
  if (!user) return json({ error: "no such account" }, 404);
  const q = await refundQuote(env, user.id);
  if (!q) return json({ error: "No paid plan order on record for this account (orders are recorded from this version on)." }, 404);
  const why =
    q.aiValueCents > q.timeValueCents
      ? `BrewLM AI used since the payment: $${q.aiSpentUsd.toFixed(2)} of AI, worth ${dollars(q.aiValueCents)} at the top-up's price`
      : `${Math.round(q.usedShare * 100)}% of the ${q.interval === "year" ? "year" : "month"} used, worth ${dollars(q.timeValueCents)}`;
  const summary = `Refund ${dollars(q.refundCents)} of the ${dollars(q.paidCents)} ${q.plan} payment of ${longDate(q.paidAt)} (amounts before tax). Kept: ${why}.${q.alreadyRefundedCents ? ` Already refunded: ${dollars(q.alreadyRefundedCents)}.` : ""} In Polar: Orders → ${q.orderId} → Refund.`;
  return json({ email, ...q, summary });
}
