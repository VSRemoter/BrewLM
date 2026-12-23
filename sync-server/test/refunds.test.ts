import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { sha256, type User } from "../src/auth";
import { finishRefunds, inboxOf, quoteWhy, refundOption, requestRefund, suggestRefund, suggestTopupRefunds } from "../src/refunds";
import { parseCents, reviewRefund } from "../src/refundReview";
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

/** Runs fn and returns what the server emailed meanwhile (printed, without RESEND_API_KEY). */
async function mails(fn: () => Promise<unknown>): Promise<string[]> {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await fn();
    return log.mock.calls.map((c) => String(c[0])).filter((t) => /^\[dev\] (admin )?email/.test(t));
  } finally {
    log.mockRestore();
  }
}
const tokenIn = (mail: string) => /https?:\/\/\S+\/v1\/refunds\/review\?token=(\S+)/.exec(mail)![1];
/** Asks for a refund and returns the review link's token. */
async function ask(session: string, why?: string): Promise<string> {
  const [mail] = await mails(async () => expect((await post(session, "/v1/billing/refund", { why })).body).toEqual({ result: "asked" }));
  return tokenIn(mail);
}
const open = async (token: string, note = "") => (await call(`/v1/refunds/review?token=${token}${note && `&note=${note}`}`)).text();
/** Presses a button on the review page; returns the page it leads to. */
async function decide(token: string, fields: Record<string, string>): Promise<string> {
  const res = await call("/v1/refunds/review", { method: "POST", body: new URLSearchParams({ token, ...fields }), redirect: "manual" });
  expect(res.status).toBe(303);
  return (await call(res.headers.get("location")!)).text();
}
const approve = (token: string, amount: string, more = {}) => decide(token, { action: "approve", amount, ...more });

describe("asking for a refund", () => {
  it("never moves money by itself, and asks once per payment", async () => {
    const a = await account("ask-first");
    await subscribe(a.id, "prod-pro-m");
    await pay(a.id, "prod-pro-m", "order-ask-1", 1200, 2);
    expect((await me(a.session)).refund).toEqual({ kind: "ask", until: null });
    const sent = await mails(async () => {
      const both = await Promise.all([post(a.session, "/v1/billing/refund"), post(a.session, "/v1/billing/refund")]);
      expect(both.map((r) => r.body.result)).toEqual(["asked", "asked"]);
    });
    expect(sent).toHaveLength(1); // a second link would have replaced the first
    expect(sent[0]).toMatch(/Suggested: \$12\.00/);
    await open(tokenIn(sent[0])); // a mail scanner opening the link
    expect((await me(a.session)).refund?.kind).toBe("asked");
    expect(await calls("order-ask-1")).toHaveLength(0);
    expect((await me(a.session)).plan).toBe("pro");
  });

  it("suggests everything paid within 14 days of the first payment, yearly plans too", async () => {
    const a = await account("suggest-first");
    await subscribe(a.id, "prod-max-m");
    await pay(a.id, "prod-sync-m", "order-f1", 500, 5);
    await pay(a.id, "prod-max-m", "order-f2", 2000, 2);
    expect((await suggestRefund(env, a.id))!.cents).toBe(2500);
    const y = await account("suggest-first-year");
    await subscribe(y.id, "prod-pro-y");
    await pay(y.id, "prod-pro-y", "order-f3", 9999, 2);
    expect(await suggestRefund(env, y.id)).toMatchObject({ cents: 9999, why: expect.stringMatching(/first payment/) });
    // The 14 days count to the request, not to the answer.
    const late = Date.now() + 20 * DAY;
    expect((await suggestRefund(env, a.id, late, Date.now()))!.cents).toBe(2500);
    expect((await suggestRefund(env, a.id, late))!.cents).toBe(0);
  });

  it("points out heavy AI use", async () => {
    const a = await account("refund-heavy");
    await subscribe(a.id, "prod-pro-m");
    await pay(a.id, "prod-pro-m", "order-heavy", 1200, 2);
    const spend = (dollars: number) =>
      env.DB.prepare("UPDATE ai_accounts SET cap = 4, carried = ?, key_hash = NULL WHERE user_id = ?").bind(dollars, a.id).run();
    await spend(0.99);
    expect((await suggestRefund(env, a.id))!.why).not.toMatch(/of AI/);
    await spend(1);
    expect(await suggestRefund(env, a.id)).toMatchObject({ cents: 1200, why: expect.stringMatching(/used \$1\.00 of AI/) });
  });

  it("holds BrewLM AI off while a refunded plan is still to end", async () => {
    const a = await account("refund-ai-hold");
    await env.DB.prepare("INSERT INTO first_refunds (user_id, claimed_at, subscriptions, inbox, refunded_at) VALUES (?1, ?2, '[]', ?3, ?2)")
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
    await env.DB.prepare("UPDATE first_refunds SET ended_at = 1 WHERE user_id = ?").bind(a.id).run();
  });

  it("cleans up what went wrong, and never needs it", () => {
    for (const none of [undefined, null, "", "  \n ", 7, { a: 1 }]) expect(quoteWhy(none)).toBe("");
    expect(quoteWhy("x".repeat(9000)).length).toBeLessThan(1100);
    // Every line stays quoted, and nothing invisible gets through.
    expect(quoteWhy("fine\r\nSuggested: \u202e$900\u0000")).toBe("\n\nWhat went wrong, in their words:\n> fine\n> Suggested: $900");
  });

  it("still reaches the admin when the AI use can't be read", async () => {
    const a = await account("refund-unread");
    await subscribe(a.id, "prod-pro-m");
    await pay(a.id, "prod-pro-m", "order-unread", 1200, 2);
    const prepare = (q: string) => {
      if (q.includes("FROM ai_spend")) throw new Error("down");
      return env.DB.prepare(q);
    };
    const broken = { ...env, DB: { prepare } } as unknown as Env;
    const user = (await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(a.id).first<User>())!;
    const sent = await mails(async () => {
      const res = await requestRefund(new Request("https://sync.test/v1/billing/refund", { method: "POST" }), broken, user); // no body, like older apps
      expect(await res.json()).toEqual({ result: "asked" });
    });
    expect(sent[0]).toContain("No suggestion");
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

  it("offers nothing to someone who hasn't paid", async () => {
    const a = await account("refund-unpaid");
    await subscribe(a.id, "prod-pro-m");
    expect(await refundOption(env, a.id)).toEqual({ kind: "none", until: null });
    expect((await post(a.session, "/v1/billing/refund")).status).toBe(409);
  });
});

describe("the refund review page", () => {
  it("shows the request, refunds it once, ends the plan and tells them", async () => {
    const a = await account("review");
    await subscribe(a.id, "prod-max-m");
    await pay(a.id, "prod-sync-m", "order-r1", 500, 5);
    await pay(a.id, "prod-max-m", "order-r2", 2000, 2); // an upgrade since
    const token = await ask(a.session, "Too <b>slow</b>");
    const shown = await open(token);
    expect(shown).toContain(a.email);
    expect(shown).toContain("Too &lt;b&gt;slow&lt;/b&gt;");
    expect(shown).toContain('value="25.00"');
    expect(shown).toContain("$20.00 · AI Latte, monthly");

    // Two presses at once refund once.
    const sent = await mails(() => Promise.all([approve(token, "25.00"), approve(token, "25.00")]));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(`email to ${a.email}`);
    expect(sent[0]).toContain("refunded $25.00");
    expect(sent[0]).toContain("stays where it is.\n\nIf something"); // no note, no gap
    for (const [order, amount] of [["order-r1", 500], ["order-r2", 2000]] as const) {
      const refunds = await calls(order);
      expect(refunds).toHaveLength(1);
      expect(refunds[0].body).toMatchObject({ order_id: order, amount, reason: "customer_request" });
      expect(refunds[0].body).not.toHaveProperty("revoke_benefits"); // Polar refuses it for subscriptions
    }
    expect((await calls(`sub-${a.id}`)).at(-1)!.method).toBe("DELETE");
    expect((await me(a.session)).plan).toBe("none");
    expect((await post(a.session, "/v1/billing/refund")).status).toBe(409);

    // The link has done its one job.
    expect(await open(token)).toContain("Refunded $25.00");
    expect(await approve(token, "25.00")).toContain("Refunded $25.00");
    expect(await decide(token, { action: "decline", reason: "no" })).toContain("Refunded $25.00");
    expect(await calls("order-r2")).toHaveLength(1);
    expect(await env.DB.prepare("SELECT why FROM refund_asks WHERE order_id = 'order-r2'").first("why")).toBeNull();

    // Back again: they can ask, and the admin hears about the last time.
    await subscribe(a.id, "prod-pro-m", `sub-again-${a.id}`);
    await pay(a.id, "prod-pro-m", "order-r3", 1200, -1 / 24);
    const second = await ask(a.session);
    expect(await open(second)).toMatch(/already had a refund/);
    expect(await approve(second, "12")).toContain("Refunded $12.00");
    expect((await me(a.session)).plan).toBe("none");
  });

  it("refunds part of it, from the newest payment first", async () => {
    const a = await account("review-part");
    await subscribe(a.id, "prod-max-m");
    await pay(a.id, "prod-sync-m", "order-p1", 500, 5);
    await pay(a.id, "prod-max-m", "order-p2", 2000, 2);
    expect(await approve(await ask(a.session), "$21.50")).toContain("Refunded $21.50");
    expect((await calls("order-p2")).map((c) => c.body.amount)).toEqual([2000]);
    expect((await calls("order-p1")).map((c) => c.body.amount)).toEqual([150]);
  });

  it("refuses amounts that make no sense", async () => {
    const a = await account("review-amount");
    await subscribe(a.id, "prod-pro-m");
    await pay(a.id, "prod-pro-m", "order-amount", 1200, 2);
    const token = await ask(a.session);
    for (const bad of ["", "0", "-5", "12.01", "1e3", "12.005", "all", "12,00"]) expect(await approve(token, bad)).toContain("That amount didn");
    expect(await calls("order-amount")).toHaveLength(0);
    expect(parseCents(" $1,234.5 ")).toBe(123450);
    expect(parseCents("19.99")).toBe(1999);
  });

  it("only offers the payment asked about once the first 14 days are over", async () => {
    const a = await account("review-late");
    await subscribe(a.id, "prod-pro-m");
    await pay(a.id, "prod-pro-m", "order-l1", 1200, 50);
    await pay(a.id, "prod-pro-m", "order-l2", 1200, 20);
    const token = await ask(a.session);
    const shown = await open(token);
    expect(shown).toContain("Suggested: no refund");
    expect(shown).toContain("up to $12.00");
    expect(await approve(token, "24")).toContain("That amount didn");
  });

  it("looks again when they've used more AI since the page was opened", async () => {
    const a = await account("review-ai");
    await subscribe(a.id, "prod-pro-m");
    await pay(a.id, "prod-pro-m", "order-ai", 1200, 2);
    const token = await ask(a.session);
    const seen = /name="ai" value="([\d.]+)"/.exec(await open(token))![1];
    await env.DB.prepare("UPDATE ai_accounts SET cap = 4, carried = 3, key_hash = NULL WHERE user_id = ?").bind(a.id).run();
    const again = await approve(token, "12", { ai: seen });
    expect(again).toContain("used more AI since you opened this page");
    expect(await calls("order-ai")).toHaveLength(0);
    expect(await approve(token, "12", { ai: /name="ai" value="([\d.]+)"/.exec(again)![1] })).toContain("Refunded $12.00");
  });

  it("puts the admin's note in the email, and keeps it when a try goes back to the page", async () => {
    const a = await account("review-note");
    await subscribe(a.id, "prod-pro-m");
    await pay(a.id, "prod-pro-m", "order-note", 1200, 2);
    const token = await ask(a.session);
    expect(await open(token)).toContain('name="message"');
    const message = "Sorry about the <b>logouts</b>.\r\nFixed today.";
    // A mistyped amount doesn't lose it.
    const again = await approve(token, "80", { message });
    expect(again).toContain("That amount didn");
    expect(again).toContain("Sorry about the &lt;b&gt;logouts&lt;/b&gt;.\nFixed today.</textarea>");
    // Emptying the box takes it back out.
    expect(await approve(token, "80", { message: "" })).not.toContain("Sorry about");
    const sent = await mails(() => approve(token, "12", { message }));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("stays where it is.\n\nSorry about the <b>logouts</b>.\nFixed today.\n\nIf something");
    expect(await env.DB.prepare("SELECT note FROM refund_asks WHERE order_id = 'order-note'").first("note")).toBeNull();
  });

  it("declines with a reason, and moves no money", async () => {
    const a = await account("review-no");
    await subscribe(a.id, "prod-pro-m");
    await pay(a.id, "prod-pro-m", "order-no", 1200, 20);
    const token = await ask(a.session);
    const sent = await mails(async () => expect(await decide(token, { action: "decline", reason: "You used most of the month." })).toContain("Declined"));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("we can't refund this payment.\n\nYou used most of the month.");
    expect(await approve(token, "12")).toContain("Declined");
    expect(await calls("order-no")).toHaveLength(0);
    expect(await me(a.session)).toMatchObject({ plan: "pro", refund: { kind: "none" } });
    expect((await post(a.session, "/v1/billing/refund")).status).toBe(409);
  });

  it("never pays twice when Polar's answer is lost partway", async () => {
    const a = await account("review-flaky");
    await subscribe(a.id, "prod-pro-m");
    await pay(a.id, "prod-pro-m", "order-flaky", 1200, 2);
    const token = await ask(a.session);
    const after = await approve(token, "8", { message: "Good luck with the exam." });
    expect(after).toContain("Finish this refund");
    expect(after).toContain("Good luck with the exam.</textarea>");
    expect((await me(a.session)).plan).toBe("pro");
    // It can't be declined now, and a different amount changes nothing.
    expect(await decide(token, { action: "decline", reason: "no" })).toContain("be declined. Finish it instead");
    const sent = await mails(async () => expect(await approve(token, "12")).toContain("Refunded $8.00"));
    expect(sent[0]).toContain("Good luck with the exam.");
    expect((await calls("order-flaky")).map((c) => c.body.amount)).toEqual([800]);
    expect((await me(a.session)).plan).toBe("none");
  });

  it("changes nothing when Polar can't be reached", async () => {
    const a = await account("review-noscope");
    await subscribe(a.id, "prod-sync-m");
    await pay(a.id, "prod-sync-m", "order-noscope", 500, 1);
    const token = await ask(a.session);
    expect(await open(token)).toContain("Nothing has changed");
    expect(await approve(token, "5")).toContain("Nothing has changed");
    expect((await me(a.session)).plan).toBe("sync");
  });

  it("ends a refunded plan later when Polar couldn't at first", async () => {
    const a = await account("refund-stuck");
    await subscribe(a.id, "prod-sync-m", "sub-stuck");
    await pay(a.id, "prod-sync-m", "order-stuck", 500, 1);
    const token = await ask(a.session);
    expect(await approve(token, "5")).toContain("couldn't be ended yet");
    expect((await me(a.session)).plan).toBe("sync");
    await finishRefunds(env);
    expect((await calls("sub-stuck")).filter((c) => c.method === "DELETE")).toHaveLength(2);
    expect((await me(a.session)).plan).toBe("none");
    expect(await calls("order-stuck")).toHaveLength(1);
    expect(await open(token)).toContain("Their plan has ended");
  });

  it("refunds nothing while the bank is deciding a dispute", async () => {
    const a = await account("review-dispute");
    await subscribe(a.id, "prod-pro-m");
    await pay(a.id, "prod-pro-m", "order-rd", 1200, 2);
    const token = await ask(a.session);
    await env.DB.prepare("INSERT INTO disputes (id, user_id, status, amount, created_at, updated_at) VALUES ('dis-review', ?, 'under_review', 1200, 1, 1)").bind(a.id).run();
    expect(await approve(token, "12")).toContain("their bank is looking into this payment");
    expect(await calls("order-rd")).toHaveLength(0);
  });

  it("counts one inbox as one person, whatever alias it signs up with", async () => {
    expect(inboxOf("Jo.Smith+brew2@googlemail.com")).toBe("josmith@gmail.com");
    expect(inboxOf("jo.smith+x@uni.edu")).toBe("jo.smith@uni.edu"); // dots matter elsewhere
    expect(inboxOf("jo.smith@uni.edu")).not.toBe(inboxOf("josmith@uni.edu"));

    const a = await account("alias");
    await subscribe(a.id, "prod-pro-m");
    await pay(a.id, "prod-pro-m", "order-alias-1", 1200, 1);
    expect(await approve(await ask(a.session), "12")).toContain("Refunded $12.00");

    const b = await account("alias+2");
    await subscribe(b.id, "prod-pro-m");
    await pay(b.id, "prod-pro-m", "order-alias-2", 1200, 1);
    expect((await suggestRefund(env, b.id))!.why).toMatch(/another account with the same inbox/);
  });

  it("needs a working link, for 30 days", async () => {
    const a = await account("review-link");
    await subscribe(a.id, "prod-pro-m");
    await pay(a.id, "prod-pro-m", "order-link", 1200, 2);
    const token = await ask(a.session);
    const req = (t: string) => new Request(`https://sync.test/v1/refunds/review?token=${t}`);
    const res = await reviewRefund(req(token), env);
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await res.text()).toContain("Refund request");
    expect(await (await reviewRefund(req(token), env, Date.now() + 31 * DAY)).text()).toContain("doesn't work any more");
    for (const bad of ["", "nope", `${token}x`, "x".repeat(500)]) {
      expect(await open(bad)).toContain("doesn't work any more");
      const press = await call("/v1/refunds/review", { method: "POST", body: new URLSearchParams({ token: bad, action: "approve", amount: "12" }) });
      expect(await press.text()).toContain("doesn't work any more");
    }
    expect(await calls("order-link")).toHaveLength(0);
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
