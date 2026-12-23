/**
 * The cost meter (src/meter.ts, src/limits.ts): every billable call priced and
 * stopped at its budget, so a bug or a script can only ever cost so much.
 * These tests put expensive work into routes on purpose and check it stops.
 */
import { createExecutionContext, env, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { sha256 } from "../src/auth";
import worker from "../src/index";
import { ANON, costBudgets, CRON, forgetSpentCache, recordSpend, shareKey, spentToday, UNAUTH } from "../src/limits";
import { Meter, type MeteredResult, meteredD1, meteredEnv, meteredR2, OverBudget, PRICE, runMetered, toNano } from "../src/meter";
import { setSignupPause, setSyncPause, signupsPaused, syncWatch } from "../src/syncGuard";
import { MAX_PULL_BYTES, MAX_SWEEPS_PER_DAY, SWEEP_BATCH, WIPE_ROWS, type Vault } from "../src/vault";

const DEVICE = "00000000-0000-0000-0000-000000000001";
const HLC = (n: number) => `${String(1_700_000_000_000 + n)}:0000:${DEVICE}`;
const DAY = 86_400_000;
const today = () => new Date().toISOString().slice(0, 10);

/** A request through the real handler, with settings overridden (wrangler.jsonc vars). */
async function send(path: string, init: RequestInit & { session?: string } = {}, vars: Record<string, string> = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`https://sync.test${path}`, {
      ...init,
      headers: {
        ...(init.session ? { authorization: `Bearer ${init.session}` } : {}),
        ...(typeof init.body === "string" ? { "content-type": "application/json" } : {}),
        ...((init.headers as Record<string, string>) ?? {}),
      },
    }),
    { ...env, ...vars } as unknown as Env,
    ctx
  );
  await waitOnExecutionContext(ctx);
  return res;
}

async function account(email: string, plan?: "sync"): Promise<{ session: string; vault: string }> {
  const pendingId = `pending-${crypto.randomUUID()}`;
  const token = `token-${crypto.randomUUID()}`;
  const now = Date.now();
  await env.DB.prepare("INSERT INTO sign_ins (pending_hash, token_hash, email, code, created_at, expires_at) VALUES (?, ?, ?, '1234', ?, ?)")
    .bind(await sha256(pendingId), await sha256(token), email, now, now + 60_000)
    .run();
  await exports.default.fetch("https://sync.test/v1/auth/verify", {
    method: "POST",
    body: `token=${encodeURIComponent(token)}`,
    headers: { "content-type": "application/x-www-form-urlencoded" },
  });
  const res = (await (
    await exports.default.fetch("https://sync.test/v1/auth/poll", { method: "POST", body: JSON.stringify({ pendingId }), headers: { "content-type": "application/json" } })
  ).json()) as { session: string; vault: string };
  if (plan)
    await env.DB.prepare(
      "INSERT INTO subscriptions (user_id, polar_subscription_id, plan, status, current_period_end, updated_at) VALUES (?, ?, ?, 'active', ?, ?)"
    )
      .bind(res.vault, `sub-${res.vault}`, plan, now + 30 * DAY, now)
      .run();
  return res;
}

/** A vault call as the Worker makes it (meter.ts meteredVaults), with its cost. */
const metered = (stub: DurableObjectStub<Vault>, method: string, args: unknown[], budget: number) =>
  (stub.metered as unknown as (m: string, a: unknown[], b: number) => Promise<MeteredResult>)(method, args, budget);

const vaultOf = (name: string) => env.VAULT.get(env.VAULT.idFromName(name)) as DurableObjectStub<Vault>;

/** `n` counted files, straight into the vault's table (as a script uploading empty files would leave it). */
async function fillFiles(name: string, n: number, createdAt = 0): Promise<void> {
  await runInDurableObject(vaultOf(name), (_obj, state) => {
    state.storage.transactionSync(() => {
      for (let i = 0; i < n; i++)
        state.storage.sql.exec("INSERT INTO blobs (id, size, created_at, uploaded_at) VALUES (?, 0, ?, 0)", `f${i}`, createdAt);
    });
  });
}

describe("meter", () => {
  it("prices D1 by the rows each query reads and writes, and refuses past its budget", async () => {
    const db = meteredD1(env.DB);
    const m = new Meter(toNano(1));
    await runMetered(m, async () => {
      await db.prepare("INSERT INTO ai_state (name, value, updated_at) VALUES ('meter-test', 'x', 0)").run();
      const row = await db.prepare("SELECT value FROM ai_state WHERE name = ?").bind("meter-test").first<{ value: string }>();
      expect(row?.value).toBe("x");
      expect(await db.prepare("SELECT value FROM ai_state WHERE name = 'meter-test'").first("value")).toBe("x");
    });
    // At least the row written; reads cost a billionth of a dollar each.
    expect(m.close()).toBeGreaterThanOrEqual(PRICE.rowWritten);

    const spent = new Meter(10);
    spent.charge(10);
    await expect(runMetered(spent, () => db.prepare("SELECT 1").all())).rejects.toBeInstanceOf(OverBudget);
  });

  it("prices R2 calls by class, and refuses any billable call made outside a meter", async () => {
    const r2 = meteredR2(env.BLOBS);
    const m = new Meter(toNano(1));
    await runMetered(m, async () => {
      await r2.put("meter/x", "x");
      await r2.head("meter/x");
      await r2.get("meter/x");
      await r2.list({ prefix: "meter/" });
      await r2.delete("meter/x");
    });
    expect(m.close()).toBe(2 * PRICE.r2ClassA + 2 * PRICE.r2ClassB);

    // Fail closed: a metered binding with no meter running refuses.
    const metered = meteredEnv(env);
    expect(() => metered.BLOBS.head("meter/x")).toThrow(OverBudget);
    await expect(metered.DB.prepare("SELECT 1").all()).rejects.toBeInstanceOf(OverBudget);
  });

  it("counts a vault's rows written, its triggers' included, and stops a call before the write that passes its budget", async () => {
    const stub = vaultOf("meter-rows");
    // A new file: its row, its key, and the two running totals its trigger updates.
    const res = await metered(stub, "adoptBlob", ["one", 10, 1], toNano(1));
    expect(res.error).toBeUndefined();
    expect(res.cost).toBeGreaterThanOrEqual(3 * PRICE.rowWritten);

    // A push of 200 new records with budget for a handful: stopped, nothing written.
    const changes = Array.from({ length: 200 }, (_, i) => ({ key: `k${i}`, hlc: HLC(i), payload: "x" }));
    const stopped = await metered(stub, "push", [DEVICE, changes], 20 * PRICE.rowWritten);
    expect(stopped.over).toBe(true);
    const count = await runInDurableObject(stub, (_o, state) => state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM changes").one().n);
    expect(count).toBe(0);
    // With room, it goes through.
    expect((await metered(stub, "push", [DEVICE, changes], toNano(1))).over).toBeUndefined();
  });

  it("stops a request that would cost more than the per-request ceiling", async () => {
    const { session, vault } = await account("meter-costly@example.com", "sync");
    await fillFiles(vault, 20_000);
    const pulled = (await (await send(`/v1/vaults/${vault}/pull?since=0`, { session })).json()) as { cursor: number };
    const sweep = (vars: Record<string, string>) =>
      send(`/v1/vaults/${vault}/blobs/sweep`, { method: "POST", session, body: JSON.stringify({ cursor: pulled.cursor, live: [] }) }, vars);
    // Reading 20,000 rows and deleting 2,000 files is more than $0.000005.
    const res = await sweep({ COST_REQUEST_USD: "0.000005" });
    expect(res.status).toBe(429);
    expect(((await res.json()) as { error: string }).error).toMatch(/cost the server too much/);
    // Nothing was deleted: the whole sweep stopped.
    const left = await runInDurableObject(vaultOf(vault), (_o, state) => state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM blobs").one().n);
    expect(left).toBe(20_000);
  });

  it("charges each request to its account's day, and pauses the account once the day is spent", async () => {
    const { session, vault } = await account("meter-day@example.com", "sync");
    expect((await send(`/v1/vaults/${vault}/pull?since=0`, { session })).status).toBe(200);
    // Recorded one request in many on average (limits.ts recordSpend); with chance on our side, always.
    await recordSpend(env.DB, vault, 1_000, Date.now(), () => 0);
    expect(await spentToday(env, `fresh-${vault}`)).toBe(0);
    const row = await env.DB.prepare("SELECT cost FROM request_days WHERE user_id = ? AND day = ?").bind(vault, today()).first<{ cost: number }>();
    expect(row?.cost).toBeGreaterThan(0);

    // A paid account's first week gets twice the day: spend past both.
    await env.DB.prepare("UPDATE request_days SET cost = ? WHERE user_id = ? AND day = ?").bind(2 * costBudgets(env).paid + 1, vault, today()).run();
    // Past this isolate's 10-second copy of the day's spend.
    const res = await send(`/v1/vaults/${vault}/pull?since=0`, { session }, { COST_DAY_PAID_USD: "0.0000001" });
    expect(res.status).toBe(429);
    expect(((await res.json()) as { error: string }).error).toMatch(/until midnight UTC/);
    // COST_ENFORCE "0" only records.
    expect((await send(`/v1/vaults/${vault}/pull?since=0`, { session }, { COST_DAY_PAID_USD: "0.0000001", COST_ENFORCE: "0" })).status).toBe(200);
  });

  it("charges views of shared links to the owner's link budget, not the owner's own day", async () => {
    const { session, vault } = await account("meter-share@example.com", "sync");
    const created = (await (await send("/v1/shares", { method: "POST", session })).json()) as { id: string };
    const manifest = new TextEncoder().encode("snapshot");
    const up = await send(`/v1/shares/${created.id}/manifest?expect=0`, {
      method: "PUT",
      session,
      body: manifest,
      headers: { "content-length": String(manifest.length) },
    });
    expect(up.status).toBe(200);
    expect((await send(`/v1/shares/${created.id}/manifest`)).status).toBe(200);

    await env.DB.prepare(
      "INSERT INTO request_days (user_id, day, n, cost) VALUES (?, ?, 0, ?) ON CONFLICT (user_id, day) DO UPDATE SET cost = excluded.cost"
    )
      .bind(shareKey(vault), today(), toNano(100))
      .run();
    const res = await send(`/v1/shares/${created.id}/manifest`, {}, { COST_DAY_SHARE_USD: "0.0000001" });
    expect(res.status).toBe(429);
    // The owner still syncs.
    expect((await send(`/v1/vaults/${vault}/pull?since=0`, { session })).status).toBe(200);
  });

  it("pauses sign-in once callers with no account have spent their day", async () => {
    await env.DB.prepare(
      "INSERT INTO request_days (user_id, day, n, cost) VALUES (?, ?, 0, ?) ON CONFLICT (user_id, day) DO UPDATE SET cost = excluded.cost"
    )
      .bind(ANON, today(), toNano(100))
      .run();
    const res = await send("/v1/auth/start", { method: "POST", body: JSON.stringify({ email: "someone@example.com" }) }, { COST_DAY_ANON_USD: "0.0000001" });
    expect(res.status).toBe(503);
    await env.DB.prepare("DELETE FROM request_days WHERE user_id = ?").bind(ANON).run();
    forgetSpentCache();
  });

  it("never lets traffic that sends no sign-in email use up the sign-in budget", async () => {
    // A flood of made-up paths, wrong tokens and sign-in polls, all with no account.
    // Earlier tests' no-account requests (sign-in polls while making accounts)
    // are sometimes recorded here by recordSpend's sampling: start from zero.
    await env.DB.prepare("DELETE FROM request_days WHERE user_id IN (?, ?)").bind(UNAUTH, ANON).run();
    forgetSpentCache();
    expect(await spentToday(env, ANON)).toBe(0);
    expect(await spentToday(env, UNAUTH)).toBe(0);
    for (const path of ["/v1/nothing-here", "/v1/me", "/v1/vaults/someone/pull?since=0"]) await send(path, { session: "not-a-session" });
    await send("/v1/auth/poll", { method: "POST", body: JSON.stringify({ pendingId: "made-up" }) });
    await send("/v1/auth/verify?token=made-up");
    // Recorded apart from the sign-in budget (each request's cost is written
    // one time in many, so the isolate's own copy is what shows it at once).
    expect(await spentToday(env, ANON)).toBe(0);
    expect(await spentToday(env, UNAUTH)).toBeGreaterThan(0);
    // With that bucket far past anything, sign-in still works.
    await env.DB.prepare(
      "INSERT INTO request_days (user_id, day, n, cost) VALUES (?, ?, 0, ?) ON CONFLICT (user_id, day) DO UPDATE SET cost = excluded.cost"
    )
      .bind(UNAUTH, today(), toNano(1000))
      .run();
    forgetSpentCache();
    const res = await send("/v1/auth/start", { method: "POST", body: JSON.stringify({ email: "still-works@example.com" }) });
    expect(res.status).toBe(200);
    // And it doesn't count toward the sync guard's pauses.
    const out = await syncWatch(env);
    expect(out.paused).toBe(false);
    expect(out.noAccountCostUsd).toBeGreaterThanOrEqual(1000);
    await env.DB.prepare("DELETE FROM request_days WHERE user_id = ?").bind(UNAUTH).run();
    await env.DB.prepare("DELETE FROM ai_state WHERE name LIKE 'sync_mark:%'").run();
    forgetSpentCache();
  });

  it("limits sign-in polls and confirm pages per network", async () => {
    // The local runtime doesn't enforce rate limits, so a limiter that refuses, and notes what it was asked.
    const keys: string[] = [];
    const refusing = { limit: async ({ key }: { key: string }) => (keys.push(key), { success: false }) };
    const vars = { ACCOUNT_RATE: refusing } as unknown as Record<string, string>;
    const ip = { "cf-connecting-ip": "2001:db8:1:2:3:4:5:6" };
    expect((await send("/v1/auth/poll", { method: "POST", body: JSON.stringify({ pendingId: "p" }), headers: ip }, vars)).status).toBe(429);
    expect((await send("/v1/auth/verify?token=x", { headers: ip }, vars)).status).toBe(429);
    // Per network: an IPv6 /64 is one key.
    expect(keys).toEqual(["signin:2001:db8:1:2::/64", "signin:2001:db8:1:2::/64"]);
  });

  it("runs the cron jobs under a day's budget, the guards always", async () => {
    await env.DB.prepare(
      "INSERT INTO request_days (user_id, day, n, cost) VALUES (?, ?, 0, ?) ON CONFLICT (user_id, day) DO UPDATE SET cost = excluded.cost"
    )
      .bind(CRON, today(), toNano(5.5))
      .run();
    // A share left abandoned would be swept by the hourly job; with the cron day spent, it isn't.
    await env.DB.prepare("INSERT INTO ai_state (name, value, updated_at) VALUES ('sync_mark:probe:2000-01-01', '1', 0)").run();
    const ctx = createExecutionContext();
    await worker.scheduled({ cron: "*/10 * * * *", scheduledTime: Date.now(), noRetry() {} } as ScheduledController, env, ctx);
    await waitOnExecutionContext(ctx);
    // The guard ran anyway (it clears old marks).
    expect(await env.DB.prepare("SELECT 1 FROM ai_state WHERE name = 'sync_mark:probe:2000-01-01'").first()).toBeNull();
    await env.DB.prepare("DELETE FROM request_days WHERE user_id = ?").bind(CRON).run();
    await env.DB.prepare("DELETE FROM ai_state WHERE name = 'sync_pause' OR name LIKE 'sync_mark:%'").run();
  });

  it("pauses Sync by itself when the day's metered cost passes the ceiling", async () => {
    await env.DB.prepare(
      "INSERT INTO request_days (user_id, day, n, cost) VALUES ('big-spender', ?, 0, ?) ON CONFLICT (user_id, day) DO UPDATE SET cost = excluded.cost"
    )
      .bind(today(), toNano(25))
      .run();
    const out = await syncWatch(env);
    expect(out.paused).toBe(true);
    expect(out.costUsd).toBeGreaterThanOrEqual(25);
    expect(out.unpaidCostUsd).toBeGreaterThanOrEqual(25);
    await setSignupPause(env, 0);
    await env.DB.prepare("DELETE FROM request_days WHERE user_id = 'big-spender'").run();
    await env.DB.prepare("DELETE FROM ai_state WHERE name LIKE 'sync_mark:%'").run();
    await setSyncPause(env, null);
  });
});

describe("fixes from the third audit", () => {
  it("caps sweeps per day and deletes a batch at a time", async () => {
    const name = "meter-sweeps";
    await fillFiles(name, SWEEP_BATCH + 10);
    const stub = vaultOf(name);
    const first = await stub.sweep(name, 0, [], 1, Date.now());
    expect(first.ok && first.removed).toBe(SWEEP_BATCH);
    expect(first.ok && first.more).toBe(true);
    const second = await stub.sweep(name, 0, [], 1, Date.now());
    expect(second.ok && second.removed).toBe(10);
    await runInDurableObject(stub, (_o, state) => {
      state.storage.sql.exec("UPDATE usage SET v = ? WHERE k LIKE 'sweeps:%'", MAX_SWEEPS_PER_DAY);
    });
    expect(await stub.sweep(name, 0, [], 1, Date.now())).toEqual({ ok: false, busy: true });
  });

  it("finds the youngest of many recent files without overflowing the stack", async () => {
    const name = "meter-young";
    await fillFiles(name, 150_000, Date.now());
    const res = await vaultOf(name).sweep(name, 0, [], 1, Date.now());
    expect(res.ok && res.waiting).toBe(150_000);
  }, 30_000); // slow when every test file runs at once

  it("keeps a pull under MAX_PULL_BYTES, always sending at least one record", async () => {
    const stub = vaultOf("meter-pull");
    const big = "x".repeat(1_400_000);
    for (let i = 0; i < 10; i++) await stub.push(DEVICE, [{ key: `big${i}`, hlc: HLC(i), payload: big }]);
    const page = await stub.pull(0, 500);
    expect(page.changes.length).toBe(Math.floor(MAX_PULL_BYTES / 1_400_000));
    expect(page.more).toBe(true);
    const tiny = await stub.pull(0, 1);
    expect(tiny.changes.length).toBe(1);
  });

  it("wipes a big vault a chunk at a time, without per-row trigger writes", async () => {
    const name = "meter-wipe";
    const stub = vaultOf(name);
    await fillFiles(name, WIPE_ROWS + 5);
    await stub.push(DEVICE, [{ key: "k", hlc: HLC(1), payload: "x" }]);
    const cost = await metered(stub, "wipe", [name], toNano(1));
    expect(cost.value).toMatchObject({ done: false });
    // One row and its key per file, no trigger updates: about 2 writes a file, not 4.
    expect(cost.cost).toBeLessThan(WIPE_ROWS * 3 * PRICE.rowWritten);
    const done = (await stub.wipe(name)) as { done: boolean; usedBytes: number };
    expect(done).toEqual({ done: true, usedBytes: 0 });
    expect(await stub.fileCount()).toEqual({ files: 0, uploading: 0 });
    // The triggers are back: a new file counts.
    await stub.adoptBlob("again", 7, 1);
    expect(await stub.fileCount()).toEqual({ files: 1, uploading: 0 });
    expect((await stub.pull(0, 10)).generation).toBe(1);
  });

  it("answers repeated keys in a size check once", async () => {
    const stub = vaultOf("meter-sizes");
    await stub.push(DEVICE, [{ key: "same", hlc: HLC(1), payload: "x" }]);
    const once = await metered(stub, "sizes", [[], ["same"]], toNano(1));
    const many = await metered(stub, "sizes", [[], Array(5000).fill("same")], toNano(1));
    expect(many.value).toEqual(once.value);
    expect(many.cost).toBeLessThan(once.cost + 10 * PRICE.rowWritten);
  });

  it("never lets a flood of new addresses lock existing accounts out of signing in", async () => {
    await account("meter-known@example.com");
    const now = Date.now();
    for (let i = 0; i < 500; i++)
      await env.DB.prepare("INSERT INTO sign_ins (pending_hash, token_hash, email, code, created_at, expires_at, ip) VALUES (?, ?, ?, '1', ?, ?, '')")
        .bind(`flood-p${i}`, `flood-t${i}`, `nobody${i}@example.com`, now, now + 60_000)
        .run();
    const known = await send("/v1/auth/start", { method: "POST", body: JSON.stringify({ email: "meter-known@example.com" }) });
    expect(known.status).toBe(200);
    const fresh = await send("/v1/auth/start", { method: "POST", body: JSON.stringify({ email: "brand-new@example.com" }) });
    expect(fresh.status).toBe(429);
    await env.DB.prepare("DELETE FROM sign_ins WHERE pending_hash LIKE 'flood-%'").run();
  });

  it("stops new sign-ups past the hourly threshold, while existing accounts still sign in", async () => {
    await setSignupPause(env, Date.now() + DAY);
    expect(await signupsPaused(env)).toBe(true);
    const fresh = await send("/v1/auth/start", { method: "POST", body: JSON.stringify({ email: "late@example.com" }) });
    expect(fresh.status).toBe(503);
    const known = await send("/v1/auth/start", { method: "POST", body: JSON.stringify({ email: "meter-known@example.com" }) });
    expect(known.status).toBe(200);
    await setSignupPause(env, 0);
  });

  it("refuses an oversized Polar webhook before reading it", async () => {
    const res = await send("/v1/webhooks/polar", { method: "POST", body: "x".repeat(2 * 1024 * 1024) });
    expect(res.status).toBe(413);
  });
});
