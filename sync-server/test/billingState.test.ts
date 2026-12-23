import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { reconcile, reconcileAll, type AiAccount } from "../src/ai";
import { AI_CONFIG, AI_MONTHLY } from "../src/aiConfig";
import { isBlocked, purchasesBlocked } from "../src/aiGuard";
import { enter, estimateCost, FREE_USD, leave, MAX_AT_ONCE, sweepSlots } from "../src/aiSlots";
import { inboxOf, MAX_SIGN_INS_PER_DAY, sha256, type User } from "../src/auth";
import { entitlement } from "../src/billing";
import { retentionSweep } from "../src/retention";

const DAY = 86_400_000;
const HOUR = 3_600_000;
/** Each test starts on March 10; `at` moves the clock. */
const START = Date.UTC(2027, 2, 10, 12);
const RENEWS = Date.UTC(2027, 3, 10, 12);
const at = (t: number) => vi.setSystemTime(t);
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  return () => vi.useRealTimers();
});

const call = (path: string, init?: RequestInit & { session?: string }) =>
  exports.default.fetch(`https://sync.test${path}`, {
    ...init,
    headers: {
      ...(init?.session ? { authorization: `Bearer ${init.session}` } : {}),
      ...(typeof init?.body === "string" && !init.body.startsWith("token=") ? { "content-type": "application/json" } : {}),
      ...((init?.headers as Record<string, string>) ?? {}),
    },
  });

async function account(email: string): Promise<{ session: string; id: string }> {
  const pendingId = `pending-${crypto.randomUUID()}`;
  const token = `token-${crypto.randomUUID()}`;
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO sign_ins (pending_hash, token_hash, email, code, created_at, expires_at) VALUES (?, ?, ?, '1234', ?, ?)"
  )
    .bind(await sha256(pendingId), await sha256(token), email, now, now + 60_000)
    .run();
  await call("/v1/auth/verify", {
    method: "POST",
    body: `token=${encodeURIComponent(token)}`,
    headers: { "content-type": "application/x-www-form-urlencoded" },
  });
  const res = (await (await call("/v1/auth/poll", { method: "POST", body: JSON.stringify({ pendingId }) })).json()) as {
    session: string;
    vault: string;
  };
  // An established subscriber unless a test says otherwise: no slow start, top-ups open (ai.ts, billing.ts).
  await env.DB.prepare("UPDATE users SET ai_paid_since = ? WHERE id = ?").bind(Date.now() - 60 * 86_400_000, res.vault).run();
  return { session: res.session, id: res.vault };
}

async function signed(body: string, id = crypto.randomUUID()) {
  const ts = Math.floor(Date.now() / 1000);
  const raw = Uint8Array.from(atob("dGVzdC1zZWNyZXQtdGVzdC1zZWNyZXQ="), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${ts}.${body}`)))));
  return { "webhook-id": id, "webhook-timestamp": String(ts), "webhook-signature": `v1,${sig}` };
}

const send = async (type: string, data: Record<string, unknown>) => {
  const body = JSON.stringify({ type, data });
  return call("/v1/webhooks/polar", { method: "POST", body, headers: await signed(body) });
};

/** A Polar subscription event, as of now. */
const subscription = (userId: string, product: string, from: number, to: number, extra: Record<string, unknown> = {}) =>
  send("subscription.updated", {
    id: `sub-${userId}`,
    status: "active",
    product_id: product,
    current_period_start: new Date(from).toISOString(),
    current_period_end: new Date(to).toISOString(),
    cancel_at_period_end: false,
    created_at: new Date(START).toISOString(),
    modified_at: new Date().toISOString(),
    metadata: {},
    customer: { external_id: userId },
    ...extra,
  });
const paid = (userId: string, product: string, id = crypto.randomUUID(), sub = `sub-${userId}`) =>
  send("order.paid", {
    id, status: "paid", paid: true, product_id: product, subscription_id: sub, net_amount: 800, refunded_amount: 0,
    created_at: new Date().toISOString(), metadata: {}, customer: { external_id: userId },
  });
const row = (id: string) => env.DB.prepare("SELECT * FROM ai_accounts WHERE user_id = ?").bind(id).first<AiAccount>();
const user = async (id: string) => (await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(id).first<User>())!;
const setUsage = (hash: string, usage: number) =>
  fetch("https://openrouter.test/api/v1/__usage", { method: "POST", body: JSON.stringify({ hash, usage }) });
const post = async (session: string, path: string, body: unknown = {}) => {
  const res = await call(path, { method: "POST", session, body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, text };
};
const ask = (session: string) => post(session, "/v1/ai/openrouter/embeddings", { model: AI_CONFIG.roles.embedding.model, input: "hi", dimensions: 512 });

/** An AI Tall subscriber in their first month who has used $3 of it. */
async function subscriber(email: string) {
  const a = await account(email);
  await subscription(a.id, "prod-pro-m", START, RENEWS);
  await paid(a.id, "prod-pro-m");
  expect((await ask(a.session)).status).toBe(200);
  await setUsage((await row(a.id))!.key_hash!, 3);
  return a;
}

describe("AI across a renewal", () => {
  it("starts the new month once the renewal is paid, and goes on with the old one until then", async () => {
    const a = await subscriber("renew@example.com");
    const old = (await row(a.id))!;
    const next = Date.UTC(2027, 4, 10, 12);
    at(RENEWS + 60_000);
    await subscription(a.id, "prod-pro-m", RENEWS, next);
    expect((await ask(a.session)).status).toBe(200);
    expect((await row(a.id))!.cycle).toBe(old.cycle);
    await setUsage((await row(a.id))!.key_hash!, AI_MONTHLY.pro);
    const used = await ask(a.session);
    expect(used.status).toBe(402);
    expect(used.text).toMatch(/refills as soon as your renewal payment/);

    at(RENEWS + HOUR);
    await paid(a.id, "prod-pro-m");
    const fresh = (await row(a.id))!;
    expect(fresh.cycle_start).toBe(RENEWS);
    expect(fresh.cycle_end).toBe(next);
    expect(fresh.cap).toBe(AI_MONTHLY.pro);
    expect((await ask(a.session)).status).toBe(200);
  });

  it("starts it anyway a few days in, if the plan is still active and the notice never came", async () => {
    const a = await subscriber("lost-notice@example.com");
    at(RENEWS + 60_000);
    await subscription(a.id, "prod-pro-m", RENEWS, Date.UTC(2027, 4, 10, 12));
    expect((await reconcile(env, a.id))!.cycle_start).toBe(START);
    at(RENEWS + 3 * DAY + HOUR);
    const r = (await reconcile(env, a.id))!;
    expect(r.cycle_start).toBe(RENEWS);
    expect(r.cap).toBe(AI_MONTHLY.pro);
  });

  it("doesn't start a month for a plan that has reached its end", async () => {
    const a = await subscriber("ending@example.com");
    const old = (await row(a.id))!;
    await subscription(a.id, "prod-pro-m", START, RENEWS, { cancel_at_period_end: true });
    at(RENEWS + 60_000);
    expect((await reconcile(env, a.id))!.cycle).toBe(old.cycle);
    await subscription(a.id, "prod-pro-m", START, RENEWS, { status: "canceled" });
    expect((await ask(a.session)).status).toBe(402);
  });

  it("waits while a payment has failed, and gives one whole month once it's paid", async () => {
    const a = await subscriber("failed@example.com");
    const next = Date.UTC(2027, 4, 10, 12);
    at(RENEWS + HOUR);
    await subscription(a.id, "prod-pro-m", RENEWS, next, { status: "past_due", past_due_at: new Date().toISOString() });
    const waiting = await ask(a.session);
    expect(waiting.status).toBe(402);
    expect(waiting.text).toMatch(/Update your card/);
    const held = (await row(a.id))!;
    expect(held.key_hash).toBeNull();
    expect(held.carried).toBeCloseTo(3, 4);
    await reconcileAll(env);
    expect((await row(a.id))!.cycle).toBe(held.cycle);

    at(RENEWS + 5 * DAY);
    await subscription(a.id, "prod-pro-m", RENEWS, next);
    await paid(a.id, "prod-pro-m");
    const fresh = (await row(a.id))!;
    expect(fresh.cycle_start).toBe(RENEWS);
    expect(fresh.cap).toBe(AI_MONTHLY.pro);
    expect(fresh.carried).toBe(0);
    await setUsage((await ask(a.session), (await row(a.id))!.key_hash!), 2);
    // Failing and paying again within the month carries on with it.
    at(RENEWS + 6 * DAY);
    await subscription(a.id, "prod-pro-m", RENEWS, next, { status: "past_due" });
    at(RENEWS + 7 * DAY);
    await subscription(a.id, "prod-pro-m", RENEWS, next);
    const again = (await reconcile(env, a.id))!;
    expect(again.cycle).toBe(fresh.cycle);
    expect(again.carried).toBeCloseTo(2, 4);
  });

  it("keeps a yearly plan's months going between payments", async () => {
    const a = await account("yearly@example.com");
    await subscription(a.id, "prod-pro-y", START, Date.UTC(2028, 2, 10, 12));
    await paid(a.id, "prod-pro-y");
    at(Date.UTC(2027, 7, 10, 13));
    const r = (await reconcile(env, a.id))!;
    expect(r.cycle_start).toBe(Date.UTC(2027, 7, 10, 12));
    expect(r.cap).toBe(AI_MONTHLY.pro);
  });

  it("gives whole months when short months move the renewal", async () => {
    at(Date.UTC(2027, 0, 31, 12));
    const a = await account("month-end@example.com");
    const feb = Date.UTC(2027, 1, 28, 12);
    const born = { created_at: new Date(Date.UTC(2027, 0, 31, 12)).toISOString() };
    await subscription(a.id, "prod-pro-m", Date.UTC(2027, 0, 31, 12), feb, born);
    for (const [from, to] of [[feb, Date.UTC(2027, 2, 28, 12)], [Date.UTC(2027, 2, 28, 12), Date.UTC(2027, 3, 28, 12)]]) {
      at(from + HOUR);
      await subscription(a.id, "prod-pro-m", from, to, born);
      await paid(a.id, "prod-pro-m");
      at(from + 4 * DAY);
      expect((await reconcile(env, a.id))!.cap).toBe(AI_MONTHLY.pro);
    }
  });

  it("gives the rest of the month when AI returns on another plan's billing day", async () => {
    const a = await subscriber("return@example.com");
    at(START + 2 * DAY);
    await subscription(a.id, "prod-pro-m", START, RENEWS, { status: "canceled" });
    const second = { id: `sub2-${a.id}`, created_at: new Date(START + 5 * DAY).toISOString() };
    const end = Date.UTC(2027, 3, 15, 12);
    at(START + 5 * DAY);
    await subscription(a.id, "prod-sync-m", START + 5 * DAY, end, second);
    at(end - DAY);
    await subscription(a.id, "prod-pro-m", START + 5 * DAY, end, second);
    const r = (await reconcile(env, a.id))!;
    expect(r.cycle_end).toBe(end);
    expect(r.cap).toBeLessThan(AI_MONTHLY.pro * 0.05);
  });
});

describe("a payment that failed", () => {
  it("keeps Sync going for a week from the first failure", async () => {
    const a = await account("sync-due@example.com");
    await env.DB.prepare("UPDATE users SET trial_ends_at = ? WHERE id = ?").bind(START, a.id).run();
    await subscription(a.id, "prod-sync-m", START, RENEWS);
    const next = Date.UTC(2027, 4, 10, 12);
    const due = { status: "past_due", past_due_at: new Date(RENEWS + HOUR).toISOString() };
    at(RENEWS + HOUR);
    await subscription(a.id, "prod-sync-m", RENEWS, next, due);
    at(RENEWS + 6 * DAY);
    await subscription(a.id, "prod-sync-m", RENEWS, next, due); // a retry
    const u = await user(a.id);
    expect((await entitlement(env, u)).plan).toBe("sync");
    at(RENEWS + 8 * DAY);
    expect((await entitlement(env, u)).plan).not.toBe("sync");
    await subscription(a.id, "prod-sync-m", RENEWS, next);
    expect((await entitlement(env, u)).plan).toBe("sync");
  });

  it("asks for the payment before a plan change", async () => {
    const a = await subscriber("change-due@example.com");
    const next = Date.UTC(2027, 4, 10, 12);
    const change = () => post(a.session, "/v1/billing/change", { plan: "max", interval: "month" });
    at(RENEWS + 60_000);
    await subscription(a.id, "prod-pro-m", RENEWS, next);
    expect((await change()).status).toBe(409);
    await subscription(a.id, "prod-pro-m", RENEWS, next, { status: "past_due" });
    expect((await change()).status).toBe(402);
    at(RENEWS + HOUR);
    await subscription(a.id, "prod-pro-m", RENEWS, next);
    await paid(a.id, "prod-pro-m");
    expect((await change()).status).toBe(200);
  });
});

describe("AI requests in progress", () => {
  it("lets small ones run together, and larger ones only as far as the allowance goes", async () => {
    const left = async () => 1;
    const small = await Promise.all(Array.from({ length: 10 }, () => enter(env, "slots-a", 0.001, left)));
    expect(small.every(Boolean)).toBe(true);
    const large = await Promise.all(Array.from({ length: 10 }, () => enter(env, "slots-b", 0.4, left)));
    expect(large.filter(Boolean)).toHaveLength(2);
    await leave(env, large.find(Boolean)!);
    expect(await enter(env, "slots-b", 0.4, left)).not.toBeNull();
    // One at a time always goes through; someone else's don't count.
    expect(await enter(env, "slots-c", FREE_USD * 10, async () => 0.01)).not.toBeNull();
  });

  it("holds an account to a number at once, and forgets those whose end was missed", async () => {
    const all = await Promise.all(Array.from({ length: MAX_AT_ONCE + 6 }, () => enter(env, "slots-d", 0, async () => 5)));
    expect(all.filter(Boolean)).toHaveLength(MAX_AT_ONCE);
    await leave(env, all.find(Boolean)!, true); // stopped: counted a little longer
    expect(await enter(env, "slots-d", 0, async () => 5)).toBeNull();
    at(START + 2 * 60_000);
    expect(await enter(env, "slots-d", 0, async () => 5)).not.toBeNull();
    at(START + HOUR);
    await sweepSlots(env);
    expect(await env.DB.prepare("SELECT count(*) AS n FROM ai_inflight WHERE user_id = 'slots-d'").first("n")).toBe(0);
  });

  it("frees the place when the answer ends, and waits for one when all are taken", async () => {
    const a = await subscriber("slots-proxy@example.com");
    const count = () => env.DB.prepare("SELECT count(*) AS n FROM ai_inflight WHERE user_id = ?").bind(a.id).first<number>("n");
    expect((await ask(a.session)).status).toBe(200);
    await vi.waitFor(async () => expect(await count()).toBe(0));
    const taken = await Promise.all(Array.from({ length: MAX_AT_ONCE }, () => enter(env, a.id, 0, async () => 5)));
    const waiting = ask(a.session);
    await scheduler.wait(200);
    await leave(env, taken[0]!);
    expect((await waiting).status).toBe(200);
  });

  it("estimates by what's sent and asked for", () => {
    const model = AI_CONFIG.roles.vision;
    const chat = (extra: Record<string, unknown>) => estimateCost("chat/completions", { model, messages: [{ role: "user", content: "x".repeat(3000) }], ...extra });
    expect(chat({ max_tokens: 1000 })).toBeCloseTo(0.0028, 3);
    expect(chat({ max_tokens: 60_000 })).toBeGreaterThan(0.1);
    const picture = estimateCost("chat/completions", { model, max_tokens: 100, messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${"A".repeat(500_000)}` } }] }] });
    expect(picture).toBeLessThan(0.002);
  });
});

describe("what a BrewLM AI request can hold", () => {
  it("takes what the app sends and refuses add-ons it never uses", async () => {
    const a = await subscriber("extras@example.com");
    const model = AI_CONFIG.tiers.fast.model;
    const messages = [{ role: "user", content: "hi" }];
    const chat = async (extra: Record<string, unknown>) => (await post(a.session, "/v1/ai/openrouter/chat/completions", { model, messages, ...extra })).status;
    expect(await chat({ plugins: [{ id: "web", max_results: 5 }] })).toBe(200);
    expect(await chat({ tools: [{ type: "function", function: { name: "look", parameters: {} } }] })).toBe(200);
    expect(await chat({ messages: [{ role: "assistant", content: null }, { role: "user", content: [{ type: "text", text: "hi" }] }] })).toBe(200);
    for (const extra of [
      { plugins: [{ id: "file-parser" }] },
      { plugins: [{ id: "web", max_results: 500 }] },
      { plugins: { id: "web" } },
      { tools: [{ type: "openrouter:advisor" }] },
      { models: "other/model" },
      { preset: "x" },
      { messages: [{ role: "user", content: [{ type: "file", file: {} }] }] },
    ])
      expect(await chat(extra), JSON.stringify(extra)).toBe(400);
  });
});

describe("accounts and limits", () => {
  it("applies a block to every account at the same inbox", async () => {
    const a = await account("same.person@gmail.com");
    const b = await account("sameperson+two@gmail.com");
    const c = await account("someone.else@gmail.com");
    expect(inboxOf("same.person@gmail.com")).toBe(inboxOf("sameperson+two@gmail.com"));
    await env.DB.prepare("INSERT INTO ai_blocks (user_id, reason, created_at, purchases) VALUES (?, 'test', ?, 1)").bind(a.id, START).run();
    for (const [id, blocked] of [[a.id, true], [b.id, true], [c.id, false]] as const) {
      expect(await isBlocked(env, id)).toBe(blocked);
      expect(await purchasesBlocked(env, id)).toBe(blocked);
    }
  });

  it("sends one address a limited number of sign-in emails a day", async () => {
    const start = () => call("/v1/auth/start", { method: "POST", body: JSON.stringify({ email: "often@example.com" }) });
    const stmt = env.DB.prepare("INSERT INTO sign_ins (pending_hash, token_hash, email, code, created_at, expires_at, ip, known) VALUES (?, ?, 'often@example.com', '1', ?, ?, '', 1)");
    const earlier = START - 5 * HOUR;
    await env.DB.batch(Array.from({ length: MAX_SIGN_INS_PER_DAY - 1 }, (_, i) => stmt.bind(`op-${i}`, `ot-${i}`, earlier, earlier + 60_000)));
    expect((await start()).status).toBe(200);
    expect((await start()).status).toBe(429);
  });

  it("limits how often the billing buttons can be pressed", async () => {
    const a = await account("buttons@example.com");
    const codes: number[] = [];
    for (let i = 0; i < 18; i++) codes.push((await post(a.session, "/v1/billing/change", {})).status);
    expect(codes.slice(0, 10)).not.toContain(429);
    expect(codes.at(-1)).toBe(429);
  });

  it("counts from the day a plan ended early, not from the end of its period", async () => {
    const a = await account("ended-early@example.com");
    await env.DB.prepare("UPDATE users SET trial_ends_at = ? WHERE id = ?").bind(START, a.id).run();
    const end = Date.UTC(2028, 2, 10, 12);
    await subscription(a.id, "prod-sync-y", START, end);
    const lapsed = () => env.DB.prepare("SELECT lapsed_at FROM retention WHERE user_id = ?").bind(a.id).first<number>("lapsed_at");
    await retentionSweep(env, START + 90 * DAY);
    expect(await lapsed()).toBeNull();
    at(START + 5 * DAY);
    await subscription(a.id, "prod-sync-y", START, end, { status: "canceled" });
    await retentionSweep(env, START + 90 * DAY);
    expect(await lapsed()).toBe(START + 5 * DAY);
  });
});
