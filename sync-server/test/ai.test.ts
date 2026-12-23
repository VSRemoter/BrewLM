import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { addMonthsClamped, cycleAround, reconcile, reconcileAll, restOfCycle, type AiAccount } from "../src/ai";
import { AI_CONFIG, AI_ESTIMATES, AI_MONTHLY, AI_RAMP_SHARE, AI_ROUTING, AI_TOPUP_CREDIT, AI_TRIAL } from "../src/aiConfig";
import { sha256 } from "../src/auth";


// Run these tests on the 10th of the month, whatever day CI runs them.
beforeAll(() => {
  const d = new Date();
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 10, 12) });
});
afterAll(() => vi.useRealTimers());

const call = (path: string, init?: RequestInit & { session?: string }) =>
  exports.default.fetch(`https://sync.test${path}`, {
    ...init,
    headers: {
      ...(init?.session ? { authorization: `Bearer ${init.session}` } : {}),
      ...(typeof init?.body === "string" && !init.body.startsWith("token=") ? { "content-type": "application/json" } : {}),
      ...((init?.headers as Record<string, string>) ?? {}),
    },
  });

interface FakeKey {
  hash: string;
  key: string;
  name: string;
  limit: number;
  usage: number;
  expires_at: string;
}
const orKeys = async () => (await (await fetch("https://openrouter.test/api/v1/__keys")).json()) as FakeKey[];
const setUsage = (hash: string, usage: number) =>
  fetch("https://openrouter.test/api/v1/__usage", { method: "POST", body: JSON.stringify({ hash, usage }) });
const row = (id: string) => env.DB.prepare("SELECT * FROM ai_accounts WHERE user_id = ?").bind(id).first<AiAccount>();

/** A signed-in account; `plan` adds a subscription in `status`. */
async function account(email: string, plan?: string, status = "active"): Promise<{ session: string; id: string }> {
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
  if (plan) await subscribe(res.vault, plan, status);
  return { session: res.session, id: res.vault };
}

/** `periodEnd`: the renewal date (30 days out by default); an existing subscription keeps its own unless given one. */
async function subscribe(id: string, plan: string, status = "active", periodEnd?: number) {
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO subscriptions (user_id, polar_subscription_id, plan, status, current_period_end, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET plan = excluded.plan, status = excluded.status, updated_at = excluded.updated_at,
       current_period_end = CASE WHEN ? THEN excluded.current_period_end ELSE subscriptions.current_period_end END`
  )
    .bind(id, `sub-${id}`, plan, status, periodEnd ?? now + 30 * 86_400_000, now, periodEnd !== undefined ? 1 : 0)
    .run();
}

const EMBED = { model: AI_CONFIG.roles.embedding.model, input: "hello", dimensions: 512 };
/** One AI request through the proxy (an embedding by default). */
async function ask(session: string | undefined, body: unknown = EMBED, endpoint = "embeddings") {
  const res = await call(`/v1/ai/openrouter/${endpoint}`, { method: "POST", session, body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, text, error: res.headers.get("content-type")?.includes("json") ? (JSON.parse(text) as { error?: { message: string } }).error?.message : undefined, headers: res.headers };
}
/** The last request the fake OpenRouter received. */
/** The last request the fake OpenRouter received on this key. */
const last = async (hash: string) =>
  (await (await fetch(`https://openrouter.test/api/v1/__last?hash=${hash}`)).json()) as { path: string; auth: string; referer: string; body: Record<string, unknown> };
const getKey = (session: string) => ask(session);

describe("BrewLM AI config", () => {
  it("is public and cacheable", async () => {
    const res = await call("/v1/ai/config");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("max-age");
    const body = (await res.json()) as typeof AI_CONFIG;
    expect(body.tiers.fast.model).toBe(AI_CONFIG.tiers.fast.model);
    expect(body.roles.embedding.dims).toBe(512);
    expect(JSON.stringify(body)).not.toMatch(/\$|usd|cost/i);
  });

  it("keeps Studio Live switched off until LIVE_ON is set", async () => {
    const body = (await (await call("/v1/ai/config")).json()) as { live: boolean };
    expect(body.live).toBe(false);
  });
});

describe("BrewLM AI keys", () => {
  it("needs a session and an AI plan", async () => {
    expect((await ask(undefined)).status).toBe(401);
    const trialOnly = await account("trial-only@example.com");
    const none = await ask(trialOnly.session);
    expect(none.status).toBe(402);
    expect(none.error).toMatch(/AI Tall and AI Latte/);
    const syncOnly = await account("sync-only@example.com", "sync");
    expect((await getKey(syncOnly.session)).status).toBe(402);
    expect((await call("/v1/ai/openrouter/embeddings", { session: syncOnly.session })).status).toBe(405);
    expect((await call("/v1/ai/key", { method: "POST", session: syncOnly.session })).status).toBe(404);
  });

  it("creates one capped key, a whole month's worth, that stays on the server", async () => {
    const pro = await account("pro@example.com", "pro");
    const first = await getKey(pro.session);
    expect(first.status).toBe(200);
    expect(first.text).not.toMatch(/sk-or/);
    expect(first.headers.get("x-secret-upstream")).toBeNull();
    const mine = (await orKeys()).filter((k) => k.name === `brewlm:${pro.id}`);
    expect(mine).toHaveLength(1);
    expect((await last(mine[0].hash)).auth).toBe(`Bearer ${mine[0].key}`);
    await getKey(pro.session);
    expect((await orKeys()).filter((k) => k.name === `brewlm:${pro.id}`)).toHaveLength(1);

    expect(mine[0].limit).toBeCloseTo(AI_MONTHLY.pro, 4);
    const stored = await row(pro.id);
    // Expires a few days after its cycle.
    expect(Date.parse(mine[0].expires_at)).toBe(stored!.cycle_end + 5 * 86_400_000);

    expect(stored?.key_hash).toBe(mine[0].hash);
    expect(stored?.key_enc).not.toContain(mine[0].key.slice(9));
  });

  it("makes one key when two requests arrive at once", async () => {
    const pro = await account("race@example.com", "pro");
    const [a, b] = await Promise.all([getKey(pro.session), getKey(pro.session)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect((await orKeys()).filter((k) => k.name === `brewlm:${pro.id}`)).toHaveLength(1);
  });

  it("gives a plan's trial the trial allowance, and the rest of the cycle when it converts", async () => {
    const t = await account("trialing@example.com", "pro", "trialing");
    await getKey(t.session);
    const trialRow = (await row(t.id))!;
    const hash = trialRow.key_hash!;
    expect((await orKeys()).find((k) => k.hash === hash)?.limit).toBeCloseTo(AI_TRIAL, 4);

    await subscribe(t.id, "pro", "active");
    await getKey(t.session);
    const raised = AI_TRIAL + (AI_MONTHLY.pro - AI_TRIAL) * restOfCycle(trialRow, Date.now());
    expect((await orKeys()).find((k) => k.hash === hash)?.limit).toBeCloseTo(raised, 2);
  });

  it("adds the difference for the rest of the cycle on an upgrade", async () => {
    const u = await account("upgrade@example.com", "pro");
    await getKey(u.session);
    const before = (await row(u.id))!;
    await subscribe(u.id, "max");
    await getKey(u.session);
    const after = (await row(u.id))!;
    expect(after.monthly).toBe(AI_MONTHLY.max);
    expect(after.cap - before.cap).toBeCloseTo((AI_MONTHLY.max - AI_MONTHLY.pro) * restOfCycle(before, Date.now()), 2);
    expect((await orKeys()).find((k) => k.hash === after.key_hash)?.limit).toBeCloseTo(after.cap, 4);
  });

  it("revokes the key when the plan lapses, and a resubscribe (a new payment) starts a fresh cycle", async () => {
    const l = await account("lapse@example.com");
    await subscribe(l.id, "pro", "active", Date.now() + 15 * 86_400_000); // half-way through its month
    await getKey(l.session);
    const old = (await row(l.id))!;
    await setUsage(old.key_hash!, 1.25);

    await subscribe(l.id, "pro", "canceled");
    expect((await getKey(l.session)).status).toBe(402);
    expect((await orKeys()).some((k) => k.hash === old.key_hash)).toBe(false);
    const lapsed = (await row(l.id))!;
    expect(lapsed.carried).toBeCloseTo(1.25, 4);
    expect(lapsed.cap).toBeGreaterThanOrEqual(1.25); // never below what was spent
    expect(lapsed.key_hash).toBeNull();

    const renews = addMonthsClamped(Date.now(), 1);
    await subscribe(l.id, "pro", "active", renews);
    const again = await getKey(l.session);
    expect(again.status).toBe(200);
    const fresh = (await row(l.id))!;
    expect(fresh.cycle_end).toBe(renews); // the new billing day
    expect(fresh.carried).toBe(0);
    expect(fresh.cap).toBe(AI_MONTHLY.pro);
    expect((await orKeys()).find((k) => k.hash === fresh.key_hash)!.limit).toBeCloseTo(AI_MONTHLY.pro, 4);
    // The lapsed cycle's spending is kept for refund quotes.
    const kept = await env.DB.prepare("SELECT plan_spent FROM ai_spend WHERE user_id = ? AND cycle = ?").bind(l.id, old.cycle).first<{ plan_spent: number }>();
    expect(kept?.plan_spent).toBeCloseTo(1.25, 4);
  });

  it("carries on the same month, spending included, when AI comes back within the billing period", async () => {
    const u = await account("comeback@example.com", "max");
    await getKey(u.session);
    const old = (await row(u.id))!;
    await setUsage(old.key_hash!, AI_MONTHLY.max - 0.5);

    // A failed payment that later goes through, then a switch away and back: no fresh allowance either time.
    for (const away of [["max", "past_due"], ["sync", "active"]] as const) {
      await subscribe(u.id, away[0], away[1]);
      expect((await getKey(u.session)).status).toBe(402);
      await subscribe(u.id, "max", "active");
      expect((await getKey(u.session)).status).toBe(200);
      const back = (await row(u.id))!;
      expect(back.cycle).toBe(old.cycle);
      expect(back.carried).toBeCloseTo(AI_MONTHLY.max - 0.5, 4);
      expect(back.cap).toBeLessThanOrEqual(AI_MONTHLY.max + 1e-9);
      const limit = (await orKeys()).find((k) => k.hash === back.key_hash)!.limit;
      expect(limit).toBeLessThanOrEqual(0.5 + 1e-6);
      await setUsage(back.key_hash!, 0);
    }
  });

  it("starts the month on the billing day: a plan bought late in the month gets a whole month", async () => {
    // Bought just now; Polar renews it a month from today (current_period_end).
    const renews = addMonthsClamped(Date.now(), 1);
    const late = await account("late-month@example.com");
    await subscribe(late.id, "max", "active", renews);
    const r = (await reconcile(env, late.id))!;
    expect(r.cap).toBe(AI_MONTHLY.max);
    expect(r.cycle_end).toBe(renews);
    expect(r.cycle_start).toBe(Date.now());
    const usage = (await (await call("/v1/ai/usage", { session: late.session })).json()) as { resetsAt: number };
    expect(usage.resetsAt).toBe(renews);
  });

  it("gives only the rest of the month when Sync moves up to an AI plan mid-period", async () => {
    // On Sync, renewing in two days: the prorated upgrade costs a few cents, so the AI must be too.
    const renews = Date.now() + 2 * 86_400_000;
    const up = await account("late-upgrade@example.com");
    await subscribe(up.id, "sync", "active", renews);
    expect(await reconcile(env, up.id)).toBeNull();
    await subscribe(up.id, "max", "active", renews);
    const r = (await reconcile(env, up.id))!;
    expect(r.cycle_end).toBe(renews);
    const share = (renews - Date.now()) / (r.cycle_end - r.cycle_start);
    expect(r.cap).toBeCloseTo(AI_MONTHLY.max * share, 2);
    expect(r.cap).toBeLessThan(AI_MONTHLY.max * 0.1);
    // The next cycle, once renewed, is a whole month again.
    await subscribe(up.id, "max", "active", addMonthsClamped(renews, 1));
    const rolled = (await reconcile(env, up.id, renews + 3_600_000))!;
    expect(rolled.cap).toBe(AI_MONTHLY.max);
  });

  it("holds a first plan to the slow start's share for its first week", async () => {
    const first = await account("slow-start@example.com");
    await env.DB.prepare("UPDATE users SET ai_paid_since = NULL WHERE id = ?").bind(first.id).run();
    await subscribe(first.id, "max");
    await getKey(first.session);
    const r = (await row(first.id))!;
    expect(r.cap).toBe(AI_MONTHLY.max);
    expect((await orKeys()).find((k) => k.hash === r.key_hash)!.limit).toBeCloseTo(AI_MONTHLY.max * AI_RAMP_SHARE, 4);
  });

  it("counts months from the billing day, clamping to short months", () => {
    const jan31 = Date.UTC(2027, 0, 31, 15, 30);
    expect(addMonthsClamped(jan31, 1)).toBe(Date.UTC(2027, 1, 28, 15, 30));
    expect(addMonthsClamped(jan31, 2)).toBe(Date.UTC(2027, 2, 31, 15, 30));
    expect(addMonthsClamped(jan31, -2)).toBe(Date.UTC(2026, 10, 30, 15, 30));
    // A yearly plan renewing on March 28 has monthly AI cycles on the 28th.
    const c = cycleAround(Date.UTC(2027, 2, 28, 9), Date.UTC(2026, 11, 15));
    expect(c.start).toBe(Date.UTC(2026, 10, 28, 9));
    expect(c.end).toBe(Date.UTC(2026, 11, 28, 9));
    expect(c.label).toBe("2026-11-28T09:00");
    // Exactly on the boundary belongs to the new cycle.
    expect(cycleAround(Date.UTC(2027, 2, 28, 9), Date.UTC(2026, 11, 28, 9)).start).toBe(Date.UTC(2026, 11, 28, 9));
  });

  it("retires the key at the start of a new cycle and starts the full allowance", async () => {
    const r = await account("rollover@example.com", "max");
    await getKey(r.session);
    const old = (await row(r.id))!;
    await setUsage(old.key_hash!, 3);

    const later = old.cycle_end + 3_600_000;
    await subscribe(r.id, "max", "active", addMonthsClamped(old.cycle_end, 1));
    const rolled = (await reconcile(env, r.id, later))!;
    expect(rolled.cycle_start).toBe(old.cycle_end);
    expect(rolled.cycle).not.toBe(old.cycle);
    expect(rolled.cap).toBe(AI_MONTHLY.max);
    expect(rolled.carried).toBe(0);
    expect(rolled.key_hash).toBeNull();
    expect((await orKeys()).some((k) => k.hash === old.key_hash)).toBe(false);
  });
});

describe("BrewLM AI proxy", () => {
  it("runs only the config's models and endpoints", async () => {
    const p = await account("proxy-models@example.com", "pro");
    const chat = { model: AI_CONFIG.tiers.smart.model, messages: [{ role: "user", content: "hi" }], stream: true };
    const ok = await ask(p.session, chat, "chat/completions");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("text/event-stream");
    expect(ok.text).toContain("[DONE]");
    const sent = await last((await row(p.id))!.key_hash!);
    expect(sent.body.user).toBe(p.id);
    expect(sent.referer).toBe("https://brewlm.com");

    expect((await ask(p.session, { ...chat, model: `${AI_CONFIG.tiers.smart.model}:online` }, "chat/completions")).status).toBe(200);
    const other = await ask(p.session, { ...chat, model: "openai/gpt-9-ultra" }, "chat/completions");
    expect(other.status).toBe(403);
    expect(other.error).toMatch(/doesn't run openai\/gpt-9-ultra/);
    expect((await ask(p.session, { ...chat, models: [AI_CONFIG.tiers.fast.model, "openai/gpt-9-ultra"] }, "chat/completions")).status).toBe(403);
    expect((await ask(p.session, { model: AI_CONFIG.roles.tts.model, input: "hi", voice: "Puck" }, "audio/speech")).status).toBe(200);
    expect((await ask(p.session, { model: AI_CONFIG.roles.tts.english.model, input: "hi", voice: "Ava_v3.1" }, "audio/speech")).status).toBe(200);
    const stt = { model: AI_CONFIG.roles.stt.model, input_audio: { data: "AAAA", format: "m4a" } };
    expect((await ask(p.session, stt, "audio/transcriptions")).status).toBe(200);
    const sentStt = await last((await row(p.id))!.key_hash!);
    expect(sentStt.body.user).toBe(p.id);
    expect(sentStt.body.provider).toEqual({ order: AI_CONFIG.roles.stt.providers });
    expect((await ask(p.session, { ...stt, model: "openai/whisper-1" }, "audio/transcriptions")).status).toBe(403);
    expect((await ask(p.session, EMBED, "keys")).status).toBe(404);
    expect((await ask(p.session, EMBED, "../keys")).status).toBe(404);
    expect((await call("/v1/ai/openrouter/embeddings", { method: "POST", session: p.session, body: "not json" })).status).toBe(400);
  });

  it("answers for a retired model with its tier's current one", async () => {
    const p = await account("proxy-retired@example.com", "pro");
    for (const [old, tier] of Object.entries(AI_CONFIG.retired)) {
      const now = AI_CONFIG.tiers[tier].model;
      for (const suffix of ["", ":online"]) {
        const chat = { model: old + suffix, messages: [{ role: "user", content: "hi" }] };
        expect((await ask(p.session, chat, "chat/completions")).status).toBe(200);
        expect((await last((await row(p.id))!.key_hash!)).body.model).toBe(now + suffix);
      }
    }
  });

  it("asks for a tier's thinking level only when the app sends none", async () => {
    const p = await account("proxy-effort@example.com", "pro");
    const send = async (body: Record<string, unknown>) => {
      expect((await ask(p.session, { messages: [{ role: "user", content: "hi" }], ...body }, "chat/completions")).status).toBe(200);
      return (await last((await row(p.id))!.key_hash!)).body.reasoning;
    };
    const best = AI_CONFIG.tiers.best;
    expect(await send({ model: best.model })).toEqual({ effort: best.effort });
    expect(await send({ model: `${best.model}:online` })).toEqual({ effort: best.effort });
    // The user's own pick, and the app's thinking budgets, win.
    expect(await send({ model: best.model, reasoning: { effort: "low" } })).toEqual({ effort: "low" });
    expect(await send({ model: best.model, reasoning: { max_tokens: 1000 } })).toEqual({ max_tokens: 1000 });
    expect(await send({ model: AI_CONFIG.tiers.smart.model })).toBeUndefined();
  });

  it("routes to the config's providers and search engine only when the app names none", async () => {
    const p = await account("proxy-routing@example.com", "pro");
    const send = async (body: Record<string, unknown>) => {
      expect((await ask(p.session, { messages: [{ role: "user", content: "hi" }], ...body }, "chat/completions")).status).toBe(200);
      return (await last((await row(p.id))!.key_hash!)).body;
    };
    const smart = AI_CONFIG.tiers.smart.model;
    const vision = AI_CONFIG.roles.vision;
    // Every routed model is one the config runs (a tier's model changed without its route would go unnoticed).
    const used = JSON.stringify([AI_CONFIG.tiers, AI_CONFIG.roles]);
    for (const model of Object.keys(AI_ROUTING.models)) expect(used).toContain(`"${model}"`);

    expect((await send({ model: AI_CONFIG.tiers.fast.model })).provider).toEqual({ sort: "price" });
    expect((await send({ model: smart })).provider).toEqual({ sort: "price" });
    expect((await send({ model: `${smart}:online` })).provider).toEqual({ sort: "price" });
    expect(await send({ model: vision })).toMatchObject({ model: `${vision}:floor`, provider: { sort: "price" } });
    expect((await send({ model: `${vision}:online` })).model).toBe(`${vision}:online`);
    const recording = [{ role: "user", content: [{ type: "text", text: "Transcribe" }, { type: "input_audio", input_audio: { data: "AAAA", format: "wav" } }] }];
    expect((await send({ model: vision, messages: recording })).model).toBe(vision);
    // The app's own choice stays as sent.
    expect(await send({ model: vision, provider: { order: ["x"] } })).toMatchObject({ model: vision, provider: { order: ["x"] } });

    const web = (extra = {}) => ({ id: "web", max_results: 5, ...extra });
    expect((await send({ model: smart, plugins: [web()] })).plugins).toEqual([web(AI_ROUTING.web)]);
    expect((await send({ model: smart, plugins: [web({ engine: "exa" })] })).plugins).toEqual([web({ engine: "exa" })]);
    expect((await send({ model: smart })).plugins).toBeUndefined();
  });

  it("says when the month's allowance is used up, and blames nobody when BrewLM's credit is", async () => {
    const p = await account("proxy-spent@example.com", "pro");
    await getKey(p.session);
    const r = (await row(p.id))!;
    await setUsage(r.key_hash!, r.cap);
    const spent = await getKey(p.session);
    expect(spent.status).toBe(402);
    expect(spent.error).toMatch(/used this month's BrewLM AI/);
    // OpenRouter's own wording names the key's page and dollar amounts: none of it reaches the app.
    expect(spent.text).not.toMatch(/openrouter\.ai|\$|keys\//);

    await setUsage(r.key_hash!, 0);
    // Other errors keep their message, minus links and OpenRouter's details.
    const other = await ask(p.session, { ...EMBED, input: "fail/region" });
    expect(other.status).toBe(403);
    expect(other.error).toBe("Not available in your region. See");
    expect(other.text).not.toMatch(/openrouter\.ai|provider detail/);

    // Briefly too many requests in progress for BrewLM's balance: the proxy waits and asks again.
    expect((await ask(p.session, { ...EMBED, input: "busy/once" })).status).toBe(200);

    // BrewLM's own budget on OpenRouter is no fault of the subscriber's: "unavailable", no details.
    const budget = await ask(p.session, { ...EMBED, input: "fail/budget" });
    expect(budget.status).toBe(503);
    expect(budget.error).toMatch(/isn't available right now/);
    expect(budget.text).not.toMatch(/openrouter\.ai|\$|guardrail/i);

    await fetch("https://openrouter.test/api/v1/__broke", { method: "POST", body: JSON.stringify({ on: true }) });
    try {
      expect((await getKey(p.session)).status).toBe(503);
    } finally {
      await fetch("https://openrouter.test/api/v1/__broke", { method: "POST", body: JSON.stringify({ on: false }) });
    }
  });

  it("replaces a key OpenRouter no longer knows, keeping what it spent", async () => {
    const p = await account("proxy-lost@example.com", "max");
    await getKey(p.session);
    const old = (await row(p.id))!;
    await setUsage(old.key_hash!, 2);
    // Deleted on OpenRouter's side, behind the server's back.
    const k = (await orKeys()).find((x) => x.hash === old.key_hash)!;
    await fetch(`https://openrouter.test/api/v1/keys/${k.hash}`, { method: "PATCH", headers: { authorization: "Bearer or-mgmt-test" }, body: JSON.stringify({ disabled: true }) });

    expect((await getKey(p.session)).status).toBe(200);
    const now = (await row(p.id))!;
    expect(now.key_hash).not.toBe(old.key_hash);
    expect(now.carried).toBeCloseTo(2, 4);
    expect((await orKeys()).find((x) => x.hash === now.key_hash)?.limit).toBeCloseTo(now.cap + now.topup - 2, 4);
  });
});

describe("BrewLM AI usage", () => {
  it("reports what's left as counts and a fraction, never dollars", async () => {
    const u = await account("usage@example.com", "pro");
    await getKey(u.session);
    const r = (await row(u.id))!;
    await setUsage(r.key_hash!, r.cap / 2);
    const res = await call("/v1/ai/usage", { session: u.session });
    const body = (await res.json()) as { plan: string; usedFraction: number; left: Record<string, number>; resetsAt: number };
    expect(body.plan).toBe("pro");
    expect(body.usedFraction).toBeCloseTo(0.5, 2);
    expect(body.left.audioOverviews).toBe(Math.floor(r.cap / 2 / AI_ESTIMATES.audioOverviews));
    expect(body.resetsAt).toBe(r.cycle_end);
    expect((body as unknown as { topupAdds: Record<string, number> }).topupAdds.audioOverviews).toBe(Math.floor(AI_TOPUP_CREDIT / AI_ESTIMATES.audioOverviews));
    expect(JSON.stringify(body)).not.toMatch(/cap|carried|usd/i);

    const none = await account("usage-none@example.com");
    const empty = (await (await call("/v1/ai/usage", { session: none.session })).json()) as { plan: string | null };
    expect(empty.plan).toBeNull();
  });
});

describe("BrewLM AI cron", () => {
  it("grants new subscribers before first use and revokes lapsed keys", async () => {
    const fresh = await account("cron-new@example.com", "max");
    const gone = await account("cron-gone@example.com", "pro");
    await getKey(gone.session);
    const goneHash = (await row(gone.id))!.key_hash!;
    await subscribe(gone.id, "pro", "canceled");

    const res = await reconcileAll(env);
    expect(res.failed).toBe(0);
    expect((await row(fresh.id))?.monthly).toBe(AI_MONTHLY.max);
    expect((await row(fresh.id))?.key_hash).toBeNull(); // the key waits for first use
    expect((await row(gone.id))?.monthly).toBe(0);
    expect((await orKeys()).some((k) => k.hash === goneHash)).toBe(false);
  });
});
