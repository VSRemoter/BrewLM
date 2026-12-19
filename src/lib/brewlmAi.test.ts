import { beforeEach, describe, expect, it, vi } from "vitest";

let server: { url: string; session: string } | null = null;
let plan: string | undefined;
vi.mock("./modelLimits", () => ({
  loadOpenRouterCatalog: async () => [
    { id: "z-ai/glm-5.3-flash", pricing: { prompt: "0.0000001", completion: "0.0000005" } },
    { id: "openai/gpt-6.1-sol", pricing: { prompt: "0.000002", completion: "0.00001" } },
  ],
}));
vi.mock("../platform", () => ({ platform: { fetch: (url: string, init?: RequestInit) => fetch(url, init) } }));
vi.mock("./sync", () => ({
  shareServer: () => server,
  // No server for the public config: these tests run on the built-in one.
  syncServerUrl: async () => null,
  getSyncStatus: () => ({ state: "on", syncApiKeys: true, account: plan ? { plan } : undefined }),
}));

const { aiBlock, brewlmChatModels, costLabel, costVsFast, brewlmModelLabel, currentBrewlmModel, openRouterApi, OPENROUTER_API, planHasAi, SIGN_IN_FOR_AI, speaksOpenRouter, tierOf, aiConfigNow } = await import("./brewlmAi");

beforeEach(() => {
  server = null;
  plan = undefined;
});

describe("BrewLM AI requests", () => {
  it("go to the sync server's proxy with the session, never to OpenRouter", () => {
    server = { url: "https://sync.example", session: "sess-1" };
    const api = openRouterApi("brewlm", "sk-or-ignored");
    expect({ base: api.base, key: api.key, headers: api.headers }).toEqual({ base: "https://sync.example/v1/ai/openrouter", key: "sess-1", headers: {} });
  });

  it("go through the app's own fetch, which the desktop app's CORS-less origin needs", async () => {
    server = { url: "https://sync.example", session: "sess-1" };
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => (sent.push(url), new Response("{}")));
    await openRouterApi("brewlm", "").fetch("https://sync.example/v1/ai/openrouter/images");
    // The platform mock forwards to the global fetch: what matters is that it was the route taken.
    expect(sent).toEqual(["https://sync.example/v1/ai/openrouter/images"]);
    vi.unstubAllGlobals();
  });

  it("ask for a sign-in when signed out", () => {
    expect(() => openRouterApi("brewlm", "")).toThrow(SIGN_IN_FOR_AI);
  });

  it("leave the user's own OpenRouter key going to OpenRouter", () => {
    server = { url: "https://sync.example", session: "sess-1" };
    const api = openRouterApi("openrouter", "sk-or-mine");
    expect(api.base).toBe(OPENROUTER_API);
    expect(api.key).toBe("sk-or-mine");
    expect(api.headers["X-Title"]).toBe("BrewLM");
  });

  it("use OpenRouter's request format", () => {
    expect(speaksOpenRouter("brewlm")).toBe(true);
    expect(speaksOpenRouter("openrouter")).toBe(true);
    expect(speaksOpenRouter("anthropic")).toBe(false);
  });
});

describe("BrewLM AI plans and tiers", () => {
  it("is on for AI Tall and AI Latte (pro, max), off for Sync plans", () => {
    plan = "pro";
    expect(planHasAi()).toBe(true);
    plan = "max";
    expect(planHasAi()).toBe(true);
    plan = "plus";
    expect(planHasAi()).toBe(false);
  });

  it("names tier models by their tier", () => {
    const fast = aiConfigNow().tiers.fast.model;
    expect(tierOf(fast)).toBe("fast");
    expect(brewlmModelLabel(fast)).toBe("Fast");
    expect(brewlmModelLabel("someone/else")).toBe("someone/else");
  });
});

describe("BrewLM AI allowance", () => {
  it("recognises the proxy's refusals", () => {
    expect(aiBlock("You've used this month's BrewLM AI. It refills on December 1, or add a top-up")).toBe("limit");
    expect(aiBlock("BrewLM AI comes with the Pro and Max plans. Choose one in Settings → Sync")).toBe("plan");
    expect(aiBlock("BrewLM AI comes with the AI Tall and AI Latte plans. Choose one in Settings → Sync")).toBe("plan");
    expect(aiBlock("New plans start with part of the month's BrewLM AI in their first week. The rest unlocks on December 8.")).toBe("ramp");
    expect(aiBlock("HTTP 500: upstream error")).toBeNull();
  });

  it("compares a model's chat cost with Fast's", async () => {
    expect(await costVsFast("openai/gpt-6.1-sol")).toBeCloseTo(20, 5);
    expect(await costVsFast("nobody/unknown")).toBeNull();
    expect(costLabel(20)).toBe("about 20× Fast");
    expect(costLabel(3.4)).toBe("about 3× Fast");
    expect(costLabel(2.2)).toBe("about 2.2× Fast");
    expect(costLabel(1)).toBe("about the same as Fast");
    expect(costLabel(0.4)).toBe("cheaper than Fast");
  });

  it("offers the three tiers and nothing else", () => {
    expect(brewlmChatModels()).toEqual(["z-ai/glm-5.3-flash", "deepseek/deepseek-v4.1-flash-1214", "meta/muse-ember"]);
  });

  it("starts on Smart", () => {
    expect(aiConfigNow().defaultTier).toBe("smart");
  });

  it("moves a saved choice of a retired model to its tier", () => {
    expect(brewlmModelLabel("openai/gpt-6.1-sol")).toBe("Best");
    expect(currentBrewlmModel("openai/gpt-6.1-sol")).toBe("meta/muse-ember");
    expect(currentBrewlmModel("qwen/qwen3.8-flash")).toBe("deepseek/deepseek-v4.1-flash-1214");
    expect(currentBrewlmModel("someone/else")).toBe("someone/else");
  });
});
