/**
 * BrewLM kill switch: the last line of defence against a Cloudflare bill,
 * kept apart from the sync server so no bug in that code can switch it off.
 *
 * Every 10 minutes it reads what the whole Cloudflare account has used today
 * (UTC) from Cloudflare's own analytics — Worker requests, Durable Object
 * requests, running time and rows, D1 rows, R2 operations — and prices it at
 * list price, ignoring the monthly amounts included in the plan (so the real
 * bill is lower). It does not care why usage went up, so it catches what the
 * sync server's own meter can miss: a bug in the meter, a flood of requests
 * that never reach the server's code, anything.
 *
 * - Past ALERT_USD: one email a day (REPORT_EMAIL, through Resend).
 * - Past KILL_USD: a firewall rule blocking every request to HOST
 *   (sync.brewlm.com), so requests stop before the Worker runs and nothing
 *   more is billed. It stays until the admin lifts it (POST /unblock, or
 *   delete the "brewlm-killswitch" rule under Security → WAF → Custom rules).
 * - A Cloudflare billing notification sent to POST /webhook blocks at once
 *   (its secret header, cf-webhook-auth, must match KILLSWITCH_TOKEN).
 *
 * Admin routes (authorization: Bearer KILLSWITCH_TOKEN):
 *   GET  /status    → { day, usd, parts, blocked }
 *   POST /block     block HOST now
 *   POST /unblock   lift the block
 *   POST /test      send a test email (to check alerts arrive)
 *
 * Secrets: CF_API_TOKEN (Account Analytics: Read, and Zone WAF: Edit and
 * Zone: Read on the zone), KILLSWITCH_TOKEN, RESEND_API_KEY, REPORT_EMAIL.
 */

interface KillEnv {
  ACCOUNT_ID: string;
  ZONE_NAME: string;
  HOST: string;
  /** The kill switch's own address, on the zone so the firewall can guard it. */
  SELF_HOST?: string;
  ALERT_USD: string;
  KILL_USD: string;
  EMAIL_FROM: string;
  CF_API_TOKEN?: string;
  KILLSWITCH_TOKEN?: string;
  RESEND_API_KEY?: string;
  REPORT_EMAIL?: string;
  STATE: KVNamespace;
}

const API = "https://api.cloudflare.com/client/v4";
const RULE = "brewlm-killswitch";
const PHASE = "http_request_firewall_custom";

/** List prices, US dollars per unit. */
const PRICE = {
  workerRequest: 0.3e-6,
  doRequest: 0.15e-6,
  /** Per GB-second; Durable Objects are billed at 128 MB. */
  doGbSecond: 12.5e-6,
  rowRead: 0.001e-6,
  rowWritten: 1e-6,
  r2ClassA: 4.5e-6,
  r2ClassB: 0.36e-6,
};

function r2Price(action: string): number {
  if (/^(Delete|Abort)/.test(action)) return 0;
  if (/^(Head|Get)|UsageSummary/.test(action)) return PRICE.r2ClassB;
  return PRICE.r2ClassA; // anything else: the dearer class
}

async function cf<T>(env: KillEnv, method: string, path: string, body?: unknown): Promise<T> {
  if (!env.CF_API_TOKEN) throw new Error("CF_API_TOKEN isn't set");
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { authorization: `Bearer ${env.CF_API_TOKEN}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const out = (await res.json().catch(() => null)) as { success?: boolean; result?: T; errors?: unknown; data?: T } | null;
  if (path === "/graphql") {
    if (!res.ok || !out?.data || (out as { errors?: unknown[] }).errors?.length)
      throw new Error(`graphql: HTTP ${res.status} ${JSON.stringify(out?.errors ?? out).slice(0, 300)}`);
    return out.data;
  }
  if (!res.ok || !out?.success) {
    const err = new Error(`${method} ${path}: HTTP ${res.status} ${JSON.stringify(out?.errors ?? out).slice(0, 300)}`);
    (err as Error & { status?: number }).status = res.status;
    throw err;
  }
  return out.result as T;
}

type Sum = Record<string, number>;
interface Usage {
  day: string;
  usd: number;
  parts: Record<string, number>;
}

/** What the account has used today (UTC), priced. */
export async function usage(env: KillEnv, now = Date.now()): Promise<Usage> {
  const day = new Date(now).toISOString().slice(0, 10);
  const query = `query($a: String!, $d: Date!) { viewer { accounts(filter: { accountTag: $a }) {
    workers: workersInvocationsAdaptive(limit: 10000, filter: { date_geq: $d }) { sum { requests } }
    doRequests: durableObjectsInvocationsAdaptiveGroups(limit: 10000, filter: { date_geq: $d }) { sum { requests } }
    doPeriodic: durableObjectsPeriodicGroups(limit: 10000, filter: { date_geq: $d }) { sum { activeTime rowsRead rowsWritten } }
    r2: r2OperationsAdaptiveGroups(limit: 10000, filter: { date_geq: $d }) { sum { requests } dimensions { actionType } }
    d1: d1AnalyticsAdaptiveGroups(limit: 10000, filter: { date_geq: $d }) { sum { rowsRead rowsWritten } }
  } } }`;
  const data = await cf<{ viewer: { accounts: Record<string, { sum: Sum; dimensions?: { actionType: string } }[]>[] } }>(
    env,
    "POST",
    "/graphql",
    { query, variables: { a: env.ACCOUNT_ID, d: day } }
  );
  const acct = data.viewer.accounts[0] ?? {};
  const total = (rows: { sum: Sum }[] | undefined, field: string) => (rows ?? []).reduce((n, r) => n + (r.sum[field] ?? 0), 0);
  const parts = {
    workers: total(acct.workers, "requests") * PRICE.workerRequest,
    doRequests: total(acct.doRequests, "requests") * PRICE.doRequest,
    // activeTime is in microseconds.
    doTime: (total(acct.doPeriodic, "activeTime") / 1e6) * 0.125 * PRICE.doGbSecond,
    doRows: total(acct.doPeriodic, "rowsRead") * PRICE.rowRead + total(acct.doPeriodic, "rowsWritten") * PRICE.rowWritten,
    d1Rows: total(acct.d1, "rowsRead") * PRICE.rowRead + total(acct.d1, "rowsWritten") * PRICE.rowWritten,
    r2: (acct.r2 ?? []).reduce((n, r) => n + (r.sum.requests ?? 0) * r2Price(r.dimensions?.actionType ?? ""), 0),
  };
  const usd = Object.values(parts).reduce((a, b) => a + b, 0);
  return { day, usd, parts };
}

/* --------------------------------- firewall -------------------------------- */

async function zoneId(env: KillEnv): Promise<string> {
  const zones = await cf<{ id: string }[]>(env, "GET", `/zones?name=${encodeURIComponent(env.ZONE_NAME)}`);
  if (!zones[0]) throw new Error(`no zone named ${env.ZONE_NAME}`);
  return zones[0].id;
}

type Ruleset = { id: string; rules?: { id: string; description?: string }[] };

async function entrypoint(env: KillEnv, zone: string): Promise<Ruleset | null> {
  try {
    return await cf<Ruleset>(env, "GET", `/zones/${zone}/rulesets/phases/${PHASE}/entrypoint`);
  } catch (e) {
    if ((e as { status?: number }).status === 404) return null;
    throw e;
  }
}

export async function isBlocked(env: KillEnv): Promise<boolean> {
  const set = await entrypoint(env, await zoneId(env));
  return !!set?.rules?.some((r) => r.description === RULE);
}

/** Block every request to HOST, before it reaches any Worker. The zone's other rules stay as they are. */
export async function block(env: KillEnv): Promise<boolean> {
  const zone = await zoneId(env);
  const set = await entrypoint(env, zone);
  if (set?.rules?.some((r) => r.description === RULE)) return false;
  const rule = { action: "block", expression: `(http.host eq "${env.HOST}")`, description: RULE, enabled: true };
  if (set) await cf(env, "POST", `/zones/${zone}/rulesets/${set.id}/rules`, rule);
  else await cf(env, "PUT", `/zones/${zone}/rulesets/phases/${PHASE}/entrypoint`, { rules: [rule] });
  return true;
}

export async function unblock(env: KillEnv): Promise<boolean> {
  const zone = await zoneId(env);
  const set = await entrypoint(env, zone);
  const rules = set?.rules?.filter((r) => r.description === RULE) ?? [];
  for (const r of rules) await cf(env, "DELETE", `/zones/${zone}/rulesets/${set!.id}/rules/${r.id}`);
  return rules.length > 0;
}

/**
 * Requests to the kill switch's own address without its secret are blocked by
 * the firewall, before they reach (and are billed as) a Worker request: a flood
 * on it costs nothing. Added if missing; kept in step if the secret changes.
 */
export const GUARD = "brewlm-killswitch-guard";
export async function guard(env: KillEnv): Promise<boolean> {
  if (!env.SELF_HOST || !env.KILLSWITCH_TOKEN) return false;
  if (!/^[A-Za-z0-9._-]+$/.test(env.KILLSWITCH_TOKEN)) throw new Error("KILLSWITCH_TOKEN must be letters and digits");
  const t = env.KILLSWITCH_TOKEN;
  const expression =
    `(http.host eq "${env.SELF_HOST}" and not any(http.request.headers["authorization"][*] eq "Bearer ${t}")` +
    ` and not any(http.request.headers["cf-webhook-auth"][*] eq "${t}"))`;
  const zone = await zoneId(env);
  const set = await entrypoint(env, zone);
  const have = (set?.rules ?? []).filter((r) => r.description === GUARD) as { id: string; expression?: string }[];
  if (have.length === 1 && have[0].expression === expression) return false;
  for (const r of have) await cf(env, "DELETE", `/zones/${zone}/rulesets/${set!.id}/rules/${r.id}`);
  const rule = { action: "block", expression, description: GUARD, enabled: true };
  if (set) await cf(env, "POST", `/zones/${zone}/rulesets/${set.id}/rules`, rule);
  else await cf(env, "PUT", `/zones/${zone}/rulesets/phases/${PHASE}/entrypoint`, { rules: [rule] });
  return true;
}

/* ----------------------------------- mail ---------------------------------- */

async function mail(env: KillEnv, subject: string, text: string): Promise<void> {
  if (!env.RESEND_API_KEY || !env.REPORT_EMAIL) {
    console.log(`kill switch email "${subject}" (no RESEND_API_KEY or REPORT_EMAIL):\n${text}`);
    return;
  }
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ from: env.EMAIL_FROM, to: env.REPORT_EMAIL, subject, text }),
  });
  if (!res.ok) throw new Error(`email: Resend HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
}

const money = (x: number) => `$${x.toFixed(2)}`;
const breakdown = (u: Usage) =>
  Object.entries(u.parts)
    .map(([k, v]) => `  ${k}: ${money(v)}`)
    .join("\n");

/* ---------------------------------- watch ---------------------------------- */

/** Every 10 minutes. */
export async function watch(env: KillEnv, now = Date.now()): Promise<Usage & { blocked: boolean; alerted: boolean }> {
  const u = await usage(env, now);
  const alertAt = Number(env.ALERT_USD) || 10;
  const killAt = Number(env.KILL_USD) || 40;
  let blocked = false;
  let alerted = false;
  if (u.usd >= killAt) {
    blocked = await block(env);
    if (blocked)
      await mail(
        env,
        `BrewLM KILL SWITCH: ${env.HOST} blocked (${money(u.usd)} today)`,
        `Cloudflare usage today (UTC) is about ${money(u.usd)} at list price, over KILL_USD (${money(killAt)}), so every request to ${env.HOST} is now blocked by a firewall rule before it reaches the Worker. Sync, shared links, sign-in and BrewLM AI are all off until you lift it.\n\n${breakdown(u)}\n\nFind out what happened first (the sync server's GET /v1/admin/sync shows who cost the most; the dashboard shows Cloudflare's own figures). To lift the block:\n  curl -X POST https://killswitch.brewlm.com/unblock -H "authorization: Bearer $KILLSWITCH_TOKEN"\nor delete the "${RULE}" rule in the dashboard: ${env.ZONE_NAME} → Security → WAF → Custom rules.`
      );
  } else if (u.usd >= alertAt && !(await env.STATE.get(`alert:${u.day}`))) {
    await env.STATE.put(`alert:${u.day}`, "1", { expirationTtl: 3 * 86_400 });
    alerted = true;
    await mail(
      env,
      `BrewLM: ${money(u.usd)} of Cloudflare usage today`,
      `Cloudflare usage today (UTC) is about ${money(u.usd)} at list price, past ALERT_USD (${money(alertAt)}). At ${money(killAt)} the kill switch blocks ${env.HOST}.\n\n${breakdown(u)}`
    );
  }
  return { ...u, blocked, alerted };
}

/* ---------------------------------- routes --------------------------------- */

function sameSecret(given: string | null, secret: string | undefined): boolean {
  if (!given || !secret || given.length !== secret.length) return false;
  const enc = new TextEncoder();
  return crypto.subtle.timingSafeEqual(enc.encode(given), enc.encode(secret));
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export default {
  async fetch(req: Request, env: KillEnv): Promise<Response> {
    const path = new URL(req.url).pathname;
    if (path === "/webhook" && req.method === "POST") {
      if (!sameSecret(req.headers.get("cf-webhook-auth"), env.KILLSWITCH_TOKEN)) return json({ error: "unauthorized" }, 401);
      const text = (await req.text()).slice(0, 4000);
      const blocked = await block(env);
      if (blocked)
        await mail(
          env,
          `BrewLM KILL SWITCH: ${env.HOST} blocked by a Cloudflare billing notification`,
          `A Cloudflare billing notification reached the kill switch, so every request to ${env.HOST} is now blocked.\n\nThe notification:\n${text}\n\nTo lift it: POST /unblock on this worker, or delete the "${RULE}" rule in the dashboard.`
        );
      return json({ blocked: true });
    }
    if (!sameSecret(req.headers.get("authorization")?.replace(/^Bearer /, "") ?? null, env.KILLSWITCH_TOKEN))
      return json({ error: "not found" }, 404);
    try {
      if (path === "/status" && req.method === "GET")
        return json({ ...(await usage(env)), blocked: await isBlocked(env), guardAdded: await guard(env) });
      if (path === "/block" && req.method === "POST") return json({ blocked: true, changed: await block(env) });
      if (path === "/unblock" && req.method === "POST") return json({ blocked: false, changed: await unblock(env) });
      if (path === "/test" && req.method === "POST") {
        const u = await usage(env);
        await mail(
          env,
          "BrewLM kill switch: test email",
          `This is a test from the BrewLM kill switch. Alerts reach you.\n\nCloudflare usage today (UTC): about ${money(u.usd)} at list price.\n${breakdown(u)}\n\nIt emails at ${money(Number(env.ALERT_USD) || 10)} a day and blocks ${env.HOST} at ${money(Number(env.KILL_USD) || 40)}.`
        );
        return json({ sent: !!(env.RESEND_API_KEY && env.REPORT_EMAIL) });
      }
    } catch (e) {
      return json({ error: e instanceof Error ? e.message : String(e) }, 500);
    }
    return json({ error: "not found" }, 404);
  },
  async scheduled(_event: ScheduledController, env: KillEnv, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(guard(env).catch((e) => console.error(`kill switch guard: ${e instanceof Error ? e.message : String(e)}`)));
    ctx.waitUntil(
      watch(env).then(
        (r) => console.log(`kill switch: ${money(r.usd)} today${r.blocked ? ", BLOCKED" : ""}${r.alerted ? ", alerted" : ""}`),
        async (e) => {
          const msg = e instanceof Error ? e.message : String(e);
          console.error(`kill switch: ${msg}`);
          // A kill switch that can't see usage is no kill switch: say so, once a day.
          const day = new Date().toISOString().slice(0, 10);
          if (!(await env.STATE.get(`broken:${day}`))) {
            await env.STATE.put(`broken:${day}`, "1", { expirationTtl: 3 * 86_400 });
            await mail(env, "BrewLM kill switch can't read usage", `The kill switch couldn't check today's Cloudflare usage:\n${msg}\n\nUntil this is fixed it can't block anything.`);
          }
        }
      )
    );
  },
};
