/**
 * The admin's answer to a refund request (refunds.ts), from the link in its email.
 *
 *   GET  /v1/refunds/review?token=   what was asked, the suggestion, and two buttons
 *   POST /v1/refunds/review          { token, action: "approve" | "decline", … }
 *
 * The link's random token is the only key: it's stored hashed, works for
 * REVIEW_DAYS, and decides one request once. Opening it changes nothing, so a
 * mail scanner that follows links can't refund anyone.
 *
 * Approving refunds the amount in Polar, ends the plan and emails the person.
 * What each payment should have left is written down before any money moves,
 * and a retry refunds only down to that: however a try is interrupted, nobody
 * is paid twice.
 */
import { inboxOf, escapeHtml, page, seeOther, sha256 } from "./auth";
import { isBlocked } from "./aiGuard";
import { sendUserEmail } from "./email";
import { polar } from "./polar";
import {
  aiUse,
  cleanText,
  date,
  DAY,
  disputeOpen,
  dollars,
  endRefunded,
  errorText,
  hadRefund,
  isFirstPayment,
  liveSubscriptions,
  planName,
  planOrders,
  REFUND_DAYS,
  REVIEW_DAYS,
  suggestRefund,
  suggestTopupRefunds,
  WHY_MAX,
  type Order,
} from "./refunds";

const PATH = "/v1/refunds/review";
/** A decision going through holds the request this long, then it can be tried again. */
const CLAIM_MS = 2 * 60_000;
/** AI used since the page was opened that's worth another look before refunding (dollars). */
const MORE_AI = 0.1;

interface Ask {
  order_id: string;
  user_id: string;
  email: string;
  created_at: number;
  emailed_at: number | null;
  why: string | null;
  decision: "refunded" | "declined" | null;
  claimed_at: number;
  amount: number | null;
  parts: string | null;
  problem: string | null;
  /** What the admin wants to add to the refund's email, until it's decided. */
  note: string | null;
}
interface Part {
  id: string;
  leave: number;
}

const NOTES: Record<string, string> = {
  amount: "That amount didn't work. Enter dollars, like 8.00, up to the most that can be refunded.",
  ai: "They've used more AI since you opened this page, so the figures below have changed. Nothing was refunded: check them, then decide again.",
  busy: "This one is already going through. Refresh in a minute.",
  dispute: "Nothing was refunded: their bank is looking into this payment now, and Polar can't refund it until that's settled.",
  started: "Part of this refund may already have gone through, so it can't be declined. Finish it instead.",
};

async function askFor(env: Env, token: string, now: number): Promise<Ask | null> {
  if (!token || token.length > 100) return null;
  const ask = await env.DB.prepare("SELECT a.*, u.email FROM refund_asks a JOIN users u ON u.id = a.user_id WHERE a.token_hash = ?")
    .bind(await sha256(token))
    .first<Ask>();
  return ask?.emailed_at && now < ask.emailed_at + REVIEW_DAYS * DAY ? ask : null;
}

const orderPath = (id: string) => `/v1/orders/${encodeURIComponent(id)}`;

/** Polar's own count of what a payment has left to refund, in cents before tax. */
async function leftOf(env: Env, id: string): Promise<number> {
  const left = Number((await polar(env, orderPath(id), undefined, "GET")).refundable_amount);
  if (!Number.isFinite(left)) throw new Error(`order ${id}: no refundable amount`);
  return Math.max(0, left);
}

/**
 * The payments one request covers, newest first, with what's left of each:
 * everything paid when it's about a first payment (an upgrade since is part of
 * it), otherwise the payment asked about and any renewal since.
 */
async function covered(env: Env, ask: Ask): Promise<{ order: Order; left: number }[]> {
  const orders = await planOrders(env, ask.user_id);
  const about = orders.find((o) => o.order_id === ask.order_id);
  if (!about) return [];
  const first = isFirstPayment(orders, await hadRefund(env, ask.user_id), ask.created_at);
  const chosen = orders.filter((o) => first || o.paid_at >= about.paid_at).reverse();
  return Promise.all(chosen.map(async (order) => ({ order, left: await leftOf(env, order.order_id) })));
}

/* ---------------------------------- page ---------------------------------- */

const FIELD = "box-sizing:border-box;width:100%;padding:9px 11px;border:1px solid #b9a89a;border-radius:10px;background:transparent;color:inherit;font:inherit";
const show = (title: string, body: string) => {
  const res = page(title, body);
  // The address holds the token: links out of here mustn't carry it.
  res.headers.set("referrer-policy", "no-referrer");
  return res;
};
const row = (label: string, value: string) =>
  `<p style="display:flex;justify-content:space-between;gap:16px;margin:6px 0"><span>${label}</span><b style="text-align:right;overflow-wrap:anywhere">${value}</b></p>`;
const warn = (text: string) => `<p style="color:#c2410c">${escapeHtml(text)}</p>`;

async function reviewPage(env: Env, ask: Ask, token: string, note: string, now: number): Promise<Response> {
  const email = escapeHtml(ask.email);
  if (ask.decision === "declined") return show("Declined", `<h1>Declined</h1><p>${email} has your answer by email. Their plan carries on as it was.</p>`);
  if (ask.decision === "refunded") {
    const ending = await env.DB.prepare("SELECT 1 FROM first_refunds WHERE user_id = ? AND refunded_at IS NOT NULL AND ended_at IS NULL")
      .bind(ask.user_id)
      .first();
    return show(
      "Refunded",
      `<h1>Refunded ${dollars(ask.amount ?? 0)}</h1>
       <p>It's on its way to ${email}, plus the tax they paid on it.</p>
       <p>${ending ? "Their plan couldn't be ended yet. The server tries again every hour; if it's still active in Polar tomorrow, cancel it there so they aren't charged again." : "Their plan has ended and they won't be charged again."}</p>
       ${ask.problem ? warn(ask.problem) : "<p>They've had an email about it.</p>"}`
    );
  }
  if (now < ask.claimed_at + CLAIM_MS) return show("Going through", `<h1>Going through…</h1><p>Refresh this page in a minute.</p>`);

  const token_ = `<input type="hidden" name="token" value="${escapeHtml(token)}">`;
  const noteBox = `<label style="display:block;margin-top:14px">Add a note (optional, goes in the email to them)<textarea name="message" rows="3" maxlength="${WHY_MAX}" style="${FIELD};margin-top:6px">${escapeHtml(ask.note ?? "")}</textarea></label>`;
  const said = `${Object.hasOwn(NOTES, note) ? warn(NOTES[note]) : ""}${ask.problem ? warn(ask.problem) : ""}`;
  if (ask.parts)
    return show(
      "Finish this refund",
      `<h1>Finish this refund?</h1>${said}
       <p>The last try to refund ${email} <b>${dollars(ask.amount ?? 0)}</b> stopped partway. Trying again never refunds more than that in all.</p>
       <form method="post" action="${PATH}" style="text-align:left">${token_}${noteBox}<button type="submit" name="action" value="approve" style="width:100%">Finish the refund</button></form>
       <p style="font-size:13px;margin-top:18px">If it keeps failing, do it in Polar: Orders → ${escapeHtml(ask.order_id)}. Cancel their subscription there too.</p>`
    );

  let payments: Awaited<ReturnType<typeof covered>>;
  try {
    payments = await covered(env, ask);
  } catch (e) {
    console.error(`refund review ${ask.user_id}: ${errorText(e)}`);
    return show("Try again", `<h1>Polar isn't answering</h1><p>Nothing has changed. Refresh this page in a minute.</p>`);
  }
  const most = payments.reduce((n, p) => n + p.left, 0);
  if (most === 0)
    return show(
      "Already refunded",
      `<h1>Nothing left to refund</h1><p>Polar says ${email}'s payment has already been refunded. If they're leaving, check in Polar that their subscription is cancelled too.</p>`
    );
  const orders = await planOrders(env, ask.user_id);
  const [s, use, topups, blocked] = await Promise.all([
    suggestRefund(env, ask.user_id, now, ask.created_at).catch(() => null),
    aiUse(env, ask.user_id, payments.map((p) => p.order).reverse(), now).catch(() => null),
    suggestTopupRefunds(env, ask.user_id, now).catch(() => []),
    isBlocked(env, ask.user_id),
  ]);
  const suggested = s ? Math.min(s.cents, most) : null;
  const first = isFirstPayment(orders, await hadRefund(env, ask.user_id), ask.created_at);
  return show(
    "Refund request",
    `<h1>Refund request</h1>${said}
     <div style="text-align:left">
       ${row("From", email)}
       ${row("Asked", date(ask.created_at))}
       ${payments.map(({ order: o, left }) => row(`Paid ${date(o.paid_at)}`, `${dollars(o.net_amount)} · ${escapeHtml(planName(o.plan))}, ${o.interval}ly${left < o.net_amount ? ` (${dollars(left)} left)` : ""}`)).join("")}
       ${use && use.monthly > 0 ? row("AI used since", `$${use.spent.toFixed(2)} ($${use.monthly.toFixed(2)} a month)`) : ""}
       ${ask.why ? `<p style="margin-top:14px">What went wrong, in their words:</p><p style="white-space:pre-wrap;overflow-wrap:anywhere;border-left:3px solid #c2410c;padding-left:12px">${escapeHtml(ask.why)}</p>` : ""}
       ${blocked ? warn("BrewLM AI is blocked on this account.") : ""}
       <p style="margin-top:14px">${s ? `<b>Suggested: ${suggested === 0 ? "no refund" : dollars(suggested!)}.</b> It's ${escapeHtml(s.why)}` : "No suggestion: the server couldn't work out how much AI they've used. Refresh to try again."}</p>
       ${topups.some((t) => t.cents > 0) ? `<p>They also bought AI top-ups in the last ${REFUND_DAYS} days. This page doesn't refund those; the unused part, to refund in Polar:</p>${topups.filter((t) => t.cents > 0).map((t) => row(escapeHtml(t.order_id), `${dollars(t.cents)} of ${dollars(t.paid)}`)).join("")}` : ""}
     </div>
     <form method="post" action="${PATH}" style="text-align:left;margin-top:18px">${token_}
       <input type="hidden" name="ai" value="${use ? use.spent.toFixed(4) : ""}">
       <label>Refund in dollars, before tax (up to ${dollars(most)})<input name="amount" inputmode="decimal" autocomplete="off" required value="${suggested ? (suggested / 100).toFixed(2) : ""}" style="${FIELD};margin-top:6px"></label>
       ${noteBox}
       <button type="submit" name="action" value="approve" style="width:100%">Refund and end their plan</button>
       <p style="font-size:13px">Polar adds the tax back. They get an email, and this can't be undone.</p>
     </form>
     <details style="text-align:left;margin-top:18px"><summary style="cursor:pointer">Decline instead</summary>
       ${first ? warn(`Your terms normally refund a first payment in full within ${REFUND_DAYS} days, and in the EU and UK it can be their legal right.`) : ""}
       <form method="post" action="${PATH}">${token_}
         <label>Why (goes in the email to them)<textarea name="reason" rows="3" required maxlength="${WHY_MAX}" style="${FIELD};margin-top:6px"></textarea></label>
         <button type="submit" name="action" value="decline" style="background:#6b5a4d">Decline and email them</button>
       </form>
     </details>`
  );
}

/* -------------------------------- decisions ------------------------------- */

/** "$1,234.5" → 123450; null when it isn't an amount of dollars. */
export function parseCents(v: string): number | null {
  const t = v.trim().replace(/^\$\s*/, "").replace(/,(?=\d{3}(\D|$))/g, "");
  return /^\d{1,6}(\.\d{1,2})?$/.test(t) ? Math.round(Number(t) * 100) : null;
}

/** Takes the request for one decision; null when another has it, or it's decided. */
const claim = (env: Env, ask: Ask, now: number) =>
  env.DB.prepare("UPDATE refund_asks SET claimed_at = ?1 WHERE order_id = ?2 AND decision IS NULL AND claimed_at <= ?3 RETURNING amount, parts")
    .bind(now, ask.order_id, now - CLAIM_MS)
    .first<{ amount: number | null; parts: string | null }>();

const release = (env: Env, ask: Ask, problem: string) =>
  env.DB.prepare("UPDATE refund_asks SET claimed_at = 0, problem = ? WHERE order_id = ?").bind(problem, ask.order_id).run();

/** Refunds, ends the plan, tells the person. Returns a NOTES key when it didn't start. */
async function approve(env: Env, ask: Ask, form: FormData, now: number): Promise<string> {
  // Saved first, so the note is still there if this try goes back to the page.
  const message = form.has("message") ? cleanText(form.get("message")) : (ask.note ?? "");
  if (message !== (ask.note ?? ""))
    await env.DB.prepare("UPDATE refund_asks SET note = ? WHERE order_id = ? AND decision IS NULL").bind(message || null, ask.order_id).run();
  if (await disputeOpen(env, ask.user_id)) return "dispute";
  let amount = ask.amount ?? 0;
  let parts: Part[] = [];
  if (!ask.parts) {
    let payments: Awaited<ReturnType<typeof covered>>;
    try {
      payments = await covered(env, ask);
    } catch (e) {
      console.error(`refund review ${ask.user_id}: ${errorText(e)}`);
      return ""; // the page says Polar isn't answering
    }
    const cents = parseCents(String(form.get("amount") ?? ""));
    if (!cents || cents > payments.reduce((n, p) => n + p.left, 0)) return "amount";
    // Nobody spends the AI between the look and the click and gets it back too.
    const seen = parseFloat(String(form.get("ai") ?? ""));
    const use = await aiUse(env, ask.user_id, payments.map((p) => p.order).reverse(), now).catch(() => null);
    if (use && Number.isFinite(seen) && use.spent > seen + MORE_AI) return "ai";
    amount = cents;
    let rest = cents;
    for (const { order, left } of payments) {
      const take = Math.min(rest, left);
      if (take > 0) parts.push({ id: order.order_id, leave: left - take });
      rest -= take;
    }
  }

  const held = await claim(env, ask, now);
  if (!held) return "busy";
  if (held.parts) {
    // An earlier try's amounts stand, whatever this form says.
    parts = JSON.parse(held.parts) as Part[];
    amount = held.amount ?? 0;
  } else {
    await env.DB.prepare("UPDATE refund_asks SET amount = ?, parts = ? WHERE order_id = ?").bind(amount, JSON.stringify(parts), ask.order_id).run();
  }

  try {
    for (const { id, leave } of parts) {
      const take = (await leftOf(env, id)) - leave;
      if (take <= 0) continue;
      const refund = await polar(env, "/v1/refunds/", {
        order_id: id,
        reason: "customer_request",
        amount: take, // before tax: Polar refunds the tax with it
        comment: "Approved from the review page",
      });
      if (refund.status === "failed" || refund.status === "canceled") throw new Error(`order ${id}: refund ${String(refund.status)}`);
    }
  } catch (e) {
    console.error(`refund ${ask.user_id}: ${errorText(e)}`);
    await release(env, ask, `Polar said: ${errorText(e)}`);
    return "";
  }
  await env.DB.batch([
    env.DB.prepare("UPDATE refund_asks SET decision = 'refunded', decided_at = ?, why = NULL, note = NULL, problem = NULL WHERE order_id = ?").bind(now, ask.order_id),
    env.DB.prepare(
      `INSERT INTO first_refunds (user_id, inbox, claimed_at, subscriptions, net_amount, refunded_at) VALUES (?1, ?2, ?3, ?4, ?5, ?3)
       ON CONFLICT (user_id) DO UPDATE SET inbox = ?2, claimed_at = ?3, subscriptions = ?4, net_amount = ?5, refunded_at = ?3, ended_at = NULL`
    ).bind(ask.user_id, inboxOf(ask.email), now, JSON.stringify(await liveSubscriptions(env, ask.user_id)), amount),
  ]);
  await endRefunded(env, ask.user_id);
  try {
    await sendUserEmail(
      env,
      ask.email,
      "Your BrewLM refund",
      `We've refunded ${dollars(amount)} of what you paid for BrewLM, plus the tax on it. It goes back to the card you paid with, usually within 10 days depending on your bank.

Your plan has ended and you won't be charged again. Everything on your devices stays where it is.${message ? `\n\n${message}` : ""}

If something didn't work for you, just reply and tell us. Thanks for trying BrewLM.`
    );
  } catch (e) {
    console.error(`refund email: ${errorText(e)}`);
    await env.DB.prepare("UPDATE refund_asks SET problem = ? WHERE order_id = ?")
      .bind("The email telling them didn't send, so write to them yourself.", ask.order_id)
      .run();
  }
  return "";
}

/** Tells the person no, in the admin's words. */
async function decline(env: Env, ask: Ask, form: FormData, now: number): Promise<string> {
  const held = await claim(env, ask, now);
  if (!held) return "busy";
  if (held.parts) {
    await release(env, ask, ask.problem ?? "");
    return "started";
  }
  const reason = cleanText(form.get("reason"));
  try {
    await sendUserEmail(
      env,
      ask.email,
      "About your BrewLM refund request",
      `Thanks for getting in touch. We looked at your refund request from ${date(ask.created_at)}, and we can't refund this payment.${reason ? `\n\n${reason}` : ""}

Your plan carries on as it is. You can cancel any time in BrewLM under Settings → Sync, and keep it until the end of the period you've paid for.

If we've got something wrong, or there's a problem we can fix, just reply to this email.`
    );
  } catch (e) {
    console.error(`refund answer email: ${errorText(e)}`);
    await release(env, ask, "Your answer didn't send, so nothing has changed. Try again in a minute.");
    return "";
  }
  await env.DB.prepare("UPDATE refund_asks SET decision = 'declined', decided_at = ?, why = NULL, note = NULL, problem = NULL WHERE order_id = ?")
    .bind(now, ask.order_id)
    .run();
  return "";
}

/** GET shows the request; POST decides it, then goes back to the page, which says how it went. */
export async function reviewRefund(req: Request, env: Env, now = Date.now()): Promise<Response> {
  const url = new URL(req.url);
  const form = req.method === "POST" ? await req.formData().catch(() => new FormData()) : null;
  const token = form ? String(form.get("token") ?? "") : (url.searchParams.get("token") ?? "");
  const ask = await askFor(env, token, now);
  if (!ask)
    return show("Link expired", `<h1>This link doesn't work any more</h1><p>To refund someone without it, open their order in Polar, and cancel their subscription there too.</p>`);
  if (!form) return reviewPage(env, ask, token, url.searchParams.get("note") ?? "", now);
  const action = form.get("action");
  const note = ask.decision ? "" : action === "approve" ? await approve(env, ask, form, now) : action === "decline" ? await decline(env, ask, form, now) : "";
  return seeOther(`${PATH}?token=${encodeURIComponent(token)}${note ? `&note=${note}` : ""}`);
}
