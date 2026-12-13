/**
 * Payment disputes (chargebacks), from Polar's dispute.created and
 * dispute.updated webhooks.
 *
 * The first time a dispute is seen, the account's BrewLM AI is turned off, it
 * can't buy anything more, and its plans stop renewing: charging someone who
 * disputes invites the next dispute. Unblocking (POST /v1/admin/ai/block) is
 * the admin's call and sticks; later updates of the same dispute don't block
 * again. The admin is emailed at each change of status, with the deadline and
 * what the server knows about the account, as evidence.
 */
import { planSpentSince } from "./ai";
import { sendAdminEmail } from "./email";
import { dollars, stopRenewals } from "./refunds";

interface PolarDispute {
  id: string;
  status: string;
  amount: number;
  currency?: string;
  reason?: string | null;
  evidence_due_by?: string | null;
  order_id?: string | null;
  created_at: string;
  modified_at?: string | null;
  customer?: { email?: string | null; external_id?: string | null } | null;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const when = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/** The account a dispute is about: Polar's external id, or whoever paid the order. */
async function accountOf(env: Env, d: PolarDispute): Promise<{ id: string; email: string; created_at: number } | null> {
  return env.DB.prepare(
    `SELECT id, email, created_at FROM users WHERE id = ?1
       OR id = (SELECT user_id FROM plan_orders WHERE order_id = ?2) OR id = (SELECT user_id FROM ai_topups WHERE order_id = ?2)
     ORDER BY id = ?1 DESC LIMIT 1`
  )
    .bind(d.customer?.external_id ?? "", d.order_id ?? "")
    .first();
}

const NEXT: Record<string, (d: PolarDispute) => string> = {
  early_warning: () =>
    "The bank has warned that this may become a dispute. If Polar hasn't refunded it already, refunding it now may stop that.",
  prevented: () => "Polar refunded it before it became a dispute. Nothing to do.",
  needs_response: (d) =>
    `Answer it in Polar${d.evidence_due_by ? ` by ${when(Date.parse(d.evidence_due_by))}` : ""}, or it's lost. Polar's dispute fee is charged either way, so for a small monthly payment it's usually simplest to accept. For a yearly one, send the history below as evidence.`,
  under_review: () => "Your answer is with the bank. Nothing to do.",
  won: () => "You won: the payment is yours again (Polar keeps its dispute fee). The account stays blocked until you unblock it.",
  lost: () => "The payment went back to the customer. The account stays blocked.",
};

/** What the server knows about the account's use, to send as evidence. */
async function history(env: Env, user: { id: string; created_at: number }, now: number): Promise<string> {
  const [orders, topups, devices] = await Promise.all([
    env.DB.prepare("SELECT order_id, plan, interval, net_amount, paid_at FROM plan_orders WHERE user_id = ? ORDER BY paid_at")
      .bind(user.id)
      .all<{ order_id: string; plan: string; interval: string; net_amount: number; paid_at: number }>(),
    env.DB.prepare("SELECT count(*) AS n FROM ai_topups WHERE user_id = ?").bind(user.id).first<{ n: number }>(),
    env.DB.prepare("SELECT count(*) AS n, max(last_used_at) AS last FROM sessions WHERE user_id = ?").bind(user.id).first<{ n: number; last: number | null }>(),
  ]);
  const ai = await planSpentSince(env, user.id, user.created_at, now).catch(() => null);
  return [
    `  Account made:     ${when(user.created_at)} (email confirmed by a sign-in link)`,
    `  Devices signed in: ${devices?.n ?? 0}${devices?.last ? `, last used ${when(devices.last)}` : ""}`,
    `  AI used:          ${ai === null ? "unknown" : `$${ai.toFixed(2)} of the plan's allowance`}`,
    `  AI top-ups:       ${topups?.n ?? 0}`,
    `  Plan payments:    ${orders.results.length || "none on record"}`,
    ...orders.results.map((o) => `    ${when(o.paid_at)}  ${o.plan} (${o.interval}ly)  ${dollars(o.net_amount)}  ${o.order_id}`),
  ].join("\n");
}

/** A dispute webhook. */
export async function disputeEvent(env: Env, d: PolarDispute, now = Date.now()): Promise<Response> {
  const user = await accountOf(env, d);
  const updated = Date.parse(d.modified_at ?? d.created_at) || now;
  // In one transaction: block only when this dispute is new, then record it
  // (newest state wins; deliveries can arrive out of order).
  await env.DB.batch([
    ...(user
      ? [
          env.DB.prepare(
            `INSERT INTO ai_blocks (user_id, reason, created_at, purchases)
             SELECT ?1, ?2, ?3, 1 WHERE NOT EXISTS (SELECT 1 FROM disputes WHERE id = ?4)
             ON CONFLICT (user_id) DO UPDATE SET purchases = 1`
          ).bind(user.id, `payment dispute ${d.id}`, now, d.id),
        ]
      : []),
    env.DB.prepare(
      `INSERT INTO disputes (id, user_id, order_id, status, amount, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at WHERE excluded.updated_at >= disputes.updated_at`
    ).bind(d.id, user?.id ?? null, d.order_id ?? null, d.status, d.amount, Date.parse(d.created_at) || now, updated),
  ]);
  const row = await env.DB.prepare("SELECT status, notified_status FROM disputes WHERE id = ?")
    .bind(d.id)
    .first<{ status: string; notified_status: string | null }>();
  // An older delivery arriving late, or a status already reported.
  if (!row || row.status !== d.status || row.notified_status === d.status) return json({ ok: true });

  const first = row.notified_status === null;
  let renewals = "";
  if (user && first)
    try {
      await stopRenewals(env, user.id);
      renewals = "its plan won't renew";
    } catch (e) {
      console.error(`dispute ${d.id}: ${errorText(e)}`);
      renewals = "BUT ITS PLAN COULDN'T BE STOPPED FROM RENEWING: cancel it in Polar, or it will be charged again";
    }
  const who = user?.email ?? d.customer?.email ?? "an unknown customer";
  const text = `${who}: ${dollars(d.amount)}${d.currency ? ` ${d.currency.toUpperCase()}` : ""}${d.reason ? `, reason given: ${d.reason}` : ""}
Status: ${d.status.replace(/_/g, " ")}
Dispute ${d.id}${d.order_id ? `, order ${d.order_id}` : ""}

${NEXT[d.status]?.(d) ?? "See the dispute in Polar."}
${
  user
    ? `${first ? `\nBrewLM has turned off this account's AI and its purchases, and ${renewals}.\n` : ""}
To unblock it:
curl -X POST ${env.PUBLIC_URL.replace(/\/$/, "")}/v1/admin/ai/block -H "authorization: Bearer $ADMIN_TOKEN" -d '{"email":"${user.email}","blocked":false}'

What BrewLM knows about the account:
${await history(env, user, now)}`
    : "\nNo BrewLM account matches it, so nothing was blocked."
}`;
  try {
    await sendAdminEmail(env, `BrewLM: payment dispute, ${d.status.replace(/_/g, " ")} (${who})`, text);
  } catch (e) {
    // The deadline matters: let Polar deliver it again.
    console.error(`dispute email ${d.id}: ${errorText(e)}`);
    return json({ error: "try again" }, 503);
  }
  await env.DB.prepare("UPDATE disputes SET notified_status = ? WHERE id = ?").bind(d.status, d.id).run();
  return json({ ok: true });
}
