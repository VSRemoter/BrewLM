import { describe, expect, it, vi } from "vitest";

// Signed out: no account, so no session, but the build has a sync server.
const asked: string[] = [];
let served: Record<string, unknown> = {};
vi.mock("./modelLimits", () => ({ loadOpenRouterCatalog: async () => [] }));
vi.mock("./sync", () => ({
  shareServer: () => null,
  syncServerUrl: async () => "https://sync.test",
  getSyncStatus: () => ({ state: "signed-out", syncApiKeys: true }),
}));
vi.mock("../platform", () => ({
  platform: {
    fetch: async (url: string) => {
      asked.push(url);
      return new Response(JSON.stringify(served), { status: 200 });
    },
  },
}));

const { aiConfigNow, loadAiConfig } = await import("./brewlmAi");

describe("BrewLM AI config before sign-in", () => {
  it("reads the public config, so a new user's setup tour can offer BrewLM AI", async () => {
    expect(aiConfigNow().forSale).toBeUndefined();
    served = { ...aiConfigNow(), forSale: true };
    const config = await loadAiConfig();
    expect(asked).toContain("https://sync.test/v1/ai/config");
    expect(config.forSale).toBe(true);
    expect(aiConfigNow().forSale).toBe(true);
  });
});
