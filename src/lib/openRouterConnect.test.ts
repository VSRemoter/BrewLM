import { describe, expect, it, vi } from "vitest";

const { fetch, opened, platform } = vi.hoisted(() => {
  const fetch = vi.fn();
  const opened: string[] = [];
  const platform: Record<string, unknown> = { fetch, openUrl: async (u: string) => void opened.push(u) };
  return { fetch, opened, platform };
});
vi.mock("../platform", () => ({ platform }));

import { authUrl, challengeFor, checkKey, connectOpenRouter, keyProvider, pastedCode } from "./openRouterConnect";

describe("connecting OpenRouter", () => {
  it("hashes the verifier the way PKCE asks (RFC 7636, appendix B)", async () => {
    expect(await challengeFor("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  it("builds the sign-in address with and without a way back", () => {
    const back = new URL(authUrl({ challenge: "c", callbackUrl: "http://localhost:5000/callback", state: "s" }));
    expect(back.searchParams.get("callback_url")).toBe("http://localhost:5000/callback");
    expect(back.searchParams.get("state")).toBe("s");
    expect(new URL(authUrl({ challenge: "c" })).searchParams.has("callback_url")).toBe(false);
  });

  it("swaps the browser's code for a key, with a verifier that matches the challenge", async () => {
    fetch.mockResolvedValueOnce(new Response(JSON.stringify({ key: "sk-or-v1-abc" })));
    platform.oauth = async () => ({ callbackUrl: "http://localhost:1/callback", code: Promise.resolve("code1"), cancel: () => {} });
    const a = await connectOpenRouter();
    expect(a.needsCode).toBe(false);
    expect(await a.key).toBe("sk-or-v1-abc");
    const body = JSON.parse(fetch.mock.lastCall![1].body);
    expect(body.code).toBe("code1");
    const url = new URL(opened.at(-1)!);
    expect(await challengeFor(body.code_verifier)).toBe(url.searchParams.get("code_challenge"));
    expect(url.href).not.toContain(body.code_verifier);
  });

  it("falls back to a pasted code, and explains a refused one", async () => {
    platform.oauth = async () => Promise.reject(new Error("port"));
    const a = await connectOpenRouter();
    expect(a.needsCode).toBe(true);
    fetch.mockResolvedValueOnce(new Response("", { status: 403 }));
    await expect(a.withCode("x")).rejects.toThrow(/expired/);
  });

  it("reads a code out of a pasted address", () => {
    expect(pastedCode("  abc-1 ")).toBe("abc-1");
    expect(pastedCode("http://localhost:3/callback?code=abc-1&state=2")).toBe("abc-1");
  });
});

describe("pasted API keys", () => {
  it("knows whose key it is", () => {
    const tail = "x".repeat(30);
    expect(keyProvider(`sk-or-v1-${tail}`)).toBe("openrouter");
    expect(keyProvider(` sk-ant-api03-${tail} `)).toBe("anthropic");
    expect(keyProvider(`sk-proj-${tail}`)).toBe("openai");
    expect(keyProvider("hello")).toBeNull();
  });

  it("only calls a key wrong when the service says so", async () => {
    fetch.mockResolvedValueOnce(new Response("", { status: 401 }));
    expect(await checkKey("openai", "k")).toBe("refused");
    fetch.mockRejectedValueOnce(new Error("offline"));
    expect(await checkKey("openai", "k")).toBe("unknown");
  });
});
