/**
 * The cost guards from the second audit (2026-12-15): what each one stops, so
 * a later change can't quietly bring the bill back.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterAll, describe, expect, it } from "vitest";
import { inboxOf, MAX_SIGN_INS_PER_DAY_ALL, MAX_SIGN_INS_PER_HOUR_ALL, sha256 } from "../src/auth";
import worker from "../src/index";
import { capFactor, ipKey } from "../src/limits";
import { MAX_UPLOADS_IN_FLIGHT, sharedBytes, STALE_SHARE_UPLOAD_MS, sweepShares } from "../src/shares";
import { currentSyncPause, setSignupPause, setSyncPause, signupsPaused, syncWatch } from "../src/syncGuard";
import { MAX_FILES, MAX_OPEN_UPLOADS, MAX_PAYLOAD, RECORD_OVERHEAD, utf8Length, type Vault } from "../src/vault";

const DEVICE = "00000000-0000-0000-0000-000000000001";
const HLC = (n: number) => `${String(1_700_000_000_000 + n)}:0000:${DEVICE}`;
const DAY = 86_400_000;

const call = (path: string, init?: RequestInit & { session?: string }) =>
  exports.default.fetch(`https://sync.test${path}`, {
    ...init,
    headers: {
      ...(init?.session ? { authorization: `Bearer ${init.session}` } : {}),
      ...(typeof init?.body === "string" && !init.body.startsWith("token=") ? { "content-type": "application/json" } : {}),
      ...((init?.headers as Record<string, string>) ?? {}),
    },
  });

async function account(email: string, plan?: "sync"): Promise<{ session: string; vault: string }> {
  const pendingId = `pending-${crypto.randomUUID()}`;
  const token = `token-${crypto.randomUUID()}`;
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO sign_ins (pending_hash, token_hash, email, code, created_at, expires_at) VALUES (?, ?, ?, '1234', ?, ?)"
  )
    .bind(await sha256(pendingId), await sha256(token), email, now, now + 60_000)
    .run();
  await call("/v1/auth/verify", { method: "POST", body: `token=${encodeURIComponent(token)}`, headers: { "content-type": "application/x-www-form-urlencoded" } });
  const res = (await (await call("/v1/auth/poll", { method: "POST", body: JSON.stringify({ pendingId }) })).json()) as { session: string; vault: string };
  if (plan)
    await env.DB.prepare(
      "INSERT INTO subscriptions (user_id, polar_subscription_id, plan, status, current_period_end, updated_at) VALUES (?, ?, ?, 'active', ?, ?)"
    )
      .bind(res.vault, `sub-${res.vault}`, plan, now + 30 * DAY, now)
      .run();
  return res;
}

const bytes = (s: string) => new TextEncoder().encode(s);
const put = (path: string, session: string, body: string) =>
  call(path, { method: "PUT", session, body: bytes(body), headers: { "content-length": String(bytes(body).length) } });

async function eventually(check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("timed out");
}

describe("vault", () => {
  const vault = (name: string) => env.VAULT.get(env.VAULT.idFromName(name));

  it("refuses a push that doesn't fit before writing any of it", async () => {
    await runInDurableObject(vault("push-full"), async (inst: Vault) => {
      const sql = (inst as unknown as { sql: SqlStorage }).sql;
      let writes = 0;
      const exec = sql.exec.bind(sql);
      (sql as { exec: SqlStorage["exec"] }).exec = ((q: string, ...args: unknown[]) => {
        if (/^\s*INSERT INTO changes/.test(q)) writes++;
        return exec(q, ...(args as []));
      }) as SqlStorage["exec"];
      const changes = Array.from({ length: 500 }, (_, i) => ({ key: `k${i}`, hlc: HLC(i), payload: "x".repeat(100) }));
      const res = inst.push(DEVICE, changes, 10_000);
      expect(res.full).toBe(true);
      // Rows written and rolled back are still billed: none may be written at all.
      expect(writes).toBe(0);
      expect(inst.pull(0, 10).changes).toHaveLength(0);
      // One that fits is written whole, once per key, and counted against the day.
      const ok = inst.push(DEVICE, [...changes.slice(0, 3), { key: "k0", hlc: HLC(900), payload: "newer" }], 10_000);
      expect(ok.accepted).toBe(4);
      expect(writes).toBe(4);
      expect(inst.pull(0, 10).changes.find((c) => c.key === "k0")?.payload).toBe("newer");
      expect(inst.usage().records).toBe(2 * (100 + 2 + RECORD_OVERHEAD) + (5 + 2 + RECORD_OVERHEAD));
    });
  });

  it("counts records in UTF-8 bytes, as they're stored", async () => {
    await runInDurableObject(vault("utf8"), async (inst: Vault) => {
      inst.push(DEVICE, [{ key: "k", hlc: HLC(1), payload: "中".repeat(1000) }]);
      expect(inst.usage().records).toBe(3000 + 1 + RECORD_OVERHEAD);
      expect(utf8Length("aé中😀")).toBe(1 + 2 + 3 + 4);
    });
  });

  it("refuses a push with a record too big in UTF-8 before it reaches the vault", async () => {
    const res = await call("/v1/vaults/v-utf8/push", {
      method: "POST",
      headers: { authorization: "Bearer test-token" },
      body: JSON.stringify({ device: DEVICE, changes: [{ key: "k", hlc: HLC(1), payload: "中".repeat(MAX_PAYLOAD / 2) }] }),
    });
    expect(res.status).toBe(400);
  });

  it("keeps file totals running, so no request adds files up one by one", async () => {
    await runInDurableObject(vault("totals"), async (inst: Vault) => {
      const sql = (inst as unknown as { sql: SqlStorage }).sql;
      const actual = () => {
        const b = sql.exec<{ s: number; n: number }>("SELECT coalesce(sum(size), 0) AS s, count(*) AS n FROM blobs").one();
        const u = sql.exec<{ s: number; n: number }>("SELECT coalesce(sum(size), 0) AS s, count(*) AS n FROM uploads").one();
        return { blobs: b.s + u.s, files: b.n, uploading: u.n };
      };
      const check = () => {
        const a = actual();
        expect(inst.usage().blobs).toBe(a.blobs);
        expect(inst.fileCount()).toEqual({ files: a.files, uploading: a.uploading });
      };
      const a = await inst.reserveBlob("totals", "a", 100, 1e9);
      check();
      inst.commitBlob(a.token, "a", 90, 1);
      check();
      const b = await inst.reserveBlob("totals", "b", 50, 1e9);
      inst.abortBlob(b.token);
      check();
      inst.adoptBlob("c", 7, 1);
      const a2 = await inst.reserveBlob("totals", "a", 40, 1e9);
      inst.commitBlob(a2.token, "a", 40, 2); // a smaller, newer copy
      check();
      expect(inst.usage().blobs).toBe(47);
      const swept = await inst.sweep("totals", 0, ["a"], 1, Date.now() + 10 * 60_000);
      expect(swept.ok && swept.removed).toBe(1);
      check();
      while (!(await inst.wipe("totals")).done);
      check();
      expect(inst.usage().total).toBe(0);
    });
  });

  it("caps the files a vault holds, and the uploads open at once", async () => {
    await runInDurableObject(vault("caps"), async (inst: Vault) => {
      const sql = (inst as unknown as { sql: SqlStorage }).sql;
      const a = await inst.reserveBlob("caps", "a", 1, 1e9);
      inst.commitBlob(a.token, "a", 1, 1);
      sql.exec("UPDATE usage SET v = ? WHERE k = 'blob_count'", MAX_FILES);
      expect((await inst.reserveBlob("caps", "new", 1, 1e9)).tooMany).toBe(true);
      // A file it already holds can still be sent again.
      expect((await inst.reserveBlob("caps", "a", 1, 1e9)).ok).toBe(true);
      sql.exec("UPDATE usage SET v = 1 WHERE k = 'blob_count'");
      for (let i = 0; i < MAX_OPEN_UPLOADS; i++) await inst.reserveBlob("caps", `u${i}`, 0, 1e9);
      expect((await inst.reserveBlob("caps", "one-more", 0, 1e9)).crowded).toBe(true);
    });
  });
});

describe("shared links", () => {
  const share = async (session: string) => ((await (await call("/v1/shares", { method: "POST", session })).json()) as { id: string }).id;

  it("deletes a file that lands after its link was stopped", async () => {
    const { session, vault } = await account("stop-race@example.com", "sync");
    const id = await share(session);
    expect((await put(`/v1/shares/${id}/manifest?expect=0`, session, "m")).status).toBe(200);
    const { readable, writable } = new FixedLengthStream(5);
    const feed = writable.getWriter();
    const slow = call(`/v1/shares/${id}/blobs/late`, { method: "PUT", session, body: readable });
    const held = async () => (await env.DB.prepare("SELECT count(*) AS n FROM share_uploads WHERE share_id = ?").bind(id).first<{ n: number }>())!.n;
    await eventually(async () => (await held()) === 1);
    expect((await call(`/v1/shares/${id}`, { method: "DELETE", session })).status).toBe(204);
    // The reservation stays while the upload is on its way (the sweep would settle it if cut off)…
    expect(await held()).toBe(1);
    // …and holds nothing against the owner, the link being stopped.
    expect(await sharedBytes(env, vault)).toBe(0);
    await feed.write(bytes("12345"));
    await feed.close();
    expect((await slow).status).toBe(404);
    await eventually(async () => (await env.BLOBS.head(`_shares/${id}/b/late`)) === null);
    expect(await held()).toBe(0);
    await eventually(async () => (await env.DB.prepare("SELECT count(*) AS n FROM share_r2_deletes").first<{ n: number }>())!.n === 0);
    // Stopping it again lists nothing more.
    expect((await call(`/v1/shares/${id}`, { method: "DELETE", session })).status).toBe(204);
  });

  it("deletes the snapshot an update replaces", async () => {
    const { session } = await account("snap@example.com", "sync");
    const id = await share(session);
    await put(`/v1/shares/${id}/manifest?expect=0`, session, "v1");
    const first = (await env.DB.prepare("SELECT manifest_key FROM shares WHERE id = ?").bind(id).first<{ manifest_key: string }>())!.manifest_key;
    expect((await put(`/v1/shares/${id}/manifest?expect=1`, session, "v2")).status).toBe(200);
    await eventually(async () => (await env.BLOBS.head(first)) === null);
    // A stale update loses, and its own snapshot goes.
    expect((await put(`/v1/shares/${id}/manifest?expect=1`, session, "v2b")).status).toBe(409);
    await eventually(async () => (await env.BLOBS.list({ prefix: `_shares/${id}/manifest/` })).objects.length === 1);
  });

  it("finishes deletions a cut-off request left listed, unless the file is counted again", async () => {
    const { session, vault } = await account("listed@example.com", "sync");
    const id = await share(session);
    await put(`/v1/shares/${id}/blobs/kept`, session, "kept");
    await env.BLOBS.put(`_shares/${id}/b/orphan`, "uncounted");
    const old = Date.now() - 60 * 60_000;
    for (const blob of ["orphan", "kept"])
      await env.DB.prepare("INSERT INTO share_r2_deletes (key, share_id, blob, created_at) VALUES (?, ?, ?, ?)")
        .bind(`_shares/${id}/b/${blob}`, id, blob, old)
        .run();
    await sweepShares(env);
    expect(await env.BLOBS.head(`_shares/${id}/b/orphan`)).toBeNull();
    expect(await env.BLOBS.head(`_shares/${id}/b/kept`)).not.toBeNull();
    expect((await env.DB.prepare("SELECT count(*) AS n FROM share_r2_deletes").first<{ n: number }>())!.n).toBe(0);
    expect(await sharedBytes(env, vault)).toBe(4);
  });

  it("clears storage under a stopped link before forgetting it, and settles its cut-off uploads", async () => {
    const { session, vault } = await account("forget@example.com", "sync");
    const id = await share(session);
    await put(`/v1/shares/${id}/manifest?expect=0`, session, "m");
    await call(`/v1/shares/${id}`, { method: "DELETE", session });
    // Left over from before this fix, and an upload cut off after the stop.
    await env.BLOBS.put(`_shares/${id}/b/leftover`, "x");
    await env.BLOBS.put(`_shares/${id}/b/cut`, "y");
    await env.DB.prepare("INSERT INTO share_uploads (token, share_id, owner_id, key, blob, size, started) VALUES (?, ?, ?, ?, 'cut', 1, ?)")
      .bind(crypto.randomUUID(), id, vault, `_shares/${id}/b/cut`, Date.now() - STALE_SHARE_UPLOAD_MS - 1000)
      .run();
    await sweepShares(env);
    expect(await env.BLOBS.head(`_shares/${id}/b/cut`)).toBeNull();
    await env.DB.prepare("UPDATE shares SET stopped_at = ? WHERE id = ?").bind(Date.now() - 366 * DAY, id).run();
    await sweepShares(env);
    expect((await env.BLOBS.list({ prefix: `_shares/${id}/` })).objects).toHaveLength(0);
    expect(await env.DB.prepare("SELECT 1 FROM shares WHERE id = ?").bind(id).first()).toBeNull();
  });

  it("caps an owner's uploads in flight", async () => {
    const { session, vault } = await account("inflight@example.com", "sync");
    const id = await share(session);
    for (let i = 0; i < MAX_UPLOADS_IN_FLIGHT; i++)
      await env.DB.prepare("INSERT INTO share_uploads (token, share_id, owner_id, key, blob, size, started) VALUES (?, ?, ?, ?, ?, 0, ?)")
        .bind(crypto.randomUUID(), id, vault, `_shares/${id}/b/f${i}`, `f${i}`, Date.now())
        .run();
    expect((await put(`/v1/shares/${id}/blobs/one-more`, session, "z")).status).toBe(429);
  });
});

describe("accounts and sign-in", () => {
  it("gives a free trial once per inbox", async () => {
    expect(inboxOf("Jo.Smith+2@gmail.com")).toBe("josmith@gmail.com");
    const first = await account("jo.smith@gmail.com");
    const again = await account("josmith+brew@gmail.com");
    const plan = async (session: string) => ((await (await call("/v1/me", { session })).json()) as { plan: string }).plan;
    expect(await plan(first.session)).toBe("trial");
    expect(await plan(again.session)).toBe("none");
    // A different person at another address still gets one.
    expect(await plan((await account("someone.else@gmail.com")).session)).toBe("trial");
  });

  it("gives a free trial no first-week allowance", () => {
    expect(capFactor({ created_at: Date.now(), trial: true })).toBe(1);
    expect(capFactor({ created_at: Date.now() })).toBe(2);
  });

  it("limits sign-in emails per IPv6 /64, not per address", async () => {
    expect(ipKey("2001:db8:1:2::abcd")).toBe(ipKey("2001:db8:1:2:ffff:0:0:1"));
    expect(ipKey("2001:db8:1:3::1")).not.toBe(ipKey("2001:db8:1:2::1"));
    const start = (i: number) =>
      call("/v1/auth/start", { method: "POST", body: JSON.stringify({ email: `v6-${i}@example.com` }), headers: { "cf-connecting-ip": `2001:db8:77:1::${i.toString(16)}` } });
    for (let i = 1; i <= 20; i++) expect((await start(i)).status).toBe(200);
    expect((await start(21)).status).toBe(429);
  });

  it("stops sign-in emails for everyone past the hourly total", async () => {
    const now = Date.now();
    const stmt = env.DB.prepare("INSERT INTO sign_ins (pending_hash, token_hash, email, code, created_at, expires_at, ip) VALUES (?, ?, 'flood@example.com', '0000', ?, ?, '')");
    const rows = [];
    for (let i = 0; i < MAX_SIGN_INS_PER_HOUR_ALL; i++) rows.push(stmt.bind(`p-${i}-${now}`, `t-${i}-${now}`, now, now + 60_000));
    await env.DB.batch(rows);
    const res = await call("/v1/auth/start", { method: "POST", body: JSON.stringify({ email: "real@example.com" }), headers: { "cf-connecting-ip": "198.51.100.7" } });
    expect(res.status).toBe(429);
    expect(((await res.json()) as { error: string }).error).toMatch(/a lot of sign-ins/);
    await env.DB.prepare("DELETE FROM sign_ins WHERE email = 'flood@example.com'").run();
  });

  it("stops new-address sign-in emails past the daily total, but existing accounts still sign in", async () => {
    // Spread over the last day, outside the current hour: a slow flood.
    const then = Date.now() - 3 * 60 * 60 * 1000;
    const stmt = env.DB.prepare("INSERT INTO sign_ins (pending_hash, token_hash, email, code, created_at, expires_at, ip, known) VALUES (?, ?, 'slow-flood@example.com', '0000', ?, ?, '', 0)");
    const rows = [];
    for (let i = 0; i < MAX_SIGN_INS_PER_DAY_ALL; i++) rows.push(stmt.bind(`sp-${i}-${then}`, `st-${i}-${then}`, then, then + 60_000));
    await env.DB.batch(rows);
    const fresh = await call("/v1/auth/start", { method: "POST", body: JSON.stringify({ email: "day-new@example.com" }), headers: { "cf-connecting-ip": "198.51.100.8" } });
    expect(fresh.status).toBe(429);
    await account("day-existing@example.com");
    const existing = await call("/v1/auth/start", { method: "POST", body: JSON.stringify({ email: "day-existing@example.com" }), headers: { "cf-connecting-ip": "198.51.100.9" } });
    expect(existing.status).toBe(200);
    await env.DB.prepare("DELETE FROM sign_ins WHERE email = 'slow-flood@example.com'").run();
  });
});

describe("the sync guard", () => {
  afterAll(() => setSyncPause(env, null));

  it("pauses only accounts without a paid plan at the first ceiling, and everyone only at the paid one", async () => {
    const day = new Date().toISOString().slice(0, 10);
    await env.DB.prepare("DELETE FROM ai_state WHERE name LIKE 'sync_mark:%'").run();
    const trial = await account("stage-trial@example.com");
    const paid = await account("stage-paid@example.com", "sync");
    // Throwaway accounts burn their days: past the first ceiling.
    for (let i = 0; i < 40; i++)
      await env.DB.prepare("INSERT INTO request_days (user_id, day, n, cost) VALUES (?, ?, 0, ?)").bind(`throwaway-${i}`, day, 150_000_000).run();
    const first = await syncWatch(env);
    expect(first.paused).toBe(true);
    expect(first.unpaidCostUsd).toBeGreaterThanOrEqual(6);
    expect(await currentSyncPause(env)).toMatchObject({ scope: "untrusted" });
    // The trial waits; the paying customer keeps syncing.
    expect((await call(`/v1/vaults/${trial.vault}/pull?since=0`, { session: trial.session })).status).toBe(503);
    expect((await call(`/v1/vaults/${paid.vault}/pull?since=0`, { session: paid.session })).status).toBe(200);
    // New sign-ups stop; existing accounts still sign in.
    expect((await call("/v1/auth/start", { method: "POST", body: JSON.stringify({ email: "brand-new-stage@example.com" }) })).status).toBe(503);
    expect((await call("/v1/auth/start", { method: "POST", body: JSON.stringify({ email: "stage-trial@example.com" }) })).status).toBe(200);
    // More throwaway spending can't reach the stage that stops everyone.
    for (let i = 40; i < 200; i++)
      await env.DB.prepare("INSERT INTO request_days (user_id, day, n, cost) VALUES (?, ?, 0, ?)").bind(`throwaway-${i}`, day, 150_000_000).run();
    expect((await syncWatch(env)).paused).toBe(false);
    expect(await currentSyncPause(env)).toMatchObject({ scope: "untrusted" });
    // Paid accounts past their own ceiling: everyone pauses, and a later stage 1 doesn't undo it.
    await env.DB.prepare("INSERT INTO request_days (user_id, day, n, cost) VALUES (?, ?, 0, ?) ON CONFLICT (user_id, day) DO UPDATE SET cost = excluded.cost")
      .bind(paid.vault, day, 7_000_000_000)
      .run();
    expect((await syncWatch(env)).paused).toBe(true);
    expect(await currentSyncPause(env)).toMatchObject({ scope: "all" });
    expect((await call(`/v1/vaults/${paid.vault}/pull?since=0`, { session: paid.session })).status).toBe(503);

    await env.DB.prepare("DELETE FROM request_days WHERE user_id LIKE 'throwaway-%' OR user_id = ?").bind(paid.vault).run();
    await env.DB.prepare("DELETE FROM ai_state WHERE name LIKE 'sync_mark:%'").run();
    await setSyncPause(env, null);
    await setSignupPause(env, 0);
  });
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

  it("pauses Sync by itself past the day's request ceiling, until the admin resumes it", async () => {
    const day = new Date().toISOString().slice(0, 10);
    await env.DB.prepare("INSERT INTO request_days (user_id, day, n) VALUES ('guard-test', ?, 900)").bind(day).run();
    const low = { ...env, SYNC_ALERT_REQUESTS: "500", SYNC_CEILING_REQUESTS: "100000" } as unknown as Env;
    const alert = await syncWatch(low);
    expect(alert.alerted).toContain("requests");
    expect(alert.paused).toBe(false);
    // Once a day per figure.
    expect((await syncWatch(low)).alerted).not.toContain("requests");

    // 'guard-test' has no paid plan: stage 1, which pauses only accounts without one.
    const tight = { ...env, SYNC_CEILING_REQUESTS: "800" } as unknown as Env;
    expect((await syncWatch(tight)).paused).toBe(true);
    expect(await currentSyncPause(env)).toMatchObject({ by: "ceiling", scope: "untrusted" });
    expect(await signupsPaused(env)).toBe(true);
    await setSignupPause(env, 0);
    // The admin's pause stops everyone.
    await setSyncPause(env, { by: "admin", scope: "all", reason: "test", at: Date.now(), until: null });
    const ask = (path: string, init?: RequestInit) => worker.fetch(new Request(`https://sync.test${path}`, init), env, ctx);
    for (const path of ["/v1/vaults/v1/pull?since=0", "/v1/auth/start", `/v1/shares/${"ab".repeat(16)}`])
      expect((await ask(path, path === "/v1/auth/start" ? { method: "POST", body: "{}" } : undefined)).status, path).toBe(503);
    // Accounts carry on.
    expect((await ask("/v1/me")).status).toBe(401);

    expect((await ask("/v1/admin/sync/pause", { method: "POST", body: '{"paused":false}' })).status).toBe(401);
    const resume = await ask("/v1/admin/sync/pause", { method: "POST", headers: { authorization: "Bearer admin-test-token" }, body: '{"paused":false}' });
    expect(await resume.json()).toEqual({ paused: false });
    expect((await ask("/v1/vaults/v1/pull?since=0")).status).toBe(401);
  });
});
