/**
 * BrewLM Sync server (Cloudflare Worker).
 *
 * Accounts (auth.ts, billing.ts — D1):
 *   POST   /v1/auth/start            { email } → { pendingId, code, expiresAt }   (emails a link)
 *   GET    /v1/auth/verify?token=    confirm page;  POST (its button) approves → /v1/auth/done
 *   POST   /v1/auth/poll             { pendingId } → { status, session?, email?, vault? }
 *   DELETE /v1/auth/session          sign this device out
 *   GET    /v1/me                    → { email, vault, plan, canSync, limitBytes, usedBytes, aiForSale, … }
 *   POST   /v1/billing/checkout      { plan, interval } or { plan: "topup" } → { url }   (Polar-hosted)
 *   POST   /v1/billing/change        { plan, interval } → { ok, when }   (switch plans; upgrades now, downgrades at renewal)
 *   POST   /v1/billing/portal        → { url }
 *   POST   /v1/billing/cancel        { resume? } → { ok }   (stop renewing, or undo that; refunds.ts)
 *   POST   /v1/billing/refund        { why? } → { result: "asked" }   (refunds.ts)
 *   GET    /v1/refunds/review?token= the admin's page to approve or decline one;  POST (its buttons) decides (refundReview.ts)
 *   GET    /v1/billing/done          "return to BrewLM" page
 *   POST   /v1/webhooks/polar        subscriptions, orders and disputes (disputes.ts) from Polar
 *   POST   /v1/fetch                 { url, method?, headers?, body? } → the page   (fetch.ts; web app)
 *   /v1/shares…                      shared notebook links (shares.ts)
 *   /v1/ai/…                         BrewLM AI: model config, the proxy to OpenRouter, usage (ai.ts)
 *   /v1/admin/ai…                    BrewLM AI pause switch and account blocks (aiGuard.ts; ADMIN_TOKEN)
 *   (SYNC_PAUSED, a secret, answers every vault, /v1/shares, /v1/fetch and /v1/auth/start route with 503:
 *    the emergency stop; the sync guard (syncGuard.ts) pauses the same routes by itself past its ceiling)
 *   /v1/admin/sync…                  the sync guard's figures and pause switch (syncGuard.ts; ADMIN_TOKEN)
 *   GET    /v1/admin/billing/refund-quote?email=   what to refund for the latest plan payment (billing.ts; ADMIN_TOKEN)
 *
 * A vault (one user's library, a Durable Object + R2 prefix):
 *   POST /v1/vaults/:vault/push   { device, changes: [{ key, hlc, payload }] }
 *   GET  /v1/vaults/:vault/pull?since=<seq>&limit=<n>
 *   GET  /v1/vaults/:vault/keys            → { envelope, version }
 *   PUT  /v1/vaults/:vault/keys            { envelope, expectVersion } (409 if stale)
 *   PUT  /v1/vaults/:vault/links/:id       { sealed } → { expires }  (one-time, 10 min)
 *   GET  /v1/vaults/:vault/links/:id       → { sealed }  (deleted as it's read)
 *   GET  /v1/vaults/:vault/links/:id/status → { pending }
 *   DELETE /v1/vaults/:vault/links/:id
 *   POST /v1/vaults/:vault/blobs/missing   { ids } → { missing }
 *   POST /v1/vaults/:vault/blobs/sweep     { cursor, live } → { removed, freed, waiting, retryInMs, usedBytes }  (409 if the vault changed)
 *   POST /v1/vaults/:vault/sizes           { blobs, keys } → { blobs, keys }  (counted bytes)
 *   PUT  /v1/vaults/:vault/blobs/:id       (raw bytes) → { usedBytes }
 *   GET  /v1/vaults/:vault/blobs/:id
 *
 * The web app (another origin) may call every route: CORS_ORIGINS lists the
 * origins allowed. Requests authenticate with a bearer token, never cookies,
 * so allowing an origin grants it nothing a signed-out page couldn't do.
 *
 * Vault requests carry a session token (the vault must be the user's own) or,
 * for local development, SYNC_DEV_TOKEN (any vault, no limits). Uploads need
 * an active plan or trial and stay within its storage limit (402 / 413);
 * reads always work, so a lapsed account can still download its library.
 * `Env` is generated from wrangler.jsonc by `npm run types`.
 */
import { aiRoutes, reconcileAll } from "./ai";
import { aiAdminRoutes, dailySummary, spendWatch } from "./aiGuard";
import { pollSignIn, signOut, signInDone, startSignIn, userForSession, verifySignIn, type User } from "./auth";
import { aiForSale, billingAdminRoutes, billingDone, changePlan, checkout, entitlement, polarWebhook, portal } from "./billing";
import { fetchFail, pageFetch } from "./fetch";
import { capFactor, costBudgets, costEnforced, CRON, DAILY_LIMIT, ipKey, overLimit, recordSpend, SLOW_DOWN, spentToday, sweepRequestDays, type Tier, UNAUTH } from "./limits";
import { Meter, meteredEnv, OverBudget, PRICE, runMetered } from "./meter";
import { cancelPlan, finishRefunds, refundOption, requestRefund } from "./refunds";
import { reviewRefund } from "./refundReview";
import { retentionSweep } from "./retention";
import { sharedBytes, shareRoutes, sweepShares } from "./shares";
import { currentSyncPause, pausesAccount, syncAdminRoutes, syncWatch } from "./syncGuard";
import { HLC_RE, MAX_ENVELOPE, MAX_FILES, MAX_KEY, MAX_PAYLOAD, MAX_PULL, MAX_PUSH, type Change, utf8Length, Vault } from "./vault";

export { Vault };

const VAULT_RE = /^[a-z0-9-]{1,64}$/;
const BLOB_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Workers accept request bodies up to 100 MB. */
const MAX_BLOB = 100 * 1024 * 1024;
const MAX_MISSING = 1000;
/** A sweep's list of files in use; a library of 200k files is far beyond any real one. */
const MAX_LIVE = 200_000;
const MAX_SIZES = 5000;
const UUID_RE = /^[0-9a-f-]{36}$/;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
}

const fail = (status: number, error: string) => json({ error }, status);

/** A push's records together, in UTF-8 bytes; Durable Object calls carry at most 32 MB. */
const MAX_PUSH_BYTES = 20_000_000;


const bearer = (req: Request) => req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";

/**
 * The shared dev token skips accounts entirely, so it only counts on a local
 * server — never on the deployed one, even if the secret were set by mistake.
 */
export function isDevToken(req: Request, env: Env): boolean {
  if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(env.PUBLIC_URL)) return false;
  const token = env.SYNC_DEV_TOKEN;
  const given = bearer(req);
  if (!token || given.length !== token.length) return false;
  const enc = new TextEncoder();
  return crypto.subtle.timingSafeEqual(enc.encode(given), enc.encode(token));
}

/** Who is calling a vault route, and what they may do there. */
interface Caller {
  canWrite: boolean;
  limitBytes: number;
  /** The daily caps' multiplier (limits.ts capFactor). */
  factor: number;
}

async function vaultCaller(req: Request, env: Env, vault: string): Promise<Caller | Response> {
  if (isDevToken(req, env)) return { canWrite: true, limitBytes: Number.MAX_SAFE_INTEGER, factor: 1 };
  const user = await userForSession(env, bearer(req));
  if (!user) return fail(401, "unauthorized");
  if (user.id !== vault) return fail(403, "not your vault");
  const ent = await entitlement(env, user);
  // A free trial gets no first-week allowance (limits.ts capFactor), and its own day's budget.
  const who = { ...user, trial: ent.plan === "trial", tier: tierOf(ent) };
  // The sync guard's first stage pauses accounts without a paid plan only (syncGuard.ts).
  if (await pausesAccount(env, who.tier)) return fail(503, PAUSED);
  const limited = await overLimit(env, who);
  if (limited) return fail(429, limited);
  // Shared links use the same storage as the library.
  return {
    canWrite: ent.canSync,
    limitBytes: Math.max(0, ent.limitBytes - (await sharedBytes(env, user.id))),
    factor: capFactor(who),
  };
}

/** Which day's budget an account gets (limits.ts costBudgets). */
const tierOf = (ent: { canSync: boolean; plan: string }): Tier => (!ent.canSync ? "none" : ent.plan === "trial" ? "trial" : "paid");

/** The web app's page fetches count against an account with an active trial or plan. */
async function fetchCaller(req: Request, env: Env): Promise<string | Response> {
  if (isDevToken(req, env)) return "dev";
  const user = await userForSession(env, bearer(req));
  if (!user) return fetchFail(401, "Signed out — sign in again in Settings → Sync.");
  const ent = await entitlement(env, user);
  if (await pausesAccount(env, tierOf(ent))) return fetchFail(503, PAUSED);
  const limited = await overLimit(env, { ...user, trial: ent.plan === "trial", tier: tierOf(ent) });
  if (limited) return fetchFail(429, limited);
  if (!ent.canSync)
    return fetchFail(402, "Your free trial has ended. Choose a plan to add web pages from this device.");
  return user.id;
}

const NO_PLAN = "Your free trial has ended. Choose a plan to keep syncing; your library can still be downloaded.";

/**
 * Sizes in UTF-8 bytes, as they're stored: a row the Durable Object can't
 * hold (2 MB) would fail the push halfway, after writes that are billed even
 * though they're rolled back.
 */
function validChanges(v: unknown): v is Change[] {
  return (
    Array.isArray(v) &&
    v.length <= MAX_PUSH &&
    v.every(
      (c) =>
        c &&
        typeof c.key === "string" &&
        c.key.length > 0 &&
        c.key.length <= MAX_KEY &&
        typeof c.hlc === "string" &&
        HLC_RE.test(c.hlc) &&
        typeof c.payload === "string" &&
        c.payload.length <= MAX_PAYLOAD &&
        utf8Length(c.payload) <= MAX_PAYLOAD
    ) &&
    v.reduce((n, c) => n + utf8Length(c.payload), 0) <= MAX_PUSH_BYTES
  );
}

async function accountRoutes(req: Request, env: Env, path: string): Promise<Response | null> {
  if (path === "/v1/auth/start" && req.method === "POST") return startSignIn(req, env);
  if (path === "/v1/auth/verify" && (req.method === "GET" || req.method === "POST")) return verifySignIn(req, env);
  if (path === "/v1/auth/done" && req.method === "GET") return signInDone();
  if (path === "/v1/auth/poll" && req.method === "POST") return pollSignIn(req, env);
  if (path === "/v1/billing/done" && req.method === "GET") return billingDone();
  if (path === "/v1/refunds/review" && (req.method === "GET" || req.method === "POST")) return reviewRefund(req, env);
  if (path === "/v1/webhooks/polar" && req.method === "POST") return polarWebhook(req, env);

  const signedIn = ["/v1/auth/session", "/v1/me", "/v1/billing/checkout", "/v1/billing/change", "/v1/billing/portal", "/v1/billing/cancel", "/v1/billing/refund"];
  if (!signedIn.includes(path)) return null;
  const user = await userForSession(env, bearer(req));
  if (!user) return fail(401, "unauthorized");
  const limited = await overLimit(env, user);
  if (limited) return fail(429, limited);
  // Each of these calls Polar, whose own limit everyone shares.
  if (path.startsWith("/v1/billing/") && !(await env.BILLING_RATE.limit({ key: user.id })).success) return fail(429, SLOW_DOWN);
  if (path === "/v1/auth/session" && req.method === "DELETE") return signOut(env, bearer(req));
  if (path === "/v1/me" && req.method === "GET") return me(env, user);
  if (path === "/v1/billing/checkout" && req.method === "POST") return checkout(req, env, user);
  if (path === "/v1/billing/change" && req.method === "POST") return changePlan(req, env, user);
  if (path === "/v1/billing/portal" && req.method === "POST") return portal(env, user);
  if (path === "/v1/billing/cancel" && req.method === "POST") return cancelPlan(req, env, user);
  if (path === "/v1/billing/refund" && req.method === "POST") return requestRefund(req, env, user);
  return fail(405, "method not allowed");
}

async function me(env: Env, user: User): Promise<Response> {
  const ent = await entitlement(env, user);
  const usage = await env.VAULT.get(env.VAULT.idFromName(user.id)).usage();
  const shared = await sharedBytes(env, user.id);
  // Whether the app shows BrewLM AI and the Pro and Max plans to this account (billing.ts aiForSale).
  const aiOffered = aiForSale(env, user) || ent.plan === "pro" || ent.plan === "max";
  // What the refund button does (refunds.ts); only paid plans have one.
  const paid = ent.plan !== "none" && ent.plan !== "trial";
  // Null when it can't be told just now: the app then offers no refund, but the plan still shows.
  const refund = paid
    ? await refundOption(env, user.id).catch((e) => {
        console.error(`refund option ${user.id}: ${e instanceof Error ? e.message : String(e)}`);
        return null;
      })
    : null;
  return json({ email: user.email, vault: user.id, ...ent, usedBytes: usage.total + shared, sharedBytes: shared, aiForSale: aiOffered, refund });
}

/** The request's origin if CORS_ORIGINS allows it. */
function allowedOrigin(req: Request, env: Env): string | null {
  const origin = req.headers.get("origin");
  if (!origin) return null;
  return (env.CORS_ORIGINS ?? "").split(",").some((o) => o.trim() === origin) ? origin : null;
}

const TOO_COSTLY =
  "This request would cost the server too much to run, so it was stopped. If this keeps happening, write to contact@brewlm.com.";

export default {
  /**
   * Every request runs under its own cost meter (meter.ts) with every
   * billable binding metered: a request stops at the per-request ceiling, or
   * at what's left of its account's day once the account is known. What it
   * cost is added to that account's day after the response.
   */
  async fetch(req: Request, rawEnv: Env, ctx: ExecutionContext): Promise<Response> {
    const env = meteredEnv(rawEnv);
    const meter = new Meter(costEnforced(rawEnv) ? costBudgets(rawEnv).request : Number.POSITIVE_INFINITY);
    meter.charge(PRICE.workerRequest);
    // Work that outlives the response is charged too, before the day's total is written.
    const pending: Promise<unknown>[] = [];
    const meteredCtx = {
      waitUntil: (p: Promise<unknown>) => {
        pending.push(p);
        ctx.waitUntil(p);
      },
      passThroughOnException: () => ctx.passThroughOnException(),
      props: ctx.props,
    } as ExecutionContext;
    const res = await runMetered(meter, async () => {
      try {
        return await handle(req, env, meteredCtx);
      } catch (e) {
        if (!(e instanceof OverBudget)) throw e;
        console.error(`cost: stopped ${req.method} ${new URL(req.url).pathname}: ${e.message}`);
        return fail(429, meter.account && meter.limit < costBudgets(rawEnv).request ? DAILY_LIMIT : TOO_COSTLY);
      }
    });
    ctx.waitUntil(
      Promise.allSettled(pending)
        .then(() => recordSpend(rawEnv.DB, meter.account ?? UNAUTH, meter.close()))
        .catch((e) => console.error(`cost: recording: ${e instanceof Error ? e.message : String(e)}`))
    );
    return res;
  },
  /**
   * wrangler.jsonc triggers, each job under its own meter: one run stops at
   * COST_TASK_USD, and the jobs together at COST_DAY_CRON_USD a day (the two
   * guards excepted: they must always run). Hourly: expired and abandoned
   * shared links, AI allowances and keys, (once a day) the BrewLM AI summary,
   * old request counts, lapsed accounts' data (retention.ts), and refunded
   * plans still to end (refunds.ts). Every 10 minutes: BrewLM AI's spend and
   * the sync guard.
   */
  async scheduled(event, rawEnv, ctx) {
    const env = meteredEnv(rawEnv);
    const budgets = costBudgets(rawEnv);
    const enforce = costEnforced(rawEnv);
    const log = (what: string) => (e: unknown) => console.error(`${what}: ${e instanceof Error ? e.message : String(e)}`);
    const task = (name: string, fn: () => Promise<unknown>, guard = false) => {
      const m = new Meter(enforce ? budgets.task : Number.POSITIVE_INFINITY, `cron ${name}`);
      m.account = CRON;
      const run = runMetered(m, async () => {
        if (enforce && !guard) {
          const spent = await spentToday(env, CRON);
          if (spent >= budgets.cron) throw new OverBudget("the cron jobs' day");
          m.limit = Math.min(m.limit, budgets.cron - spent);
        }
        return fn();
      })
        .catch(log(name))
        .finally(() => recordSpend(rawEnv.DB, CRON, m.close()).catch(log("cost recording")));
      ctx.waitUntil(run);
    };
    if (event.cron === "*/10 * * * *") {
      task("ai spend watch", () => spendWatch(env), true);
      task("sync guard", () => syncWatch(env), true);
      return;
    }
    task("shares", () => sweepShares(env).then((r) => r.removed && console.log(`shares: removed ${r.removed}`)));
    task("ai", () => reconcileAll(env).then((r) => r.checked && console.log(`ai: checked ${r.checked}, failed ${r.failed}`)));
    task("ai daily summary", () => dailySummary(env));
    task("finish refunds", () => finishRefunds(env));
    task("request counts", () => sweepRequestDays(env));
    task("retention", () =>
      retentionSweep(env).then((r) => (r.warned || r.deleted) && console.log(`retention: warned ${r.warned}, deleted ${r.deleted}`))
    );
  },
} satisfies ExportedHandler<Env>;

async function handle(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const origin = allowedOrigin(req, env);
  if (req.method === "OPTIONS") {
    if (!origin) return new Response(null, { status: 403 });
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": origin,
        "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE",
        "access-control-allow-headers": "authorization, content-type",
        "access-control-max-age": "86400",
        vary: "Origin",
      },
    });
  }
  const res = await route(req, env, ctx);
  if (!origin) return res;
  const out = new Response(res.body, res);
  out.headers.set("access-control-allow-origin", origin);
  out.headers.set("access-control-expose-headers", "x-final-url, x-brewlm-fetch, x-share-version");
  out.headers.append("vary", "Origin");
  return out;
}

/** The emergency stop for Sync and shared links (README): set to anything but "" or "0". */
export const syncPaused = (env: Env): boolean => !!env.SYNC_PAUSED && env.SYNC_PAUSED !== "0";
const PAUSED = "BrewLM Sync is paused for a short while. Everything on your devices is safe, and syncing picks up on its own.";
/**
 * What SYNC_PAUSED (and the sync guard) stops: everything that reads or writes
 * vaults, shared links or fetched pages (admin take-downs aside), and new
 * sign-in emails. Signed-in devices, billing and BrewLM AI carry on.
 */
const PAUSABLE = /^\/v1\/(vaults\/|shares(\/|$)|fetch$|auth\/start$)/;

async function route(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const url = new URL(req.url);
  // Before anything else, so a paused request costs no Durable Object or storage call (and, with
  // SYNC_PAUSED, no database call; the guard's pause is one read per isolate every 10 seconds).
  // A pause of the guard's first stage (accounts without a paid plan) is applied
  // once the caller is known (vaultCaller, fetchCaller; new sign-ups by signupsPaused).
  if (PAUSABLE.test(url.pathname) && (syncPaused(env) || (await currentSyncPause(env))?.scope === "all")) return fail(503, PAUSED);
  // Sign-in polls and confirm pages need no account: a limit per network, so
  // nobody can hammer them. (Sending a sign-in email is charged to the
  // sign-in budget inside startSignIn, which has its own limits.)
  if (/^\/v1\/auth\/(verify|poll)$/.test(url.pathname)) {
    const ip = req.headers.get("cf-connecting-ip") ?? "";
    if (ip && !(await env.ACCOUNT_RATE.limit({ key: `signin:${ipKey(ip)}` })).success) return fail(429, SLOW_DOWN);
  }
  const account = await accountRoutes(req, env, url.pathname);
  if (account) return account;
  const shared = await shareRoutes(req, env, url.pathname, ctx);
  if (shared) return shared;
  const aiAdmin = await aiAdminRoutes(req, env, url.pathname);
  if (aiAdmin) return aiAdmin;
  const syncAdmin = await syncAdminRoutes(req, env, url.pathname);
  if (syncAdmin) return syncAdmin;
  const billingAdmin = await billingAdminRoutes(req, env, url.pathname);
  if (billingAdmin) return billingAdmin;
  const ai = await aiRoutes(req, env, url.pathname, ctx);
  if (ai) return ai;
  if (url.pathname === "/v1/fetch") {
    if (req.method !== "POST") return fetchFail(405, "method not allowed");
    const who = await fetchCaller(req, env);
    return typeof who === "string" ? pageFetch(req, env, who) : who;
  }

  const m = /^\/v1\/vaults\/([^/]+)\/(push|pull|keys|sizes|links\/([0-9a-f]{64})(\/status)?|blobs\/missing|blobs\/sweep|blobs\/([^/]+))$/.exec(url.pathname);
  if (!m) return fail(404, "not found");
  const [, vault, op, linkId, linkStatus, blobId] = m;
  if (!VAULT_RE.test(vault)) return fail(400, "bad vault id");
  const caller = await vaultCaller(req, env, vault);
  if (caller instanceof Response) return caller;
  const stub = env.VAULT.get(env.VAULT.idFromName(vault));

  if (op === "blobs/sweep") {
    // Allowed without a plan too: it only ever frees space.
    if (req.method !== "POST") return fail(405, "method not allowed");
    const body = await req.json<{ cursor?: unknown; live?: unknown }>().catch(() => ({}) as Record<string, unknown>);
    const { cursor, live } = body as { cursor?: unknown; live?: unknown };
    if (!Number.isSafeInteger(cursor) || (cursor as number) < 0) return fail(400, "bad cursor");
    if (!Array.isArray(live) || live.length > MAX_LIVE || !live.every((id) => typeof id === "string" && BLOB_RE.test(id)))
      return fail(400, "bad live list");
    const res = await stub.sweep(vault, cursor as number, live as string[], caller.factor);
    if (!res.ok && res.busy) return fail(429, "Too many clean-ups today. Unused files are removed tomorrow.");
    if (!res.ok) return json({ error: "the vault changed; sync and try again" }, 409);
    const { ok: _, ...out } = res;
    return json(out);
  }
  if (op === "sizes") {
    if (req.method !== "POST") return fail(405, "method not allowed");
    const body = await req.json<{ blobs?: unknown; keys?: unknown }>().catch(() => ({}) as Record<string, unknown>);
    const { blobs, keys } = body as { blobs?: unknown; keys?: unknown };
    const ok = (v: unknown, re: RegExp | null) =>
      Array.isArray(v) && v.length <= MAX_SIZES && v.every((x) => typeof x === "string" && (re ? re.test(x) : x.length <= MAX_KEY));
    if (!ok(blobs, BLOB_RE) || !ok(keys, null)) return fail(400, "bad lists");
    return json(await stub.sizes(blobs as string[], keys as string[]));
  }

  if (op === "blobs/missing") {
    if (req.method !== "POST") return fail(405, "method not allowed");
    const body = await req.json<{ ids?: unknown }>().catch(() => ({ ids: undefined }));
    const ids = body.ids;
    if (!Array.isArray(ids) || ids.length > MAX_MISSING || !ids.every((id) => typeof id === "string" && BLOB_RE.test(id)))
      return fail(400, "bad ids");
    const check = await stub.checkFiles(ids, caller.factor);
    const counted = new Set(check.counted);
    // Past the day's R2 lookups: the vault's own list answers.
    if (!check.lookup) return json({ missing: ids.filter((id) => !counted.has(id)) });
    // Counted files are looked up too: one a sweep deleted from R2 but couldn't uncount must show as missing.
    const heads = await Promise.all(ids.map((id) => env.BLOBS.head(`${vault}/${id}`)));
    // A stored file the vault doesn't count (its upload's bookkeeping was lost) counts now.
    for (const [i, obj] of heads.entries())
      if (obj && !counted.has(ids[i])) await stub.adoptBlob(ids[i], obj.size, obj.uploaded.getTime());
    return json({ missing: ids.filter((_, i) => !heads[i]) });
  }
  if (blobId !== undefined) {
    if (!BLOB_RE.test(blobId)) return fail(400, "bad blob id");
    const key = `${vault}/${blobId}`;
    if (req.method === "GET") {
      const obj = await env.BLOBS.get(key);
      if (!obj) return fail(404, "no such blob");
      // Never serve a file that doesn't count against the plan.
      await stub.adoptBlob(blobId, obj.size, obj.uploaded.getTime());
      return new Response(obj.body, {
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(obj.size),
          "x-content-type-options": "nosniff",
        },
      });
    }
    if (req.method === "PUT") {
      if (!caller.canWrite) return fail(402, NO_PLAN);
      const size = Number(req.headers.get("content-length") ?? "-1");
      if (!Number.isSafeInteger(size) || size < 0) return fail(411, "content-length required");
      if (size > MAX_BLOB) return fail(413, "blob too large");
      const reserved = await stub.reserveBlob(vault, blobId, size, caller.limitBytes, caller.factor);
      if (reserved.busy) return fail(429, "Too many uploads today. Syncing continues tomorrow.");
      if (reserved.crowded) return fail(429, "Too many uploads at once. Syncing tries again shortly.");
      // Answered as "storage full", so the app stops sending files the same way.
      if (reserved.tooMany)
        return json({ error: "storage full", reason: `A library can hold up to ${MAX_FILES.toLocaleString("en-US")} files.` }, 413);
      if (!reserved.ok) return fail(413, "storage full");
      let stored: R2Object | null = null;
      try {
        // Exactly the bytes reserved: a body longer (or shorter) than its
        // content-length fails here instead of being stored.
        const body = req.body && size > 0 ? req.body.pipeThrough(new FixedLengthStream(size)) : new Uint8Array(0);
        stored = await env.BLOBS.put(key, body);
      } catch {
        /* handled below */
      }
      if (!stored) {
        // Nothing (or not all of it) arrived: give the reservation back.
        await stub.abortBlob(reserved.token);
        return fail(502, "upload didn't complete");
      }
      return json({ usedBytes: await stub.commitBlob(reserved.token, blobId, stored.size, stored.uploaded.getTime()) });
    }
    return fail(405, "method not allowed");
  }

  if (linkId !== undefined) {
    if (linkStatus) {
      if (req.method !== "GET") return fail(405, "method not allowed");
      return json({ pending: await stub.linkPending(linkId) });
    }
    if (req.method === "GET") {
      const sealed = await stub.takeLink(linkId);
      return sealed ? json({ sealed }) : fail(404, "no such link (used, cancelled or expired)");
    }
    if (req.method === "DELETE") {
      await stub.cancelLink(linkId);
      return new Response(null, { status: 204 });
    }
    if (req.method !== "PUT") return fail(405, "method not allowed");
    const body = await req.json<{ sealed?: unknown }>().catch(() => ({}) as { sealed?: unknown });
    if (typeof body.sealed !== "string" || body.sealed.length === 0 || body.sealed.length > MAX_ENVELOPE)
      return fail(400, "bad sealed key");
    const res = await stub.putLink(linkId, body.sealed);
    return res.ok ? json({ expires: res.expires }) : fail(429, "too many open device links");
  }

  if (op === "keys") {
    if (req.method === "GET") return json(await stub.getKeys());
    if (req.method !== "PUT") return fail(405, "method not allowed");
    const body = await req.json<{ envelope?: unknown; expectVersion?: unknown }>().catch(() => ({}) as Record<string, unknown>);
    const { envelope, expectVersion } = body as { envelope?: unknown; expectVersion?: unknown };
    if (typeof envelope !== "string" || envelope.length === 0 || envelope.length > MAX_ENVELOPE)
      return fail(400, "bad envelope");
    if (!Number.isSafeInteger(expectVersion) || (expectVersion as number) < 0) return fail(400, "bad expectVersion");
    const res = await stub.putKeys(envelope, expectVersion as number);
    return res.ok ? json({ version: res.version }) : json({ error: "envelope changed", version: res.version }, 409);
  }

  if (op === "pull") {
    if (req.method !== "GET") return fail(405, "method not allowed");
    const since = Number(url.searchParams.get("since") ?? "0");
    const limit = Number(url.searchParams.get("limit") ?? String(MAX_PULL));
    if (!Number.isSafeInteger(since) || since < 0) return fail(400, "bad since");
    if (!Number.isSafeInteger(limit) || limit < 1) return fail(400, "bad limit");
    return json(await stub.pull(since, Math.min(limit, MAX_PULL)));
  }

  if (req.method !== "POST") return fail(405, "method not allowed");
  if (!caller.canWrite) return fail(402, NO_PLAN);
  let body: { device?: unknown; changes?: unknown };
  try {
    body = await req.json();
  } catch {
    return fail(400, "bad json");
  }
  if (typeof body.device !== "string" || !UUID_RE.test(body.device)) return fail(400, "bad device");
  if (!validChanges(body.changes)) return fail(400, "bad changes");
  const res = await stub.push(body.device, body.changes, caller.limitBytes, caller.factor);
  if (res.busy) return fail(429, "Too many changes today. Syncing continues tomorrow.");
  return res.full ? fail(413, "storage full") : json(res);
}
