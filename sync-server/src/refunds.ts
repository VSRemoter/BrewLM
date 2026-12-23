/**
 * Cancelling and refunds, without leaving the app (Settings → Sync).
 *
 *   POST /v1/billing/cancel   { resume?: true } → { ok }   stop renewing, or undo that
 *   POST /v1/billing/refund   { why? } → { result: "asked" }
 *
 * The refund policy, kept simple so asking us is easier than asking the bank
 * (a dispute costs far more than any plan payment):
 * - Every request is emailed to the admin with a suggested amount
 *   (suggestRefund) and a link to approve or decline it (refundReview.ts).
 *   Nothing is refunded without them.
 * - Within REFUND_DAYS of a person's first plan payment, the suggestion is
 *   everything they paid for plans. Once per person: one inbox, whatever
 *   aliases it signs up with.
 *
 * Polar doesn't end a subscription when its payment is refunded, so this does:
 * otherwise the next renewal would charge someone who was just refunded. If
 * ending it fails, the hourly cron tries again (finishRefunds).
 */
import { planSpentSince, reconcile, topupLeft } from "./ai";
import { AI_MONTHLY } from "./aiConfig";
import { purchasesBlocked, PURCHASES_BLOCKED_MESSAGE } from "./aiGuard";
import { inboxOf, randomToken, sha256, type User } from "./auth";

export { inboxOf };
import { refundQuote } from "./billing";
import { sendAdminEmail } from "./email";
import { polar, PolarError } from "./polar";

export const REFUND_DAYS = 14;
/** From this share of a month's AI allowance on, a first payment's suggestion says so: a first week's whole allowance (AI_RAMP_SHARE). */
const HEAVY_AI_SHARE = 0.25;
/** A renewal counts as barely used below this share of the month's AI. */
const BARELY_USED = 0.1;
export const DAY = 86_400_000;
const LIVE = "('active', 'trialing', 'past_due')";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
export const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
export const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
export const date = (ms: number) => new Date(ms).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });

/** The plans' names as customers know them. */
const PLAN_NAMES: Record<string, string> = { sync: "Sync", plus: "Sync Latte", pro: "AI Tall", max: "AI Latte" };
export const planName = (plan: string) => PLAN_NAMES[plan] ?? plan;

export interface Order {
  order_id: string;
  plan: string;
  interval: "month" | "year";
  net_amount: number;
  paid_at: number;
}

/** Every subscription of the account that still renews or runs, a duplicate included. */
export async function liveSubscriptions(env: Env, userId: string): Promise<string[]> {
  const { results } = await env.DB.prepare(
    `SELECT polar_subscription_id AS id FROM subscriptions WHERE user_id = ?1 AND status IN ${LIVE}
     UNION SELECT polar_subscription_id FROM extra_subscriptions WHERE user_id = ?1 AND status IN ${LIVE}`
  )
    .bind(userId)
    .all<{ id: string }>();
  return results.map((r) => r.id);
}

const subscriptionPath = (id: string) => `/v1/subscriptions/${encodeURIComponent(id)}`;

/* --------------------------------- cancel --------------------------------- */

/** Stops every subscription of the account renewing. The plan stays until its period ends. */
export async function stopRenewals(env: Env, userId: string): Promise<number> {
  const ids = await liveSubscriptions(env, userId);
  for (const id of ids) {
    try {
      await polar(env, subscriptionPath(id), { cancel_at_period_end: true }, "PATCH");
    } catch (e) {
      // Already set to cancel: that's what was asked for.
      if (!(e instanceof PolarError && /AlreadyCanceledSubscription/.test(e.message))) throw e;
    }
    // Shown at once; the webhook follows.
    await env.DB.batch([
      env.DB.prepare("UPDATE subscriptions SET cancel_at_period_end = 1 WHERE polar_subscription_id = ?").bind(id),
      env.DB.prepare("UPDATE extra_subscriptions SET cancel_at_period_end = 1 WHERE polar_subscription_id = ?").bind(id),
    ]);
  }
  return ids.length;
}

/** POST /v1/billing/cancel */
export async function cancelPlan(req: Request, env: Env, user: User): Promise<Response> {
  const body = await req.json<{ resume?: unknown }>().catch(() => ({}) as { resume?: unknown });
  try {
    if (body.resume !== true) {
      if ((await stopRenewals(env, user.id)) === 0) return json({ error: "You don't have a plan to cancel." }, 409);
      return json({ ok: true });
    }
    if (await purchasesBlocked(env, user.id)) return json({ error: PURCHASES_BLOCKED_MESSAGE }, 403);
    const sub = await env.DB.prepare(`SELECT polar_subscription_id AS id FROM subscriptions WHERE user_id = ? AND status IN ${LIVE}`)
      .bind(user.id)
      .first<{ id: string }>();
    if (!sub) return json({ error: "That plan has already ended. Choose one to start again." }, 409);
    try {
      await polar(env, subscriptionPath(sub.id), { cancel_at_period_end: false }, "PATCH");
    } catch (e) {
      if (!(e instanceof PolarError && /SubscriptionNotScheduledToCancel/.test(e.message))) throw e;
    }
    await env.DB.prepare("UPDATE subscriptions SET cancel_at_period_end = 0 WHERE polar_subscription_id = ?").bind(sub.id).run();
    return json({ ok: true });
  } catch (e) {
    console.error(`cancel ${user.id}: ${errorText(e)}`);
    return json({ error: "That didn't go through. Try again in a minute, or use Manage billing." }, 502);
  }
}

/* --------------------------------- refunds -------------------------------- */

export interface RefundOption {
  /** ask: the button asks the admin; asked: it's waiting for them; none: nothing to refund, or already decided. ("full", from before every refund was reviewed, is in older apps only.) */
  kind: "ask" | "asked" | "none";
  until: null;
}

export async function planOrders(env: Env, userId: string): Promise<Order[]> {
  const { results } = await env.DB.prepare(
    "SELECT order_id, plan, interval, net_amount, paid_at FROM plan_orders WHERE user_id = ? ORDER BY paid_at"
  )
    .bind(userId)
    .all<Order>();
  return results;
}

/** When the person last had a refund, on this account or another one of theirs (null = never). */
export async function hadRefund(env: Env, userId: string): Promise<{ at: number; here: boolean } | null> {
  const user = await env.DB.prepare("SELECT email FROM users WHERE id = ?").bind(userId).first<{ email: string }>();
  if (!user) return null;
  const r = await env.DB.prepare(
    "SELECT refunded_at AS at, user_id FROM first_refunds WHERE (user_id = ?1 OR inbox = ?2) AND refunded_at IS NOT NULL ORDER BY user_id = ?1 DESC LIMIT 1"
  )
    .bind(userId, inboxOf(user.email))
    .first<{ at: number; user_id: string }>();
  return r ? { at: r.at, here: r.user_id === userId } : null;
}

/** AI used since the first of these payments, and a month's allowance on the best plan paid for (dollars). */
export async function aiUse(env: Env, userId: string, orders: Order[], now: number): Promise<{ spent: number; monthly: number }> {
  const monthly = Math.max(0, ...orders.map((o) => AI_MONTHLY[o.plan] ?? 0));
  return { monthly, spent: monthly > 0 ? await planSpentSince(env, userId, orders[0].paid_at, now) : 0 };
}

/** Was this asked within REFUND_DAYS of the person's first plan payment ever? */
export const isFirstPayment = (orders: Order[], had: unknown, askedAt: number) => had === null && askedAt < orders[0].paid_at + REFUND_DAYS * DAY;

/** What the refund button does for this account now. */
export async function refundOption(env: Env, userId: string): Promise<RefundOption> {
  const latest = (await planOrders(env, userId)).at(-1);
  const had = await hadRefund(env, userId);
  if (!latest || (had?.here && latest.paid_at <= had.at)) return { kind: "none", until: null };
  const ask = await env.DB.prepare("SELECT emailed_at, decision FROM refund_asks WHERE order_id = ?")
    .bind(latest.order_id)
    .first<{ emailed_at: number | null; decision: string | null }>();
  return { kind: ask?.decision ? "none" : ask?.emailed_at ? "asked" : "ask", until: null };
}

/** The longest answer to "What went wrong?" kept. */
export const WHY_MAX = 1000;

/** Text someone typed, safe to put in an email or on the review page: at most WHY_MAX characters, nothing invisible. */
export function cleanText(v: unknown): string {
  if (typeof v !== "string") return "";
  return v
    .slice(0, WHY_MAX)
    .replace(/\r\n?/g, "\n")
    // Control characters and invisible direction marks could disguise what the text says.
    .replace(/[^\P{C}\n]/gu, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** The answer to "What went wrong?" (optional), quoted for the admin's email; "" without one. */
export function quoteWhy(why: unknown): string {
  const text = cleanText(why);
  return text ? `\n\nWhat went wrong, in their words:\n${text.split("\n").map((l) => `> ${l}`).join("\n")}` : "";
}

/** Is a bank deciding one of the account's payments? Polar refuses refunds of it meanwhile. */
export async function disputeOpen(env: Env, userId: string): Promise<boolean> {
  return !!(await env.DB.prepare("SELECT 1 FROM disputes WHERE user_id = ? AND status IN ('needs_response', 'under_review')").bind(userId).first());
}

/** POST /v1/billing/refund */
export async function requestRefund(req: Request, env: Env, user: User, now = Date.now()): Promise<Response> {
  const body = await req.json<{ why?: unknown } | null>().catch(() => null); // older apps send nothing
  if (await disputeOpen(env, user.id))
    return json({ error: "Your bank is already looking into this payment, so it can't be refunded here. Write to contact@brewlm.com if you need help." }, 409);
  const { kind } = await refundOption(env, user.id);
  if (kind === "none")
    return json({ error: "There's no plan payment left to refund. If you've had a reply from us about it, just answer that email." }, 409);
  if (kind === "asked") return json({ result: "asked" });
  return askAdmin(env, user, now, cleanText(body?.why));
}

/** Ends the subscriptions a refund covers. False when Polar couldn't; the cron tries again. */
export async function endRefunded(env: Env, userId: string): Promise<boolean> {
  const row = await env.DB.prepare("SELECT subscriptions FROM first_refunds WHERE user_id = ? AND refunded_at IS NOT NULL AND ended_at IS NULL")
    .bind(userId)
    .first<{ subscriptions: string }>();
  if (!row) return true;
  try {
    for (const id of JSON.parse(row.subscriptions) as string[]) {
      try {
        await polar(env, subscriptionPath(id), undefined, "DELETE");
      } catch (e) {
        if (!(e instanceof PolarError && (e.status === 404 || /AlreadyCanceledSubscription/.test(e.message)))) throw e;
      }
      await env.DB.batch([
        env.DB.prepare("UPDATE subscriptions SET status = 'canceled' WHERE polar_subscription_id = ?").bind(id),
        env.DB.prepare("UPDATE extra_subscriptions SET status = 'canceled' WHERE polar_subscription_id = ?").bind(id),
      ]);
    }
  } catch (e) {
    console.error(`end refunded plan ${userId}: ${errorText(e)}`);
    return false;
  }
  await env.DB.prepare("UPDATE first_refunds SET ended_at = ? WHERE user_id = ?").bind(Date.now(), userId).run();
  await reconcile(env, userId).catch((e) => console.error(`ai reconcile ${userId}: ${errorText(e)}`));
  return true;
}

/** Hourly: plans that were refunded but couldn't be ended then. */
export async function finishRefunds(env: Env): Promise<void> {
  const { results } = await env.DB.prepare("SELECT user_id FROM first_refunds WHERE refunded_at IS NOT NULL AND ended_at IS NULL LIMIT 20").all<{
    user_id: string;
  }>();
  for (const r of results) await endRefunded(env, r.user_id);
}

/**
 * What the policy suggests refunding, in cents before tax, and why: of the
 * latest payment, or of everything paid within REFUND_DAYS of the first one.
 * Those days count to when they asked, however long the answer takes.
 */
export async function suggestRefund(env: Env, userId: string, now = Date.now(), askedAt = now): Promise<{ cents: number; why: string } | null> {
  const quote = await refundQuote(env, userId, now);
  if (!quote) return null;
  const left = quote.paidCents - quote.alreadyRefundedCents;
  const had = await hadRefund(env, userId);
  const recent = askedAt < quote.paidAt + REFUND_DAYS * DAY;
  const orders = await planOrders(env, userId);
  if (isFirstPayment(orders, had, askedAt)) {
    const { spent, monthly } = await aiUse(env, userId, orders, now);
    const all = orders.reduce((n, o) => n + o.net_amount, 0) - quote.alreadyRefundedCents;
    const heavy = monthly > 0 && spent >= monthly * HEAVY_AI_SHARE;
    return {
      cents: all,
      why: `their first payment, asked for within ${REFUND_DAYS} days, which your terms normally refund in full. ${
        heavy
          ? `They've used $${spent.toFixed(2)} of AI, though (a month's allowance is $${monthly.toFixed(2)}), so you may take that off. A full refund is usually still cheaper than a dispute`
          : "Say no only if it looks like abuse"
      }.`,
    };
  }
  if (had === null && recent) {
    if (quote.interval === "year") return { cents: left, why: `a yearly payment less than ${REFUND_DAYS} days old: refund it in full` };
    const monthly = AI_MONTHLY[quote.plan] ?? 0;
    if (monthly === 0 || (await planSpentSince(env, userId, quote.paidAt, now)) < monthly * BARELY_USED)
      return { cents: left, why: `a payment less than ${REFUND_DAYS} days old that was barely used: refund it in full` };
  }
  const again = had !== null ? ` They already had a refund on ${date(had.at)}${had.here ? "" : ", on another account with the same inbox"}.` : "";
  if (quote.interval === "year")
    return { cents: quote.refundCents, why: `a yearly payment, less the larger of the time used and the AI used.${again}` };
  return {
    cents: 0,
    why: `a monthly payment: normally no refund, they keep the plan until it ends.${again} If they're upset, refunding it all still costs less than a dispute.`,
  };
}

/** What the policy suggests for AI top-ups bought in the last REFUND_DAYS: the part not used yet. */
export async function suggestTopupRefunds(env: Env, userId: string, now = Date.now()): Promise<{ order_id: string; cents: number; paid: number }[]> {
  const { results } = await env.DB.prepare(
    "SELECT order_id, credit, net_amount, refunded_amount FROM ai_topups WHERE user_id = ? AND created_at >= ? ORDER BY created_at DESC"
  )
    .bind(userId, now - REFUND_DAYS * DAY)
    .all<{ order_id: string; credit: number; net_amount: number; refunded_amount: number }>();
  let left = results.length ? await topupLeft(env, userId) : 0;
  return results.map((t) => {
    const unused = Math.min(left, t.credit); // the newest is used last
    left -= unused;
    const cents = Math.min(t.net_amount - t.refunded_amount, Math.floor((unused / t.credit) * t.net_amount));
    return { order_id: t.order_id, cents, paid: t.net_amount };
  });
}

/** How long the review link works. */
export const REVIEW_DAYS = 30;

/** Emails the admin the request, with the link that decides it. */
async function askAdmin(env: Env, user: User, now: number, why: string): Promise<Response> {
  const order = (await planOrders(env, user.id)).at(-1)!;
  const s = await suggestRefund(env, user.id, now).catch((e) => {
    console.error(`refund suggestion ${user.id}: ${errorText(e)}`);
    return null;
  });
  const token = randomToken();
  await env.DB.prepare("INSERT OR IGNORE INTO refund_asks (order_id, user_id, created_at) VALUES (?, ?, ?)").bind(order.order_id, user.id, now).run();
  // Two presses at once send one email: a second link would replace the first.
  const mine = await env.DB.prepare("UPDATE refund_asks SET emailed_at = ?, token_hash = ?, why = ? WHERE order_id = ? AND emailed_at IS NULL")
    .bind(now, await sha256(token), why || null, order.order_id)
    .run();
  if (mine.meta.changes === 0) return json({ result: "asked" });
  try {
    await sendAdminEmail(
      env,
      `BrewLM: ${user.email} asked for a refund`,
      `${user.email} asked for a refund of their ${planName(order.plan)} payment (${order.interval}ly, ${dollars(order.net_amount)} before tax, ${date(order.paid_at)}).${quoteWhy(why)}

${s ? `Suggested: ${dollars(s.cents)} before tax. It's ${s.why}` : "No suggestion: the server couldn't work out how much they've used. Opening the link tries again."}

Approve or decline it here (only you have this link; it works for ${REVIEW_DAYS} days):
${env.PUBLIC_URL.replace(/\/$/, "")}/v1/refunds/review?token=${token}

Opening it does nothing by itself. The sooner they hear back, the less likely they are to dispute it with their bank.`
    );
  } catch (e) {
    console.error(`refund request email: ${errorText(e)}`);
    await env.DB.prepare("UPDATE refund_asks SET emailed_at = NULL WHERE order_id = ?").bind(order.order_id).run();
    return json({ error: "Your request didn't go through. Write to contact@brewlm.com and we'll sort it out." }, 502);
  }
  return json({ result: "asked" });
}
