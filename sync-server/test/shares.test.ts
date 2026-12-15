import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { sha256 } from "../src/auth";
import {
  EXACT_VIEWS,
  LAPSED_GRACE_MS,
  MAX_NEW_SHARES_PER_DAY,
  MAX_REPORT_EMAILS_PER_SHARE,
  MAX_REPORTS_KEPT_PER_SHARE,
  MAX_REPORTS_PER_DAY,
  MAX_SHARE_FILES,
  MAX_SHARE_UPLOADS_PER_DAY,
  MAX_SHARES,
  STALE_SHARE_UPLOAD_MS,
  sharedBytes,
  sweepShares,
} from "../src/shares";

const call = (path: string, init?: RequestInit & { session?: string }) =>
  exports.default.fetch(`https://sync.test${path}`, {
    ...init,
    headers: {
      ...(init?.session ? { authorization: `Bearer ${init.session}` } : {}),
      ...(typeof init?.body === "string" && !init.body.startsWith("token=") ? { "content-type": "application/json" } : {}),
      ...((init?.headers as Record<string, string>) ?? {}),
    },
  });

/** A signed-in account; `plan` adds a paid subscription. */
async function account(email: string, plan?: "sync" | "plus"): Promise<{ session: string; vault: string }> {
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
  if (plan)
    await env.DB.prepare(
      "INSERT INTO subscriptions (user_id, polar_subscription_id, plan, status, current_period_end, updated_at) VALUES (?, ?, ?, 'active', ?, ?)"
    )
      .bind(res.vault, `sub-${res.vault}`, plan, now + 30 * 86_400_000, now)
      .run();
  return res;
}

const bytes = (s: string) => new TextEncoder().encode(s);
const put = (path: string, session: string, body: string) =>
  call(path, { method: "PUT", session, body: bytes(body), headers: { "content-length": String(bytes(body).length) } });

async function newShare(session: string): Promise<string> {
  const res = await call("/v1/shares", { method: "POST", session });
  expect(res.status).toBe(200);
  return ((await res.json()) as { id: string }).id;
}

describe("shared links", () => {
  it("publishes, serves to anyone, updates and stops", async () => {
    const { session } = await account("owner@example.com", "sync");
    const id = await newShare(session);
    expect(id).toMatch(/^[0-9a-f]{32}$/);

    // Nothing published yet: not found, not gone.
    expect((await call(`/v1/shares/${id}`)).status).toBe(404);

    const missing = await call(`/v1/shares/${id}/blobs/missing`, { method: "POST", session, body: JSON.stringify({ ids: ["f1", "f2"] }) });
    expect(await missing.json()).toEqual({ missing: ["f1", "f2"] });
    expect((await put(`/v1/shares/${id}/blobs/f1`, session, "file one")).status).toBe(200);
    const again = await call(`/v1/shares/${id}/blobs/missing`, { method: "POST", session, body: JSON.stringify({ ids: ["f1", "f2"] }) });
    expect(await again.json()).toEqual({ missing: ["f2"] });

    const v1 = await put(`/v1/shares/${id}/manifest?expect=0`, session, "snapshot one");
    expect(await v1.json()).toEqual({ version: 1 });

    // Anyone, no account.
    const head = (await (await call(`/v1/shares/${id}`)).json()) as { version: number; bytes: number };
    expect(head.version).toBe(1);
    expect(head.bytes).toBe("file one".length + "snapshot one".length);
    const m = await call(`/v1/shares/${id}/manifest`);
    expect(m.headers.get("x-share-version")).toBe("1");
    expect(await m.text()).toBe("snapshot one");
    expect(await (await call(`/v1/shares/${id}/blobs/f1`)).text()).toBe("file one");

    // A stale update is refused; a current one replaces the snapshot.
    expect((await put(`/v1/shares/${id}/manifest?expect=0`, session, "stale")).status).toBe(409);
    expect(await (await put(`/v1/shares/${id}/manifest?expect=1`, session, "snapshot two")).json()).toEqual({ version: 2 });
    expect(await (await call(`/v1/shares/${id}/manifest`)).text()).toBe("snapshot two");
    const objects = await env.BLOBS.list({ prefix: `_shares/${id}/manifest/` });
    expect(objects.objects).toHaveLength(1);

    const list = (await (await call("/v1/shares", { session })).json()) as { shares: { id: string; views: number }[] };
    expect(list.shares.map((s) => s.id)).toEqual([id]);
    expect(list.shares[0].views).toBe(2);

    expect((await call(`/v1/shares/${id}`, { method: "DELETE", session })).status).toBe(204);
    // Stopped: no files left, but the link says it's gone rather than "not found".
    expect((await call(`/v1/shares/${id}`)).status).toBe(410);
    expect((await call(`/v1/shares/${id}/manifest`)).status).toBe(410);
    expect((await env.BLOBS.list({ prefix: `_shares/${id}/` })).objects).toHaveLength(0);
    expect(await env.DB.prepare("SELECT count(*) AS n FROM share_blobs WHERE share_id = ?").bind(id).first<{ n: number }>()).toEqual({ n: 0 });
    // Gone from the owner's list and count, can't be revived, and stopping again is fine.
    expect(((await (await call("/v1/shares", { session })).json()) as { shares: unknown[] }).shares).toHaveLength(0);
    expect((await put(`/v1/shares/${id}/manifest?expect=2`, session, "back")).status).toBe(404);
    expect((await call(`/v1/shares/${id}`, { method: "DELETE", session })).status).toBe(204);
    const me = (await (await call("/v1/me", { session })).json()) as { sharedBytes: number };
    expect(me.sharedBytes).toBe(0);
  });

  it("needs a paid plan to create or upload, and keeps owners apart", async () => {
    const trial = await account("trial@example.com");
    expect((await call("/v1/shares", { method: "POST", session: trial.session })).status).toBe(402);
    expect((await call("/v1/shares", { method: "POST" })).status).toBe(401);

    const owner = await account("a@example.com", "plus");
    const other = await account("b@example.com", "plus");
    const id = await newShare(owner.session);
    expect((await put(`/v1/shares/${id}/manifest?expect=0`, other.session, "mine now")).status).toBe(404);
    expect((await call(`/v1/shares/${id}`, { method: "DELETE", session: other.session })).status).toBe(404);
    expect((await call(`/v1/shares/${"0".repeat(32)}`)).status).toBe(404);
    expect((await call("/v1/shares/not-an-id")).status).toBe(404);
  });

  it("answers 410 once a link expires or is taken down", async () => {
    const { session } = await account("expiry@example.com", "sync");
    const id = await newShare(session);
    await put(`/v1/shares/${id}/manifest?expect=0`, session, "snap");
    const soon = Date.now() + 60_000;
    expect((await call(`/v1/shares/${id}`, { method: "PATCH", session, body: JSON.stringify({ expiresAt: soon }) })).status).toBe(200);
    expect((await call(`/v1/shares/${id}`, { method: "PATCH", session, body: JSON.stringify({ expiresAt: 5 }) })).status).toBe(400);
    expect((await call(`/v1/shares/${id}`)).status).toBe(200);

    await env.DB.prepare("UPDATE shares SET expires_at = ? WHERE id = ?").bind(Date.now() - 1, id).run();
    expect((await call(`/v1/shares/${id}/manifest`)).status).toBe(410);
    await env.DB.prepare("UPDATE shares SET expires_at = NULL, disabled_at = ? WHERE id = ?").bind(Date.now(), id).run();
    expect((await call(`/v1/shares/${id}`)).status).toBe(410);
    expect((await put(`/v1/shares/${id}/manifest?expect=1`, session, "back")).status).toBe(410);
  });

  it("sweeps files the new version no longer uses", async () => {
    const { session } = await account("sweep@example.com", "sync");
    const id = await newShare(session);
    await put(`/v1/shares/${id}/blobs/old`, session, "old file");
    await put(`/v1/shares/${id}/blobs/kept`, session, "kept file");
    await env.DB.prepare("UPDATE share_blobs SET created_at = 0 WHERE share_id = ?").bind(id).run();
    await put(`/v1/shares/${id}/blobs/fresh`, session, "just uploaded");
    const res = await call(`/v1/shares/${id}/sweep`, { method: "POST", session, body: JSON.stringify({ live: ["kept"] }) });
    expect(await res.json()).toEqual({ removed: 1 });
    expect(await env.BLOBS.head(`_shares/${id}/b/old`)).toBeNull();
    expect(await env.BLOBS.head(`_shares/${id}/b/kept`)).not.toBeNull();
    expect(await env.BLOBS.head(`_shares/${id}/b/fresh`)).not.toBeNull();
    // The running totals follow: two files left.
    const row = await env.DB.prepare("SELECT blob_bytes, blob_count FROM shares WHERE id = ?").bind(id).first();
    expect(row).toEqual({ blob_bytes: "kept file".length + "just uploaded".length, blob_count: 2 });
  });

  it("counts shares against the owner's storage and caps how many", async () => {
    const { session, vault } = await account("quota@example.com", "sync");
    const id = await newShare(session);
    await put(`/v1/shares/${id}/blobs/f`, session, "12345");
    const me = (await (await call("/v1/me", { session })).json()) as { usedBytes: number; sharedBytes: number };
    expect(me.sharedBytes).toBe(5);
    expect(me.usedBytes).toBeGreaterThanOrEqual(5);

    // Full storage: a share file is refused.
    await env.DB.prepare("UPDATE subscriptions SET plan = 'sync' WHERE user_id = ?").bind(vault).run();
    await env.DB.prepare("UPDATE shares SET blob_bytes = blob_bytes + ? WHERE id = ?").bind(10 * 1024 ** 3, id).run();
    expect((await put(`/v1/shares/${id}/blobs/g`, session, "more")).status).toBe(413);

    for (let i = 1; i < MAX_SHARES; i++)
      await env.DB.prepare("INSERT INTO shares (id, owner_id, created_at, updated_at) VALUES (?, ?, 0, 0)")
        .bind(i.toString(16).padStart(32, "f"), vault)
        .run();
    expect((await call("/v1/shares", { method: "POST", session })).status).toBe(429);
  });
});

describe("cost limits", () => {
  const totals = (id: string) =>
    env.DB.prepare("SELECT blob_bytes AS bytes, blob_count AS count FROM shares WHERE id = ?").bind(id).first<{ bytes: number; count: number }>();

  it("keeps a link's file totals as files are added, replaced and the link stops", async () => {
    const { session } = await account("totals@example.com", "sync");
    const id = await newShare(session);
    await put(`/v1/shares/${id}/blobs/a`, session, "aaaa");
    await put(`/v1/shares/${id}/blobs/b`, session, "bb");
    await put(`/v1/shares/${id}/blobs/a`, session, "a"); // replaced: one file, new size
    expect(await totals(id)).toEqual({ bytes: 3, count: 2 });
    await put(`/v1/shares/${id}/manifest?expect=0`, session, "snap");
    const head = (await (await call(`/v1/shares/${id}`)).json()) as { bytes: number };
    expect(head.bytes).toBe(3 + "snap".length);
    expect((await call(`/v1/shares/${id}`, { method: "DELETE", session })).status).toBe(204);
    expect(await totals(id)).toEqual({ bytes: 0, count: 0 });
    // A file arriving for a stopped link is refused, not left in storage.
    expect((await put(`/v1/shares/${id}/blobs/late`, session, "late")).status).toBe(404);
    expect(await env.BLOBS.head(`_shares/${id}/b/late`)).toBeNull();
  });

  it("caps the files in one link, even empty ones", async () => {
    const { session } = await account("files@example.com", "sync");
    const id = await newShare(session);
    await put(`/v1/shares/${id}/blobs/a`, session, "");
    await env.DB.prepare("UPDATE shares SET blob_count = ? WHERE id = ?").bind(MAX_SHARE_FILES, id).run();
    expect((await put(`/v1/shares/${id}/blobs/b`, session, "")).status).toBe(413);
    // Replacing a file it already holds is still fine.
    expect((await put(`/v1/shares/${id}/blobs/a`, session, "x")).status).toBe(200);
  });

  it("holds an upload's space while it arrives, so uploads at once can't share free space", async () => {
    const { session, vault } = await account("race@example.com", "sync");
    const id = await newShare(session);
    const full = 10 * 1024 ** 3;
    // Another link fills the plan to 15 bytes short.
    await env.DB.prepare("INSERT INTO shares (id, owner_id, created_at, updated_at, blob_bytes) VALUES (?, ?, 0, 0, ?)")
      .bind("ee".repeat(16), vault, full - 15)
      .run();
    // A body of known length that arrives only when the test says so.
    const { readable, writable } = new FixedLengthStream(10);
    const feed = writable.getWriter();
    const slow = call(`/v1/shares/${id}/blobs/a`, { method: "PUT", session, body: readable });
    const held = () => env.DB.prepare("SELECT count(*) AS n FROM share_uploads WHERE share_id = ?").bind(id).first<{ n: number }>();
    for (let i = 0; i < 200 && (await held())!.n === 0; i++) await new Promise((r) => setTimeout(r, 5));
    // Let in: its 10 bytes count before they arrive, so a second upload doesn't fit.
    expect(await sharedBytes(env, vault)).toBe(full - 15 + 10);
    expect((await put(`/v1/shares/${id}/blobs/b`, session, "0123456789")).status).toBe(413);
    await feed.write(bytes("0123456789"));
    await feed.close();
    expect((await slow).status).toBe(200);
    expect(await totals(id)).toEqual({ bytes: 10, count: 1 });
    expect(await sharedBytes(env, vault)).toBe(full - 5);
    expect((await held())!.n).toBe(0);
  });

  it("settles uploads a crash left behind: counts a newer copy of a file, deletes the rest", async () => {
    const { session, vault } = await account("settle@example.com", "sync");
    const id = await newShare(session);
    await put(`/v1/shares/${id}/blobs/kept`, session, "old");
    // Cut off after storing, before recording: a newer copy of a file the link
    // holds, a file it never recorded, and a snapshot that never became current.
    await env.BLOBS.put(`_shares/${id}/b/kept`, "newer copy");
    await env.BLOBS.put(`_shares/${id}/b/lost`, "never recorded");
    await env.BLOBS.put(`_shares/${id}/manifest/9-x`, "snapshot");
    const started = Date.now() - STALE_SHARE_UPLOAD_MS - 1000;
    for (const [key, blob] of [
      [`_shares/${id}/b/kept`, "kept"],
      [`_shares/${id}/b/lost`, "lost"],
      [`_shares/${id}/manifest/9-x`, null],
    ])
      await env.DB.prepare("INSERT INTO share_uploads (token, share_id, owner_id, key, blob, size, started) VALUES (?, ?, ?, ?, ?, 100, ?)")
        .bind(crypto.randomUUID(), id, vault, key, blob, started)
        .run();
    // Held, they count.
    expect(await sharedBytes(env, vault)).toBe(3 + 300);
    await sweepShares(env);
    expect(await env.BLOBS.head(`_shares/${id}/b/lost`)).toBeNull();
    expect(await env.BLOBS.head(`_shares/${id}/manifest/9-x`)).toBeNull();
    expect(await env.BLOBS.head(`_shares/${id}/b/kept`)).not.toBeNull();
    expect(await totals(id)).toEqual({ bytes: "newer copy".length, count: 1 });
    expect(await sharedBytes(env, vault)).toBe("newer copy".length);
  });

  it("never lets an older copy of a file replace the counted one", async () => {
    const { session, vault } = await account("older@example.com", "sync");
    const id = await newShare(session);
    await put(`/v1/shares/${id}/blobs/f`, session, "counted copy");
    // The counted copy is the one R2 stored last; an older one turns up afterwards.
    await env.DB.prepare("UPDATE share_blobs SET uploaded_at = ? WHERE share_id = ?").bind(Date.now() + 60_000, id).run();
    await env.DB.prepare("INSERT INTO share_uploads (token, share_id, owner_id, key, blob, size, started) VALUES (?, ?, ?, ?, 'f', 1, ?)")
      .bind(crypto.randomUUID(), id, vault, `_shares/${id}/b/f`, Date.now() - STALE_SHARE_UPLOAD_MS - 1000)
      .run();
    await env.BLOBS.put(`_shares/${id}/b/f`, "");
    await sweepShares(env);
    expect(await totals(id)).toEqual({ bytes: "counted copy".length, count: 1 });
  });

  it("never sweeps a file that's being uploaded", async () => {
    const { session, vault } = await account("sweep-busy@example.com", "sync");
    const id = await newShare(session);
    await put(`/v1/shares/${id}/blobs/a`, session, "aaa");
    await env.DB.prepare("UPDATE share_blobs SET created_at = 0 WHERE share_id = ?").bind(id).run();
    await env.DB.prepare("INSERT INTO share_uploads (token, share_id, owner_id, key, blob, size, started) VALUES (?, ?, ?, ?, 'a', 3, ?)")
      .bind(crypto.randomUUID(), id, vault, `_shares/${id}/b/a`, Date.now())
      .run();
    const res = await call(`/v1/shares/${id}/sweep`, { method: "POST", session, body: JSON.stringify({ live: [] }) });
    expect(await res.json()).toEqual({ removed: 0 });
    expect(await env.BLOBS.head(`_shares/${id}/b/a`)).not.toBeNull();
  });

  it("caps uploads to links per day", async () => {
    const { session, vault } = await account("uploads@example.com", "sync");
    const id = await newShare(session);
    const day = new Date().toISOString().slice(0, 10);
    await env.DB.prepare("INSERT INTO share_upload_days (user_id, day, n) VALUES (?, ?, ?)").bind(vault, day, MAX_SHARE_UPLOADS_PER_DAY).run();
    expect((await put(`/v1/shares/${id}/blobs/a`, session, "a")).status).toBe(429);
    expect((await put(`/v1/shares/${id}/manifest?expect=0`, session, "snap")).status).toBe(429);
    expect((await call(`/v1/shares/${id}/sweep`, { method: "POST", session, body: JSON.stringify({ live: [] }) })).status).toBe(429);
  });

  it("caps new links per day, stopped ones included", async () => {
    const { session, vault } = await account("churn@example.com", "sync");
    const now = Date.now();
    for (let i = 0; i < MAX_NEW_SHARES_PER_DAY; i++)
      await env.DB.prepare("INSERT INTO shares (id, owner_id, created_at, updated_at, stopped_at) VALUES (?, ?, ?, ?, ?)")
        .bind(`${i.toString(16).padStart(30, "0")}ee`, vault, now, now, now)
        .run();
    expect((await call("/v1/shares", { method: "POST", session })).status).toBe(429);
  });

  it("counts views exactly while few, then by sample", async () => {
    const { session } = await account("views@example.com", "sync");
    const id = await newShare(session);
    await put(`/v1/shares/${id}/manifest?expect=0`, session, "snap");
    for (let i = 0; i < 3; i++) expect(await (await call(`/v1/shares/${id}/manifest`)).text()).toBe("snap");
    const views = async () => (await env.DB.prepare("SELECT views FROM shares WHERE id = ?").bind(id).first<{ views: number }>())!.views;
    expect(await views()).toBe(3);
    await env.DB.prepare("UPDATE shares SET views = ? WHERE id = ?").bind(EXACT_VIEWS, id).run();
    for (let i = 0; i < 40; i++) await (await call(`/v1/shares/${id}/manifest`)).arrayBuffer();
    // Sampled: whole steps of the sample size, never one by one.
    expect((await views()) - EXACT_VIEWS).toSatisfy((n: number) => n % 20 === 0);
  });

  it("serves only files the link holds", async () => {
    const { session } = await account("files2@example.com", "sync");
    const id = await newShare(session);
    await put(`/v1/shares/${id}/blobs/f`, session, "first");
    await put(`/v1/shares/${id}/manifest?expect=0`, session, "snap");
    expect(await (await call(`/v1/shares/${id}/blobs/f`)).text()).toBe("first");
    // Replaced under the same name: the new bytes, not a cached copy of the old.
    await new Promise((r) => setTimeout(r, 5));
    await put(`/v1/shares/${id}/blobs/f`, session, "second");
    expect(await (await call(`/v1/shares/${id}/blobs/f`)).text()).toBe("second");
    expect((await call(`/v1/shares/${id}/blobs/nope`)).status).toBe(404);
  });
});

describe("reports, take-downs and the lifecycle", () => {
  async function published(email: string) {
    const acct = await account(email, "sync");
    const id = await newShare(acct.session);
    await put(`/v1/shares/${id}/manifest?expect=0`, acct.session, "snap");
    return { ...acct, id };
  }
  const reportIt = (id: string, reason: unknown, ip = "203.0.113.7") =>
    call(`/v1/shares/${id}/report`, { method: "POST", body: JSON.stringify({ reason }), headers: { "cf-connecting-ip": ip } });

  it("takes reports from anyone, a few a day per address", async () => {
    const { id } = await published("reported@example.com");
    expect((await reportIt(id, "")).status).toBe(400);
    expect((await reportIt("0".repeat(32), "spam")).status).toBe(404);
    for (let i = 0; i < MAX_REPORTS_PER_DAY; i++) expect((await reportIt(id, `spam ${i}`)).status).toBe(200);
    expect((await reportIt(id, "more spam")).status).toBe(429);
    expect((await reportIt(id, "from elsewhere", "198.51.100.1")).status).toBe(200);
    const n = await env.DB.prepare("SELECT count(*) AS n FROM share_reports WHERE share_id = ?").bind(id).first<{ n: number }>();
    expect(n?.n).toBe(MAX_REPORTS_PER_DAY + 1);
  });

  it("keeps only so many reports of one link a day", async () => {
    const { id } = await published("swarmed@example.com");
    for (let i = 0; i < MAX_REPORTS_KEPT_PER_SHARE + 5; i++) expect((await reportIt(id, `spam ${i}`, `192.0.2.${i}`)).status).toBe(200);
    const n = await env.DB.prepare("SELECT count(*) AS n FROM share_reports WHERE share_id = ?").bind(id).first<{ n: number }>();
    expect(n?.n).toBe(MAX_REPORTS_KEPT_PER_SHARE);
    expect(MAX_REPORT_EMAILS_PER_SHARE).toBeLessThan(MAX_REPORTS_KEPT_PER_SHARE);
  });

  it("lets only the admin take a link down and bring it back", async () => {
    const { id } = await published("takedown@example.com");
    const admin = (disabled: boolean, token = "admin-test-token") =>
      call(`/v1/admin/shares/${id}`, { method: "POST", body: JSON.stringify({ disabled }), headers: { authorization: `Bearer ${token}` } });
    expect((await admin(true, "wrong-token-of-same-len")).status).toBe(401);
    expect((await admin(true)).status).toBe(200);
    expect((await call(`/v1/shares/${id}/manifest`)).status).toBe(410);
    expect((await admin(false)).status).toBe(200);
    expect((await call(`/v1/shares/${id}/manifest`)).status).toBe(200);
  });

  it("pauses links 30 days after the owner's plan ends", async () => {
    const { id, vault } = await published("lapsed@example.com");
    await env.DB.prepare("UPDATE users SET trial_ends_at = 0 WHERE id = ?").bind(vault).run();
    const ended = (ms: number) =>
      env.DB.prepare("UPDATE subscriptions SET status = 'canceled', current_period_end = ? WHERE user_id = ?").bind(ms, vault).run();
    await ended(Date.now() - 10 * 86_400_000);
    expect((await call(`/v1/shares/${id}`)).status).toBe(200);
    await ended(Date.now() - LAPSED_GRACE_MS - 86_400_000);
    expect((await call(`/v1/shares/${id}`)).status).toBe(410);
    await env.DB.prepare("UPDATE subscriptions SET status = 'active', current_period_end = ? WHERE user_id = ?")
      .bind(Date.now() + 86_400_000, vault)
      .run();
    expect((await call(`/v1/shares/${id}`)).status).toBe(200);
  });

  it("sweeps expired and abandoned links, files and all", async () => {
    const kept = await published("sweeper@example.com");
    const expired = await published("sweeper2@example.com");
    await put(`/v1/shares/${expired.id}/blobs/f`, expired.session, "file");
    await env.DB.prepare("UPDATE shares SET expires_at = ? WHERE id = ?").bind(Date.now() - 1, expired.id).run();
    const abandoned = await newShare(kept.session);
    await env.DB.prepare("UPDATE shares SET created_at = 0 WHERE id = ?").bind(abandoned).run();
    const fresh = await newShare(kept.session);

    // Earlier tests left links behind too; a run takes a batch at a time.
    while ((await sweepShares(env)).removed > 0);
    const left = (await env.DB.prepare("SELECT id FROM shares WHERE id IN (?, ?, ?, ?)").bind(kept.id, expired.id, abandoned, fresh).all<{ id: string }>()).results.map((r) => r.id);
    // The abandoned one is gone; the expired one keeps a stopped record without its files.
    expect(left.sort()).toEqual([kept.id, expired.id, fresh].sort());
    expect((await env.DB.prepare("SELECT stopped_at FROM shares WHERE id = ?").bind(expired.id).first<{ stopped_at: number | null }>())?.stopped_at).not.toBeNull();
    expect((await call(`/v1/shares/${expired.id}`)).status).toBe(410);
    expect((await env.BLOBS.list({ prefix: `_shares/${expired.id}/` })).objects).toHaveLength(0);
    expect(await env.DB.prepare("SELECT count(*) AS n FROM share_blobs WHERE share_id = ?").bind(expired.id).first<{ n: number }>()).toEqual({ n: 0 });

    // A year later the record is forgotten.
    await env.DB.prepare("UPDATE shares SET stopped_at = 1 WHERE id = ?").bind(expired.id).run();
    await sweepShares(env);
    expect(await env.DB.prepare("SELECT id FROM shares WHERE id = ?").bind(expired.id).first()).toBeNull();
  });
});
