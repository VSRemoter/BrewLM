import { beforeEach, describe, expect, it, vi } from "vitest";

const server = vi.hoisted(() => ({ strict: false, reply: "" as string, finish: "stop", requests: [] as { url: string; auth?: string; body: Record<string, unknown> }[] }));

vi.mock("./db", () => ({ getSetting: async () => "", setSetting: async () => {}, hasSetting: async () => false }));
vi.mock("./usage", () => ({ recordUsage: async () => {} }));
vi.mock("../platform", () => ({
  platform: {
    kind: "desktop",
    fetch: async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      server.requests.push({ url, auth: (init?.headers as Record<string, string>).Authorization, body });
      if (server.strict && "reasoning_effort" in body) return new Response('{"error":{"message":"unknown field"}}', { status: 422 });
      return Response.json({ choices: [{ message: { content: server.reply }, finish_reason: server.finish }] });
    },
  },
}));

import { testLocalVision } from "./media";
import type { Settings } from "./types";

const settings = (over: Partial<Settings> = {}) =>
  ({ provider: "local", localBaseUrl: "http://localhost:8000/v1", localKey: "chat", localVisionModel: "qwen3.5:9b", localVisionBaseUrl: "", localVisionKey: "", ...over }) as Settings;

beforeEach(() => {
  Object.assign(server, { strict: false, reply: "<think>It shows 250.</think>250", finish: "stop", requests: [] });
  vi.spyOn(Math, "random").mockReturnValue(150 / 900); // the test card reads 250
  vi.stubGlobal("document", { createElement: () => ({ getContext: () => ({ fillRect() {}, fillText() {} }), toDataURL: () => "data:image/jpeg;base64,QQ==" }) });
});

describe("reading images on a local server", () => {
  it("asks the model not to think, and drops what it thought anyway", async () => {
    expect(await testLocalVision(settings())).toMatchObject({ ok: true });
    expect(server.requests[0].body).toMatchObject({ reasoning_effort: "none", chat_template_kwargs: { enable_thinking: false } });
    expect(server.requests[0]).toMatchObject({ url: "http://localhost:8000/v1/chat/completions", auth: "Bearer chat" });
  });

  it("uses its own server and key when set", async () => {
    await testLocalVision(settings({ localVisionBaseUrl: "http://gpu-box:8001", localVisionKey: "eyes" }));
    expect(server.requests[0]).toMatchObject({ url: "http://gpu-box:8001/v1/chat/completions", auth: "Bearer eyes" });
  });

  it("asks again without the thinking fields when a strict server refuses them", async () => {
    server.strict = true;
    expect(await testLocalVision(settings())).toMatchObject({ ok: true });
    expect(server.requests[1].body).not.toHaveProperty("reasoning_effort");
  });

  it("says when the reply was all thinking", async () => {
    server.reply = "";
    server.finish = "length";
    expect(await testLocalVision(settings())).toMatchObject({ ok: false, message: expect.stringMatching(/whole reply thinking/) });
  });
});
