import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { sha256, type User } from "../src/auth";
import { finishRefunds, inboxOf, MAX_AUTO_REFUNDS_PER_DAY, refundOption, requestRefund, suggestRefund, suggestTopupRefunds } from "../src/refunds";
import { AI_CONFIG } from "../src/aiConfig";

const DAY = 86_400_000;
const admin = { authorization: "Bearer admin-test-token" };

const call = (path: string, init?: RequestInit & { session?: string }) =>
  exports.default.fetch(`https://sync.test${path}`, {
    ...init,
    headers: { ...(init?.session ? { authorization: `Bearer ${init.session}` } : {}), ...((init?.headers as Record<string, string>) ?? {}) },
  });
const post = async (session: string, path: string, body: unknown = {}) => {
  const res = await call(path, { method: "POST", session, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as { ok?: boolean; result?: string; error?: string; url?: string } };
};
const me = async (session: string) =>
  (await (await call("/v1/me", { session })).json()) as {
    plan: string;
    cancelAtPeriodEnd: boolean;
    refund: { kind: string; until: number | null } | null;
  };

/** A signed-in account whose free trial is over. */
async function account(name: string): Promise<{ session: string; id: string; email: string }> {
  const id = `user-${name}`;
  const session = `session-${name}`;
  const email = `${name}@example.com`;
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO users (id, email, created_at, trial_ends_at) VALUES (?, ?, ?, ?)").bind(id, email, now - 60 * DAY, now - 46 * DAY),
    env.DB.prepare("INSERT INTO sessions (token_hash, user_id, created_at, last_used_at) VALUES (?, ?, ?, ?)").bind(await sha256(session), id, now, now),
  ]);
  return { session, id, email };
}

async function send(type: string, data: Record<string, unknown>) {
  const body = JSON.stringify({ type, data });
  const id = crypto.randomUUID();
  const ts = Math.floor(Date.now() / 1000);
  const raw = Uint8Array.from(atob("dGVzdC1zZWNyZXQtdGVzdC1zZWNyZXQ="), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${ts}.${body}`)))));
  return call("/v1/webhooks/polar", {
    method: "POST",
    body,
    headers: { "webhook-id": id, "webhook-timestamp": String(ts), "webhook-signature": `v1,${sig}` },
  });
}

let clock = Date.parse("2026-11-01T00:00:00Z");
async function subscribe(userId: string, product: string, sub = `sub-${userId}`) {
  clock += 1000;
  const res = await send("subscription.updated", {
    id: sub,
    status: "active",
    product_id: product,
    current_period_end: new Date(Date.now() + 20 * DAY).toISOString(),
    cancel_at_period_end: false,
    created_at: "2026-10-01T00:00:00Z",
    modified_at: new Date(clock).toISOString(),
    metadata: {},
    customer: { external_id: userId },
  });
  expect(res.status).toBe(200);
}
async function pay(userId: string, product: string, orderId: string, cents: number, daysAgo: number) {
  await fetch("https://polar.test/__order", { method: "POST", body: JSON.stringify({ id: orderId, refundable: cents }) });
  const res = await send("order.paid", {
    id: orderId,
    status: "paid",
    paid: true,
    product_id: product,
    net_amount: cents,
    refunded_amount: 0,
    created_at: new Date(Date.now() - daysAgo * DAY).toISOString(),
    customer: { external_id: userId },
  });
  expect(res.status).toBe(200);
}
type Call = { method: string; path: string; body: Record<string, unknown> };
const calls = async (has: string) =>
  ((await (await fetch("https://polar.test/__calls")).json()) as Call[]).filter((c) => c.path.includes(has) || c.body?.order_id === has);

describe("cancelling", () => {
  it("stops every subscription renewing, keeps the plan, and can be undone", async () => {
    const a = await account("cancel");
    expect((await post(a.session, "/v1/billing/cancel")).status).toBe(409);
    await subscribe(a.id, "prod-pro-m");
    await subscribe(a.id, "prod-sync-m", `sub2-${a.id}`); // a duplicate would go on charging
    expect((await post(a.session, "/v1/billing/cancel")).status).toBe(200);
    expect((await calls(`sub-${a.id}`)).at(-1)).toMatchObject({ method: "PATCH", body: { cancel_at_period_end: true } });
    expect((await calls(`sub2-${a.id}`)).at(-1)).toMatchObject({ method: "PATCH", body: { cancel_at_period_end: true } });
    expect(await me(a.session)).toMatchObject({ plan: "pro", cancelAtPeriodEnd: true });

    expect((await post(a.session, "/v1/billing/cancel", { resume: true })).status).toBe(200);
    expect((await calls(`sub-${a.id}`)).at(-1)).toMatchObject({ body: { cancel_at_period_end: false } });
    expect((await me(a.session)).cancelAtPeriodEnd).toBe(false);
  });

  it("needs a signed-in account", async () => {
    expect((await call("/v1/billing/cancel", { method: "POST" })).status).toBe(401);
    expect((await call("/v1/billing/refund", { method: "POST" })).status).toBe(401);
  });
});

describe("the refund button", () => {
  it("refunds a new subscriber in full, ends the plan, and does it once", async () => {
    const a = await account("refund-new");
    await subscribe(a.id, "prod-max-m");
    await pay(a.id, "prod-sync-m", "order-new-1", 500, 5);
    await pay(a.id, "prod-max-m", "order-new-2", 2000, 2); // an upgrade since
    const before = await me(a.session);
    expect(before.refund?.kind).toBe("full");
    expect(before.refund!.until).toBeGreaterThan(Date.now() + 8 * DAY);

    // Two presses at once refund once.
    const both = await Promise.all([post(a.session, "/v1/billing/refund"), post(a.session, "/v1/billing/refund")]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    for (const [order, amount] of [["order-new-1", 500], ["order-new-2", 2000]] as const) {
      const refunds = await calls(order);
      expect(refunds).toHaveLength(1);
      expect(refunds[0].body).toMatchObject({ order_id: order, amount, reason: "customer_request" });
      expect(refunds[0].body).not.toHaveProperty("revoke_benefits"); // Polar refuses it for subscriptions
    }
    expect((await calls(`sub-${a.id}`)).at(-1)!.method).toBe("DELETE");
    expect((await me(a.session)).plan).toBe("none");
    expect((await post(a.session, "/v1/billing/refund")).status).toBe(409);

    // Back again: no second automatic refund, but asking still works.
    await subscribe(a.id, "prod-pro-m", `sub-again-${a.id}`);
    await pay(a.id, "prod-pro-m", "order-new-3", 1200, -1 / 24);
    expect((await me(a.session)).refund?.kind).toBe("ask");
    expect((await post(a.session, "/v1/billing/refund")).body.result).toBe("asked");
    expect(await calls("order-new-3")).toHaveLength(0);
    expect((await suggestRefund(env, a.id))!.why).toMatch(/already had a full refund/);
  });

  it("leaves yearly plans to the admin, suggesting a full refund", async () => {
    const a = await account("refund-yearly");
    await subscribe(a.id, "prod-pro-y");
    await pay(a.id, "prod-pro-y", "order-yearly", 9999, 2);
    expect((await me(a.session)).refund?.kind).toBe("ask");
    expect(await suggestRefund(env, a.id)).toMatchObject({ cents: 9999, why: expect.stringMatching(/yearly plan/) });
    expect((await post(a.session, "/v1/billing/refund")).body.result).toBe("asked");
    expect(await calls("order-yearly")).toHaveLength(0);
  });

  it("leaves it to the admin once today's automatic refunds reach their limit", async () => {
    const now = Date.now();
    const fillers = [];
    for (let i = 0; i < MAX_AUTO_REFUNDS_PER_DAY; i++) fillers.push((await account(`cap-filler-${i}`)).id);
    const filler = fillers.map((id, i) =>
      env.DB.prepare(
        "INSERT INTO first_refunds (user_id, claimed_at, subscriptions, inbox, refunded_at, net_amount) VALUES (?, ?, '[]', ?, ?, 500)"
      ).bind(id, now, `cap-filler-${i}@example.com`, now)
    );
    await env.DB.batch(filler);
    const a = await account("refund-capped");
    await subscribe(a.id, "prod-pro-m");
    await pay(a.id, "prod-pro-m", "order-capped", 1200, 2);
    expect((await me(a.session)).refund?.kind).toBe("ask");
    expect(await suggestRefund(env, a.id)).toMatchObject({ cents: 1200, why: expect.stringMatching(/reached their limit/) });
    expect((await post(a.session, "/v1/billing/refund")).body.result).toBe("asked");
    expect(await calls("order-capped")).toHaveLength(0);
    await env.DB.prepare("UPDATE first_refunds SET refunded_at = NULL, claimed_at = 0 WHERE user_id LIKE 'user-cap-filler-%'").run();
  });

  it("refunds one account of an inbox when several ask at the same moment", async () => {
    const accts = [await account("same+1"), await account("same+2"), await account("same+3")];
    for (const [i, a] of accts.entries()) {
      await subscribe(a.id, "prod-pro-m");
      await pay(a.id, "prod-pro-m", `order-same-${i}`, 1200, 2);
    }
    const results = await Promise.all(accts.map((a) => post(a.session, "/v1/billing/refund")));
    expect(results.map((r) => r.body.result).sort()).toEqual(["asked", "asked", "refunded"]);
    let refunded = 0;
    for (let i = 0; i < accts.length; i++) refunded += (await calls(`order-same-${i}`)).filter((c) => c.path.includes("/v1/refunds")).length;
    expect(refunded).toBe(1);
  });

  it("keeps to today's limit when the last automatic refunds are asked for at the same moment", async () => {
    const now = Date.now();
    // Today's real refunds from earlier tests count too: fill up to one short of the limit.
    const today = await env.DB.prepare("SELECT count(*) AS n FROM first_refunds WHERE refunded_at >= ?")
      .bind(Math.floor(now / DAY) * DAY)
      .first<{ n: number }>();
    const fillers = [];
    for (let i = 0; i < MAX_AUTO_REFUNDS_PER_DAY - 1 - today!.n; i++) fillers.push((await account(`race-filler-${i}`)).id);
    await env.DB.batch(
      fillers.map((id, i) =>
        env.DB.prepare(
          "INSERT INTO first_refunds (user_id, claimed_at, subscriptions, inbox, refunded_at, net_amount) VALUES (?, ?, '[]', ?, ?, 500)"
        ).bind(id, now, `race-filler-${i}@example.com`, now)
      )
    );
    const a = await account("race-a");
    const b = await account("race-b");
    for (const [x, o] of [[a, "order-race-a"], [b, "order-race-b"]] as const) {
      await subscribe(x.id, "prod-pro-m");
      await pay(x.id, "prod-pro-m", o, 1200, 2);
    }
    try {
      const results = await Promise.all([post(a.session, "/v1/billing/refund"), post(b.session, "/v1/billing/refund")]);
      expect(results.map((r) => r.body.result).sort()).toEqual(["asked", "refunded"]);
    } finally {
      await env.DB.prepare("UPDATE first_refunds SET refunded_at = NULL, claimed_at = 0 WHERE user_id LIKE 'user-race-%'").run();
    }
  });

  it("holds BrewLM AI off while a plan is being refunded", async () => {
    const a = await account("refund-ai-hold");
    await env.DB.prepare("INSERT INTO first_refunds (user_id, claimed_at, subscriptions, inbox) VALUES (?, ?, '[]', ?)")
      .bind(a.id, Date.now(), inboxOf(a.email))
      .run();
    const res = await call("/v1/ai/openrouter/embeddings", {
      method: "POST",
      session: a.session,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: AI_CONFIG.roles.embedding.model, input: "hi", dimensions: 512 }),
    });
    expect(res.status).toBe(403);
    expect(await res.text()).toMatch(/being refunded/);
    await env.DB.prepare("UPDATE first_refunds SET claimed_at = 0 WHERE user_id = ?").bind(a.id).run();
  });

  it("leaves it to the admin once a first week's AI is used", async () => {
    const a = await account("refund-heavy");
    await subscribe(a.id, "prod-pro-m");
    await pay(a.id, "prod-pro-m", "order-heavy", 1200, 2);
    const spend = (dollars: number) =>
      env.DB.prepare("UPDATE ai_accounts SET cap = 4, carried = ?, key_hash = NULL WHERE user_id = ?").bind(dollars, a.id).run();
    await spend(0.99);
    expect((await me(a.session)).refund?.kind).toBe("full");
    await spend(1);
    expect((await me(a.session)).refund?.kind).toBe("ask");
    expect(await suggestRefund(env, a.id)).toMatchObject({ cents: 1200, why: expect.stringMatching(/used \$1\.00 of AI/) });
    expect((await post(a.session, "/v1/billing/refund")).body.result).toBe("asked");
    expect(await calls("order-heavy")).toHaveLength(0);
    expect((await me(a.session)).plan).toBe("pro");
  });

  it("moves no money when the AI use can't be read", async () => {
    const a = await account("refund-unread");
    await subscribe(a.id, "prod-pro-m");
    await pay(a.id, "prod-pro-m", "order-unread", 1200, 2);
    const prepare = (q: string) => {
      if (q.includes("FROM ai_spend")) throw new Error("down");
      return env.DB.prepare(q);
    };
    const broken = { ...env, DB: { prepare } } as unknown as Env;
    const user = (await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(a.id).first<User>())!;
    const res = await requestRefund(broken, user);
    expect(await res.json()).toEqual({ result: "asked" }); // the request still reaches the admin
    expect(await calls("order-unread")).toHaveLength(0);
  });

  it("counts one inbox as one person, whatever alias it signs up with", async () => {
    expect(inboxOf("Jo.Smith+brew2@googlemail.com")).toBe("josmith@gmail.com");
    expect(inboxOf("jo.smith+x@uni.edu")).toBe("jo.smith@uni.edu"); // dots matter elsewhere
    expect(inboxOf("jo.smith@uni.edu")).not.toBe(inboxOf("josmith@uni.edu"));

    const a = await account("alias");
    await subscribe(a.id, "prod-pro-m");
    await pay(a.id, "prod-pro-m", "order-alias-1", 1200, 1);
    expect((await post(a.session, "/v1/billing/refund")).body.result).toBe("refunded");

    const b = await account("alias+2");
    await subscribe(b.id, "prod-pro-m");
    await pay(b.id, "prod-pro-m", "order-alias-2", 1200, 1);
    expect((await me(b.session)).refund).toEqual({ kind: "ask", until: null });
    expect((await post(b.session, "/v1/billing/refund")).body.result).toBe("asked");
    expect(await calls("order-alias-2")).toHaveLength(0);
    expect((await suggestRefund(env, b.id))!.why).toMatch(/another account with the same inbox/);
  });

  it("asks the admin after 14 days, once per payment, and moves no money", async () => {
    const a = await account("refund-late");
    await subscribe(a.id, "prod-pro-m");
    await pay(a.id, "prod-pro-m", "order-late-1", 1200, 20);
    expect((await me(a.session)).refund).toEqual({ kind: "ask", until: null });
    expect((await post(a.session, "/v1/billing/refund")).body.result).toBe("asked");
    expect((await me(a.session)).refund?.kind).toBe("asked");
    expect(await calls("order-late-1")).toHaveLength(0);
    expect((await me(a.session)).plan).toBe("pro");
  });

  it("suggests what the policy says", async () => {
    const monthly = await account("suggest-month");
    await subscribe(monthly.id, "prod-pro-m");
    await pay(monthly.id, "prod-pro-m", "order-s1", 1200, 50);
    expect((await suggestRefund(env, monthly.id))!.cents).toBe(0);
    await pay(monthly.id, "prod-pro-m", "order-s2", 1200, 3); // a renewal they forgot, unused
    expect((await suggestRefund(env, monthly.id))!.cents).toBe(1200);

    const yearly = await account("suggest-year");
    await subscribe(yearly.id, "prod-sync-y");
    await pay(yearly.id, "prod-sync-y", "order-s3", 4000, 100);
    const s = (await suggestRefund(env, yearly.id))!;
    expect(s.cents).toBeGreaterThan(0);
    expect(s.cents).toBeLessThan(4000);
  });

  it("suggests the unused part of recent top-ups", async () => {
    const a = await account("suggest-topup");
    await subscribe(a.id, "prod-pro-m");
    const add = (id: string, daysAgo: number) =>
      env.DB.prepare("INSERT INTO ai_topups (order_id, user_id, credit, net_amount, created_at) VALUES (?, ?, 5, 700, ?)").bind(id, a.id, Date.now() - daysAgo * DAY).run();
    await add("order-t-old", 30);
    await add("order-t-1", 5);
    await add("order-t-2", 1);
    // $6 of top-up credit left: the newest is untouched, the one before has $1 of its $5.
    await env.DB.prepare("UPDATE ai_accounts SET topup = 15, carried = cap + 9 WHERE user_id = ?").bind(a.id).run();
    expect(await suggestTopupRefunds(env, a.id)).toEqual([
      { order_id: "order-t-2", cents: 700, paid: 700 },
      { order_id: "order-t-1", cents: 140, paid: 700 },
    ]);
  });

  it("hands it to the admin when Polar refuses", async () => {
    const a = await account("refund-noscope");
    await subscribe(a.id, "prod-sync-m");
    await pay(a.id, "prod-sync-m", "order-noscope", 500, 1);
    expect((await post(a.session, "/v1/billing/refund")).body.result).toBe("asked");
    expect((await me(a.session)).plan).toBe("sync"); // nothing refunded, so nothing ended
  });

  it("ends a refunded plan later when Polar couldn't at first", async () => {
    const a = await account("refund-stuck");
    await subscribe(a.id, "prod-sync-m", "sub-stuck");
    await pay(a.id, "prod-sync-m", "order-stuck", 500, 1);
    expect((await post(a.session, "/v1/billing/refund")).body.result).toBe("refunded");
    expect((await me(a.session)).plan).toBe("sync");
    await finishRefunds(env);
    expect((await calls("sub-stuck")).filter((c) => c.method === "DELETE")).toHaveLength(2);
    expect((await me(a.session)).plan).toBe("none");
    expect(await calls("order-stuck")).toHaveLength(1);
  });

  it("offers nothing to someone who hasn't paid", async () => {
    const a = await account("refund-unpaid");
    await subscribe(a.id, "prod-pro-m");
    expect(await refundOption(env, a.id)).toEqual({ kind: "none", until: null });
    expect((await post(a.session, "/v1/billing/refund")).status).toBe(409);
  });
});

describe("payment disputes", () => {
  const dispute = (type: string, id: string, status: string, extra: Record<string, unknown>) =>
    send(type, {
      id,
      status,
      amount: 1200,
      tax_amount: 0,
      currency: "usd",
      reason: "fraudulent",
      evidence_due_by: "2026-12-20T00:00:00Z",
      created_at: "2026-12-01T00:00:00Z",
      modified_at: null,
      ...extra,
    });
  const block = (id: string) => env.DB.prepare("SELECT reason, purchases FROM ai_blocks WHERE user_id = ?").bind(id).first();

  it("block the account's AI and purchases, stop renewals, and stay unblocked once the admin says so", async () => {
    const a = await account("dispute");
    await subscribe(a.id, "prod-pro-m");
    await pay(a.id, "prod-pro-m", "order-d1", 1200, 10);
    expect((await dispute("dispute.created", "dis-1", "needs_response", { order_id: "order-d1", customer: { external_id: a.id } })).status).toBe(200);
    expect(await block(a.id)).toEqual({ reason: "payment dispute dis-1", purchases: 1 });
    expect((await calls(`sub-${a.id}`)).at(-1)).toMatchObject({ body: { cancel_at_period_end: true } });
    const ai = await post(a.session, "/v1/ai/openrouter/embeddings", { model: "x", input: "x" });
    expect(ai.status).toBe(403);
    // Nothing more to buy, plain Sync included, and no way round it.
    for (const [path, body] of [
      ["/v1/billing/checkout", { plan: "sync", interval: "month" }],
      ["/v1/billing/checkout", { plan: "topup" }],
      ["/v1/billing/change", { plan: "max", interval: "year" }],
      ["/v1/billing/cancel", { resume: true }],
    ] as const) {
      const res = await post(a.session, path, body);
      expect([path, res.status]).toEqual([path, 403]);
      expect(res.body.error).toMatch(/disputed/);
    }
    // Polar can't refund a disputed payment.
    expect((await post(a.session, "/v1/billing/refund")).status).toBe(409);

    await call("/v1/admin/ai/block", { method: "POST", headers: admin, body: JSON.stringify({ email: a.email, blocked: false }) });
    await dispute("dispute.updated", "dis-1", "won", { order_id: "order-d1", modified_at: "2026-12-09T00:00:00Z", customer: { external_id: a.id } });
    expect(await block(a.id)).toBeNull();
    expect(await env.DB.prepare("SELECT status, notified_status FROM disputes WHERE id = 'dis-1'").first()).toEqual({ status: "won", notified_status: "won" });
    // The first webhook delivered again, late: the newest status stays.
    await dispute("dispute.created", "dis-1", "needs_response", { order_id: "order-d1", customer: { external_id: a.id } });
    expect(await env.DB.prepare("SELECT status FROM disputes WHERE id = 'dis-1'").first()).toEqual({ status: "won" });
  });

  it("find the account by its order, and leave everyone alone when there's no match", async () => {
    const a = await account("dispute-order");
    await pay(a.id, "prod-sync-m", "order-d2", 500, 3);
    await dispute("dispute.created", "dis-2", "prevented", { order_id: "order-d2", customer: { external_id: null } });
    expect(await block(a.id)).toMatchObject({ purchases: 1 });

    expect((await dispute("dispute.created", "dis-3", "lost", { order_id: "nobody", customer: null })).status).toBe(200);
    expect(await env.DB.prepare("SELECT user_id, notified_status FROM disputes WHERE id = 'dis-3'").first()).toEqual({ user_id: null, notified_status: "lost" });
  });
});
