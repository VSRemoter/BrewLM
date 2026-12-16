/**
 * Cancelling and refunds, without leaving the app (Settings → Sync).
 *
 *   POST /v1/billing/cancel   { resume?: true } → { ok }   stop renewing, or undo that
 *   POST /v1/billing/refund   → { result: "refunded" | "asked" }
 *
 * The refund policy, kept simple so asking us is easier than asking the bank
 * (a dispute costs far more than any plan payment):
 * - Within REFUND_DAYS of an account's first plan payment, everything it paid
 *   for plans goes back in full and the plan ends at once. The admin decides
 *   instead from AUTO_AI_SHARE of a month's AI on (a first week's whole
 *   allowance, AI_RAMP_SHARE), for yearly plans (their fees are large), and
 *   past MAX_AUTO_REFUNDS_PER_DAY automatic refunds a day across everyone,
 *   so nobody drains the AI or cycles payments and gets the money back unseen.
 *   Once per person (one inbox, whatever aliases it signs up with), no
 *   approval needed.
 * - Anything else is emailed to the admin with a suggested amount
 *   (suggestRefund), who refunds it in Polar.
 *
 * Polar doesn't end a subscription when its payment is refunded, so this does:
 * otherwise the next renewal would charge someone who was just refunded. If
 * ending it fails, the hourly cron tries again (finishRefunds).
 */
import { planSpentSince, reconcile, REFUND_CLAIM_MS, topupLeft } from "./ai";
import { AI_MONTHLY } from "./aiConfig";
import { isBlocked, purchasesBlocked, PURCHASES_BLOCKED_MESSAGE } from "./aiGuard";
import { inboxOf, type User } from "./auth";

export { inboxOf };
import { refundQuote } from "./billing";
import { sendAdminEmail, sendUserEmail } from "./email";
import { polar, PolarError } from "./polar";

export const REFUND_DAYS = 14;
/** The button refunds by itself only below this share of a month's AI allowance: a first week's whole allowance (AI_RAMP_SHARE) goes to the admin. */
export const AUTO_AI_SHARE = 0.25;
/** Automatic refunds a UTC day, across every account; past it the admin decides. Real refunds never come this fast. */
export const MAX_AUTO_REFUNDS_PER_DAY = 10;
/** A renewal counts as barely used below this share of the month's AI. */
const BARELY_USED = 0.1;
const DAY = 86_400_000;
/** A second press within this long of the first waits for it (AI waits too, ai.ts). */
const CLAIM_MS = REFUND_CLAIM_MS;
const LIVE = "('active', 'trialing', 'past_due')";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
export const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const date = (ms: number) => new Date(ms).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });

interface Order {
  order_id: string;
  plan: string;
  interval: "month" | "year";
  net_amount: number;
  paid_at: number;
}

/** Every subscription of the account that still renews or runs, a duplicate included. */
async function liveSubscriptions(env: Env, userId: string): Promise<string[]> {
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
  /** full: the button refunds by itself; ask: it asks the admin; asked: already did; none: nothing to refund. */
  kind: "full" | "ask" | "asked" | "none";
  /** full: until when. */
  until: number | null;
}

async function planOrders(env: Env, userId: string): Promise<Order[]> {
  const { results } = await env.DB.prepare(
    "SELECT order_id, plan, interval, net_amount, paid_at FROM plan_orders WHERE user_id = ? ORDER BY paid_at"
  )
    .bind(userId)
    .all<Order>();
  return results;
}

/** When the person had their full refund, on this account or another one of theirs (null = not yet). */
async function fullRefundAt(env: Env, userId: string): Promise<{ at: number; here: boolean } | null> {
  const user = await env.DB.prepare("SELECT email FROM users WHERE id = ?").bind(userId).first<{ email: string }>();
  if (!user) return null;
  const r = await env.DB.prepare(
    "SELECT refunded_at AS at, user_id FROM first_refunds WHERE (user_id = ?1 OR inbox = ?2) AND refunded_at IS NOT NULL ORDER BY user_id = ?1 DESC LIMIT 1"
  )
    .bind(userId, inboxOf(user.email))
    .first<{ at: number; user_id: string }>();
  return r ? { at: r.at, here: r.user_id === userId } : null;
}

/** AI used since the first payment, and a month's allowance on the best plan paid for (dollars). */
async function aiUse(env: Env, userId: string, orders: Order[], now: number): Promise<{ spent: number; monthly: number }> {
  const monthly = Math.max(0, ...orders.map((o) => AI_MONTHLY[o.plan] ?? 0));
  return { monthly, spent: monthly > 0 ? await planSpentSince(env, userId, orders[0].paid_at, now) : 0 };
}

/**
 * What the refund button does for this account now. Throws when the AI use
 * matters and can't be read.
 */
export async function refundOption(env: Env, userId: string, now = Date.now()): Promise<RefundOption> {
  const orders = await planOrders(env, userId);
  const latest = orders.at(-1);
  const had = await fullRefundAt(env, userId);
  if (!latest || (had?.here && latest.paid_at <= had.at)) return { kind: "none", until: null };
  if (await env.DB.prepare("SELECT 1 FROM refund_asks WHERE order_id = ? AND emailed_at IS NOT NULL").bind(latest.order_id).first())
    return { kind: "asked", until: null };
  const until = orders[0].paid_at + REFUND_DAYS * DAY;
  if (had === null && now < until && !orders.some((o) => o.interval === "year") && !(await autoRefundsSpent(env, now)) && !(await isBlocked(env, userId))) {
    const { spent, monthly } = await aiUse(env, userId, orders, now);
    if (monthly === 0 || spent < monthly * AUTO_AI_SHARE) return { kind: "full", until };
  }
  return { kind: "ask", until: null };
}

/** Has today (UTC) had its MAX_AUTO_REFUNDS_PER_DAY automatic refunds already? */
async function autoRefundsSpent(env: Env, now: number): Promise<boolean> {
  const day = Math.floor(now / DAY) * DAY;
  const row = await env.DB.prepare("SELECT count(*) AS n FROM first_refunds WHERE refunded_at >= ?").bind(day).first<{ n: number }>();
  return (row?.n ?? 0) >= MAX_AUTO_REFUNDS_PER_DAY;
}

/** POST /v1/billing/refund */
export async function requestRefund(env: Env, user: User, now = Date.now()): Promise<Response> {
  const open = await env.DB.prepare("SELECT 1 FROM disputes WHERE user_id = ? AND status IN ('needs_response', 'under_review')")
    .bind(user.id)
    .first();
  // Polar refuses refunds of a disputed payment: the bank is deciding it.
  if (open) return json({ error: "Your bank is already looking into this payment, so it can't be refunded here. Write to contact@brewlm.com if you need help." }, 409);
  const option = await refundOption(env, user.id, now).catch((e): RefundOption => {
    console.error(`refund option ${user.id}: ${errorText(e)}`);
    return { kind: "ask", until: null }; // AI use unknown: a person looks at it
  });
  if (option.kind === "none") return json({ error: "There's no plan payment to refund." }, 409);
  if (option.kind === "asked") return json({ result: "asked" });
  let problem: string | undefined;
  if (option.kind === "full") {
    const done = await refundInFull(env, user, now);
    if (done instanceof Response) return done;
    problem = done.problem;
  }
  return askAdmin(env, user, now, problem);
}

/**
 * Refunds every plan payment of the account and ends its plan. Returns the
 * problem instead when Polar wouldn't, for the admin to sort out: the person
 * asking still gets an answer, and never a dead end.
 */
async function refundInFull(env: Env, user: User, now: number): Promise<Response | { problem?: string }> {
  // One statement, so requests at the same moment can't all pass: no other
  // account of the same inbox refunded or being refunded, and today's
  // automatic refunds (those under way included) under the limit.
  const claim = await env.DB.prepare(
    `INSERT INTO first_refunds (user_id, claimed_at, subscriptions, inbox)
     SELECT ?1, ?2, ?3, ?5
     WHERE NOT EXISTS (SELECT 1 FROM first_refunds WHERE inbox = ?5 AND user_id != ?1 AND (refunded_at IS NOT NULL OR claimed_at >= ?4))
       AND (SELECT count(*) FROM first_refunds WHERE user_id != ?1 AND (refunded_at >= ?6 OR (refunded_at IS NULL AND claimed_at >= ?4))) < ?7
     ON CONFLICT (user_id) DO UPDATE SET claimed_at = ?2, subscriptions = ?3
     WHERE first_refunds.refunded_at IS NULL AND first_refunds.claimed_at < ?4`
  )
    .bind(user.id, now, JSON.stringify(await liveSubscriptions(env, user.id)), now - CLAIM_MS, inboxOf(user.email), Math.floor(now / DAY) * DAY, MAX_AUTO_REFUNDS_PER_DAY)
    .run();
  if (claim.meta.changes === 0) {
    const mine = await env.DB.prepare("SELECT 1 AS b FROM first_refunds WHERE user_id = ? AND refunded_at IS NULL AND claimed_at >= ?")
      .bind(user.id, now - CLAIM_MS)
      .first();
    if (mine) return json({ error: "Your refund is already on its way. Give it a minute." }, 409);
    return {}; // another account of theirs, or today's limit: the admin decides
  }

  const orders = await planOrders(env, user.id);
  // A second look at AI use now that the claim holds AI off (ai.ts): spending
  // between the button's check and the claim can't slip through.
  const use = await aiUse(env, user.id, orders, now).catch(() => null);
  if (!use || (use.monthly > 0 && use.spent >= use.monthly * AUTO_AI_SHARE)) {
    await env.DB.prepare("UPDATE first_refunds SET claimed_at = 0 WHERE user_id = ? AND refunded_at IS NULL").bind(user.id).run();
    return {};
  }

  let total = 0;
  try {
    for (const o of orders) {
      // Polar's own count of what's left to refund, so a retry never pays twice.
      const left = Number((await polar(env, `/v1/orders/${encodeURIComponent(o.order_id)}`, undefined, "GET")).refundable_amount);
      if (!Number.isFinite(left)) throw new Error(`order ${o.order_id}: no refundable amount`);
      total += o.net_amount;
      if (left <= 0) continue;
      const refund = await polar(env, "/v1/refunds/", {
        order_id: o.order_id,
        reason: "customer_request",
        amount: left, // before tax: Polar refunds the tax with it
        comment: `Full refund within ${REFUND_DAYS} days, from the app`,
      });
      if (refund.status === "failed" || refund.status === "canceled") throw new Error(`order ${o.order_id}: refund ${String(refund.status)}`);
    }
  } catch (e) {
    console.error(`refund ${user.id}: ${errorText(e)}`);
    return { problem: errorText(e) };
  }
  await env.DB.prepare("UPDATE first_refunds SET refunded_at = ?, net_amount = ? WHERE user_id = ?").bind(now, total, user.id).run();
  const ended = await endRefunded(env, user.id);

  const mails = [
    sendUserEmail(
      env,
      user.email,
      "Your BrewLM refund",
      `We've refunded your BrewLM plan in full: ${dollars(total)}, plus any tax you paid. It goes back to the card you paid with, usually within 10 days depending on your bank.

Your plan has ended and you won't be charged again. Everything on your devices stays where it is.

If something didn't work for you, just reply and tell us. Thanks for trying BrewLM.`
    ),
    sendAdminEmail(
      env,
      `BrewLM: refunded ${user.email}`,
      `${user.email} used the refund button within ${REFUND_DAYS} days of their first payment: ${dollars(total)} before tax (${orders.map((o) => `${o.plan}, ${o.interval}ly, ${o.order_id}`).join("; ")}).

${ended ? "Their plan has ended. Nothing to do." : "Their plan couldn't be ended yet. The server tries again every hour; if it's still active in Polar tomorrow, cancel it there so they aren't charged again."}`
    ),
  ];
  for (const r of await Promise.allSettled(mails)) if (r.status === "rejected") console.error(`refund email: ${errorText(r.reason)}`);
  return json({ result: "refunded" });
}

/** Ends the subscriptions a refund covers. False when Polar couldn't; the cron tries again. */
async function endRefunded(env: Env, userId: string): Promise<boolean> {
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

/** What the policy suggests refunding of the latest payment, in cents before tax, and why. */
export async function suggestRefund(env: Env, userId: string, now = Date.now()): Promise<{ cents: number; why: string } | null> {
  const quote = await refundQuote(env, userId, now);
  if (!quote) return null;
  const left = quote.paidCents - quote.alreadyRefundedCents;
  const had = await fullRefundAt(env, userId);
  const recent = now < quote.paidAt + REFUND_DAYS * DAY;
  const orders = await planOrders(env, userId);
  if (had === null && now < orders[0].paid_at + REFUND_DAYS * DAY) {
    const { spent, monthly } = await aiUse(env, userId, orders, now);
    if (monthly > 0 && spent >= monthly * AUTO_AI_SHARE)
      return {
        cents: left,
        why: `their first payment, less than ${REFUND_DAYS} days old, but they've used $${spent.toFixed(2)} of AI (a month's allowance is $${monthly.toFixed(2)}), so it wasn't refunded automatically. Refunding it in full is usually still cheaper than a dispute; say no if it looks like abuse.`,
      };
    const reason = orders.some((o) => o.interval === "year")
      ? "It's a yearly plan, so it comes to you"
      : (await autoRefundsSpent(env, now))
        ? `Today's automatic refunds reached their limit (${MAX_AUTO_REFUNDS_PER_DAY}), so it comes to you`
        : null;
    if (reason)
      return { cents: left, why: `their first payment, less than ${REFUND_DAYS} days old: refund it in full. ${reason}; say no if it looks like abuse.` };
  }
  if (had === null && recent) {
    if (quote.interval === "year") return { cents: left, why: `a yearly payment less than ${REFUND_DAYS} days old: refund it in full` };
    const monthly = AI_MONTHLY[quote.plan] ?? 0;
    if (monthly === 0 || (await planSpentSince(env, userId, quote.paidAt, now)) < monthly * BARELY_USED)
      return { cents: left, why: `a payment less than ${REFUND_DAYS} days old that was barely used: refund it in full` };
  }
  const again = had !== null ? ` They already had a full refund on ${date(had.at)}${had.here ? "" : ", on another account with the same inbox"}.` : "";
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

async function askAdmin(env: Env, user: User, now: number, problem?: string): Promise<Response> {
  const order = (await planOrders(env, user.id)).at(-1)!;
  await env.DB.prepare("INSERT OR IGNORE INTO refund_asks (order_id, user_id, created_at) VALUES (?, ?, ?)").bind(order.order_id, user.id, now).run();
  const s = await suggestRefund(env, user.id, now).catch((e) => {
    console.error(`refund suggestion ${user.id}: ${errorText(e)}`);
    return null;
  });
  const topups = await suggestTopupRefunds(env, user.id, now).catch((e) => {
    console.error(`refund request top-ups ${user.id}: ${errorText(e)}`);
    return [];
  });
  const advice = problem
    ? `This one should have been refunded in full automatically (first payment, under ${REFUND_DAYS} days old), but Polar said:

  ${problem}

Check each of their orders in Polar first, in case part of it went through, then refund the rest in full.`
    : s
      ? `Suggested: ${dollars(s.cents)} before tax. It's ${s.why}`
      : "No suggestion: the server couldn't work out how much they've used. The daily AI summary or OpenRouter can tell you.";
  try {
    await sendAdminEmail(
      env,
      `BrewLM: ${user.email} asked for a refund`,
      `${user.email} asked for a refund of their ${order.plan} payment (${order.interval}ly, ${dollars(order.net_amount)} before tax, ${date(order.paid_at)}).

${advice}
${topups.length ? `\nThey also bought AI top-ups in the last ${REFUND_DAYS} days. If that's what they mean, refund the unused part:\n${topups.map((t) => `  ${t.order_id}: ${dollars(t.cents)} of ${dollars(t.paid)}`).join("\n")}\n` : ""}
In Polar: Orders → ${order.order_id} → Refund. A refund doesn't end the plan, so cancel the subscription there too if they're leaving. Then write to ${user.email}: the sooner they hear back, the less likely they are to dispute it with their bank.`
    );
  } catch (e) {
    console.error(`refund request email: ${errorText(e)}`);
    return json({ error: "Your request didn't go through. Write to contact@brewlm.com and we'll sort it out." }, 502);
  }
  await env.DB.prepare("UPDATE refund_asks SET emailed_at = ? WHERE order_id = ?").bind(now, order.order_id).run();
  return json({ result: "asked" });
}
