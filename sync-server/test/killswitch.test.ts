/**
 * The kill switch (killswitch/src/index.ts), against a stand-in for
 * Cloudflare's API: it prices the account's usage, emails at the alert, and
 * past the kill adds one firewall rule blocking the sync host, leaving the
 * zone's other rules alone.
 */
import { afterEach, describe, expect, it } from "vitest";
import ks, { block, guard, GUARD, unblock, usage, watch } from "../killswitch/src/index";

type Rule = { id: string; description?: string; expression?: string; action?: string };
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** A fake Cloudflare API: today's usage as given, and one zone's custom firewall rules. */
function fakeCloudflare(day: { workers: number; r2: [string, number][]; doRows?: [number, number]; d1Rows?: [number, number] }) {
  const state = { rules: [{ id: "keep", description: "someone else's rule" }] as Rule[], hasEntrypoint: true, emails: [] as string[] };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const ok = (result: unknown) => Response.json({ success: true, result });
    if (url.hostname === "api.resend.com") {
      state.emails.push(body.subject);
      return Response.json({ id: "x" });
    }
    const path = url.pathname.replace("/client/v4", "");
    if (path === "/graphql")
      return Response.json({
        data: {
          viewer: {
            accounts: [
              {
                workers: [{ sum: { requests: day.workers } }],
                doRequests: [],
                doPeriodic: [{ sum: { activeTime: 0, rowsRead: day.doRows?.[0] ?? 0, rowsWritten: day.doRows?.[1] ?? 0 } }],
                r2: day.r2.map(([actionType, requests]) => ({ sum: { requests }, dimensions: { actionType } })),
                d1: [{ sum: { rowsRead: day.d1Rows?.[0] ?? 0, rowsWritten: day.d1Rows?.[1] ?? 0 } }],
              },
            ],
          },
        },
        errors: null,
      });
    if (path === "/zones") return ok([{ id: "zone1" }]);
    if (path === "/zones/zone1/rulesets/phases/http_request_firewall_custom/entrypoint") {
      if (method === "PUT") {
        state.hasEntrypoint = true;
        state.rules = body.rules.map((r: Rule, i: number) => ({ ...r, id: `r${i}` }));
        return ok({ id: "set1", rules: state.rules });
      }
      if (!state.hasEntrypoint) return Response.json({ success: false, errors: [{ message: "not found" }] }, { status: 404 });
      return ok({ id: "set1", rules: state.rules });
    }
    if (path === "/zones/zone1/rulesets/set1/rules" && method === "POST") {
      state.rules.push({ ...body, id: `r${state.rules.length}` });
      return ok({ id: "set1", rules: state.rules });
    }
    const del = /^\/zones\/zone1\/rulesets\/set1\/rules\/(.+)$/.exec(path);
    if (del && method === "DELETE") {
      state.rules = state.rules.filter((r) => r.id !== del[1]);
      return ok({ id: "set1", rules: state.rules });
    }
    return Response.json({ success: false, errors: [{ message: `unexpected ${method} ${path}` }] }, { status: 500 });
  }) as typeof fetch;
  return state;
}

const kv = () => {
  const m = new Map<string, string>();
  return { get: async (k: string) => m.get(k) ?? null, put: async (k: string, v: string) => void m.set(k, v) } as unknown as KVNamespace;
};
const killEnv = (extra: Record<string, unknown> = {}) =>
  ({
    ACCOUNT_ID: "acct",
    ZONE_NAME: "brewlm.com",
    HOST: "sync.brewlm.com",
    ALERT_USD: "5",
    KILL_USD: "25",
    EMAIL_FROM: "x@brewlm.com",
    CF_API_TOKEN: "token",
    KILLSWITCH_TOKEN: "k".repeat(32),
    RESEND_API_KEY: "re",
    REPORT_EMAIL: "admin@example.com",
    STATE: kv(),
    ...extra,
  }) as Parameters<typeof usage>[0];

describe("kill switch", () => {
  it("prices the day's usage at list price", async () => {
    fakeCloudflare({ workers: 1_000_000, r2: [["PutObject", 1_000_000], ["GetObject", 1_000_000], ["DeleteObject", 9_000_000]], d1Rows: [1e9, 1e6] });
    const u = await usage(killEnv());
    // $0.30 Workers + $4.50 puts + $0.36 gets + free deletes + $1 D1 reads + $1 D1 writes.
    expect(u.usd).toBeCloseTo(0.3 + 4.5 + 0.36 + 1 + 1, 5);
  });

  it("emails once past the alert, and blocks the sync host past the kill, keeping other rules", async () => {
    const env = killEnv();
    const cf = fakeCloudflare({ workers: 0, r2: [], doRows: [0, 6_000_000] });
    const alerted = await watch(env);
    expect(alerted.alerted).toBe(true);
    expect((await watch(env)).alerted).toBe(false);
    expect(cf.emails).toHaveLength(1);

    const cf2 = fakeCloudflare({ workers: 0, r2: [], doRows: [0, 30_000_000] });
    const killed = await watch(env);
    expect(killed.blocked).toBe(true);
    expect(cf2.rules.map((r) => r.description)).toEqual(["someone else's rule", "brewlm-killswitch"]);
    expect(cf2.rules[1].expression).toBe('(http.host eq "sync.brewlm.com")');
    expect(cf2.rules[1].action).toBe("block");
    // Already blocked: no second rule, no second email.
    expect((await watch(env)).blocked).toBe(false);
    expect(cf2.rules).toHaveLength(2);
    expect(cf2.emails).toHaveLength(1);

    expect(await unblock(env)).toBe(true);
    expect(cf2.rules.map((r) => r.description)).toEqual(["someone else's rule"]);
  });

  it("creates the zone's firewall rule list when there is none", async () => {
    const cf = fakeCloudflare({ workers: 0, r2: [] });
    cf.hasEntrypoint = false;
    expect(await block(killEnv())).toBe(true);
    expect(cf.rules.map((r) => r.description)).toEqual(["brewlm-killswitch"]);
  });

  it("blocks on a billing notification with the right secret only", async () => {
    const env = killEnv();
    const cf = fakeCloudflare({ workers: 0, r2: [] });
    const hook = (secret: string) =>
      ks.fetch(new Request("https://ks.test/webhook", { method: "POST", headers: { "cf-webhook-auth": secret }, body: "{}" }), env);
    expect((await hook("wrong")).status).toBe(401);
    expect(cf.rules).toHaveLength(1);
    expect((await hook("k".repeat(32))).status).toBe(200);
    expect(cf.rules.map((r) => r.description)).toContain("brewlm-killswitch");
    // Admin routes need the token; without it they don't exist.
    expect((await ks.fetch(new Request("https://ks.test/status"), env)).status).toBe(404);
  });
});

describe("kill switch guard", () => {
  it("adds one rule blocking its own address without the secret, and keeps it in step", async () => {
    const state = fakeCloudflare({ workers: 0, r2: [] });
    const env = killEnv({ SELF_HOST: "killswitch.brewlm.com" });
    expect(await guard(env)).toBe(true);
    expect(await guard(env)).toBe(false);
    const rules = state.rules.filter((r) => r.description === GUARD);
    expect(rules).toHaveLength(1);
    expect(rules[0].action).toBe("block");
    expect(rules[0].expression).toContain('http.host eq "killswitch.brewlm.com"');
    expect(rules[0].expression).toContain(`"Bearer ${"k".repeat(32)}"`);
    // A new secret replaces the rule; the block rule and others are untouched.
    expect(await guard(killEnv({ SELF_HOST: "killswitch.brewlm.com", KILLSWITCH_TOKEN: "n".repeat(32) }))).toBe(true);
    expect(state.rules.filter((r) => r.description === GUARD)).toHaveLength(1);
    expect(state.rules.some((r) => r.description === "someone else's rule")).toBe(true);
    await block(env);
    await unblock(env);
    expect(state.rules.filter((r) => r.description === GUARD)).toHaveLength(1);
  });
});
