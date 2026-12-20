// Buying a plan with BrewLM AI turns it on: the real settings and sync code,
// against a fake server whose plan changes as Polar's webhook would change it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const settings = new Map<string, string>();
const kv = new Map<string, unknown>();
let plan = "trial";
let online = true;
const opened: string[] = [];

vi.mock("./modelLimits", () => ({ loadOpenRouterCatalog: async () => [] }));
vi.mock("./db", () => ({
  SYNCED_TABLES: {},
  uid: () => "id",
  blobRecency: async () => [],
  referencedBlobRefs: async () => [],
  getDb: async () => ({ select: async () => [], execute: async () => ({}) }),
  getSetting: async (k: string) => settings.get(k) ?? "",
  hasSetting: async (k: string) => settings.has(k),
  setSetting: async (k: string, v: string) => void settings.set(k, v),
}));
vi.mock("../platform", () => ({
  platform: {
    kind: "desktop",
    kv: {
      get: async (k: string) => kv.get(k),
      set: async (k: string, v: unknown) => void kv.set(k, v),
      delete: async (k: string) => void kv.delete(k),
    },
    blobs: {},
    sync: { log: () => {}, config: async () => ({ url: "https://sync.test" }) },
    openUrl: async (url: string) => void opened.push(url),
    fetch: async (url: string) => {
      if (!online) throw new Error("offline");
      if (url.endsWith("/v1/me"))
        return Response.json({ email: "a@b.c", vault: "v", plan, canSync: true, limitBytes: 10, usedBytes: 0, trialEndsAt: 0, periodEnd: null, interval: "month" });
      if (url.endsWith("/v1/billing/checkout")) return Response.json({ url: "https://polar.test/pay" });
      if (url.endsWith("/v1/billing/change")) return Response.json({ ok: true, when: "now" });
      return Response.json({ error: "not found" }, { status: 404 });
    },
  },
}));

/** Opening the app, signed in or not: fresh modules over what the device kept. */
async function launch() {
  vi.resetModules();
  const sync = await import("./sync");
  const lib = await import("./settings");
  const { followAiPlan } = await import("./aiPlan");
  const announced = vi.fn();
  sync.onRemoteChanges(announced);
  const stop = followAiPlan();
  await sync.startSync();
  await settle();
  return { ...sync, ...lib, announced, stop };
}
const settle = () => vi.advanceTimersByTimeAsync(0);
const now = async (app: Awaited<ReturnType<typeof launch>>) => {
  const s = await app.loadSettings();
  return { provider: s.provider, voices: s.ttsProvider };
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", new EventTarget());
  settings.clear();
  kv.clear();
  kv.set("account", { session: "s", email: "a@b.c", vault: "v" });
  plan = "trial";
  online = true;
  opened.length = 0;
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("buying a plan with BrewLM AI", () => {
  it("switches to BrewLM AI when the payment lands, and tells open screens", async () => {
    settings.set("provider", "anthropic").set("anthropicKey", "k").set("model", "claude");
    const app = await launch();
    await app.openCheckout("pro", "month");
    expect(opened).toEqual(["https://polar.test/pay"]);
    expect((await now(app)).provider).toBe("anthropic"); // not paid yet
    app.announced.mockClear();
    plan = "pro";
    await vi.advanceTimersByTimeAsync(10_000);
    const s = await app.loadSettings();
    expect(s.provider).toBe("brewlm");
    expect(s.model).toBe(app.defaultModelFor("brewlm"));
    expect(s.ttsProvider).toBe("brewlm");
    expect(s.anthropicKey).toBe("k"); // their key is still there to go back to
    expect(app.announced).toHaveBeenCalledWith(expect.objectContaining({ tables: new Set(["settings"]) }));
  });

  it("still switches when the app was closed while they paid", async () => {
    settings.set("provider", "openai").set("openaiKey", "k");
    await (await launch()).openCheckout("max", "year");
    plan = "max";
    expect((await now(await launch())).provider).toBe("brewlm");
  });

  it("leaves a provider picked afterwards alone, also after a restart", async () => {
    const app = await launch();
    await app.openCheckout("pro", "month");
    plan = "pro";
    await vi.advanceTimersByTimeAsync(10_000);
    await app.patchSettings({ provider: "openai", model: "" });
    await app.refreshAccount();
    await settle();
    expect((await now(app)).provider).toBe("openai");
    expect((await now(await launch())).provider).toBe("openai");
  });

  it("switches when moving up from Sync, but not between AI plans", async () => {
    settings.set("provider", "anthropic").set("anthropicKey", "k");
    plan = "sync";
    const app = await launch();
    await app.changePlan("pro", "month");
    plan = "pro";
    await vi.advanceTimersByTimeAsync(3000);
    expect((await now(app)).provider).toBe("brewlm");
    await app.patchSettings({ provider: "anthropic", model: "claude" });
    await app.changePlan("max", "month");
    plan = "max";
    await vi.advanceTimersByTimeAsync(12_000);
    expect((await now(app)).provider).toBe("anthropic");
  });

  it("doesn't touch anything for Sync plans, or an AI checkout that was abandoned", async () => {
    settings.set("provider", "anthropic").set("anthropicKey", "k");
    const app = await launch();
    await app.openCheckout("sync", "month");
    plan = "sync";
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await now(app)).toEqual({ provider: "anthropic", voices: "system" });
    await app.openCheckout("pro", "month");
    await vi.advanceTimersByTimeAsync(25 * 60 * 60_000);
    plan = "pro"; // bought elsewhere, days later
    expect((await now(await launch())).provider).toBe("anthropic");
  });
});

describe("another device on an account with BrewLM AI", () => {
  it("uses it when nothing was ever picked, without writing a choice that would sync", async () => {
    plan = "pro";
    const app = await launch();
    expect(await now(app)).toEqual({ provider: "brewlm", voices: "brewlm" });
    expect(settings.has("provider")).toBe(false);
    expect(settings.has("ttsProvider")).toBe(false);
  });

  it("keeps a key or provider that's already there", async () => {
    plan = "pro";
    settings.set("openrouterKey", "k");
    expect((await now(await launch())).provider).toBe("openrouter");
    settings.clear();
    settings.set("provider", "local").set("ttsProvider", "system");
    expect(await now(await launch())).toEqual({ provider: "local", voices: "system" });
  });

  it("goes back to the usual start without the plan, or signed out", async () => {
    plan = "none";
    expect(await now(await launch())).toEqual({ provider: "openrouter", voices: "system" });
    kv.clear();
    expect((await now(await launch())).provider).toBe("openrouter");
  });
});
