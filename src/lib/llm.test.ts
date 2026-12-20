import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./sync", () => ({ shareServer: () => ({ url: "https://sync.test", session: "s" }) }));
vi.mock("../platform", () => ({ platform: { fetch: vi.fn() } }));
/** Saved settings rows (Provider routing lives under "openrouterRouting"). */
const settingsRows = vi.hoisted(() => new Map<string, string>());
vi.mock("./db", () => ({ getSetting: async (key: string) => settingsRows.get(key) ?? "" }));
/** The local server the next requests go to (null = none set up). */
const localServer = vi.hoisted(() => ({ value: null as null | { baseUrl: string; key: string; context: number } }));
vi.mock("./local", () => ({
  replyCap: () => 4096,
  loadLocalServer: async () => localServer.value,
  localHeaders: () => ({}),
  ensureServerContext: async () => {},
  effectiveContext: () => 8192,
}));

import { platform } from "../platform";
import {
  AUTO_OUTPUT_TOKENS,
  complete,
  extractJson,
  localThinkingFields,
  plainShaped,
  prewarmCache,
  stripThinking,
  supportsTemperature,
  templateRefused,
  ThinkSplitter,
} from "./llm";

/** A streamed reply made of SSE `data:` lines. */
function sse(...events: unknown[]): Response {
  const text = events.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join("");
  return new Response(new Blob([text]).stream(), { status: 200 });
}

const openAiText = (text: string) => sse({ choices: [{ delta: { content: text } }] }, { choices: [{ finish_reason: "stop" }] }, "[DONE]");
const openAiRanOut = () => sse({ choices: [{ delta: {}, finish_reason: "length" }] }, "[DONE]");
const anthropicText = (text: string) =>
  sse(
    { type: "content_block_delta", delta: { type: "text_delta", text } },
    { type: "message_delta", delta: { stop_reason: "end_turn" } },
    { type: "message_stop" }
  );
const anthropicRanOut = () =>
  sse({ type: "message_delta", delta: { stop_reason: "max_tokens" } }, { type: "message_stop" });
const errorResponse = (status: number, message: string) =>
  new Response(JSON.stringify({ error: { message } }), { status });

const CATALOG = {
  data: [
    {
      id: "think/big",
      context_length: 200_000,
      top_provider: { context_length: 200_000, max_completion_tokens: 64_000 },
      supported_parameters: ["max_tokens", "reasoning"],
    },
    {
      id: "plain/small",
      context_length: 20_000,
      top_provider: { context_length: 20_000, max_completion_tokens: 16_000 },
      supported_parameters: ["max_tokens"],
    },
    { id: "warm/chat", supported_parameters: ["max_tokens", "temperature"] },
    { id: "anthropic/claude-opus-4.7", supported_parameters: ["max_tokens", "reasoning", "temperature"] },
  ],
};

const EFFORTS = { supported: true, low: { supported: true }, medium: { supported: true }, high: { supported: true } };
/** Models API replies by model id; any other id is a 404. */
const CLAUDE_MODELS: Record<string, unknown> = {
  "claude-effort": { max_input_tokens: 1_000_000, max_tokens: 64_000, capabilities: { effort: EFFORTS } },
  "claude-sonnet-4-6": {
    max_input_tokens: 1_000_000,
    max_tokens: 64_000,
    capabilities: { effort: EFFORTS, thinking: { supported: true, types: { adaptive: { supported: true } } } },
  },
  "claude-opus-4-7": {
    max_input_tokens: 1_000_000,
    max_tokens: 128_000,
    capabilities: { effort: EFFORTS, thinking: { supported: true, types: { adaptive: { supported: true } } } },
  },
  "claude-opus-5-5": {
    max_input_tokens: 1_000_000,
    max_tokens: 128_000,
    capabilities: { effort: EFFORTS, thinking: { supported: true, types: { adaptive: { supported: true } } } },
  },
};

/** Request bodies sent to the chat endpoints, in order. */
let sent: Record<string, any>[];
/** Replies for the chat endpoints, used in order. */
let replies: Response[];

beforeEach(() => {
  sent = [];
  replies = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "https://openrouter.ai/api/v1/models") return new Response(JSON.stringify(CATALOG));
      if (url.startsWith("https://api.anthropic.com/v1/models/")) {
        const model = CLAUDE_MODELS[url.slice("https://api.anthropic.com/v1/models/".length)];
        return model ? new Response(JSON.stringify(model)) : new Response("{}", { status: 404 });
      }
      sent.push(JSON.parse(String(init?.body)));
      const reply = replies.shift();
      if (!reply) throw new Error(`unexpected request to ${url}`);
      return reply;
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  settingsRows.clear();
  localServer.value = null;
});

const ask = (over: Partial<Parameters<typeof complete>[0]>) =>
  complete({
    provider: "openrouter",
    apiKey: "k",
    model: "think/big",
    messages: [{ role: "user", content: "hi" }],
    ...over,
  });

describe("OpenRouter provider routing", () => {
  it("sends no provider object by default", async () => {
    replies.push(openAiText("ok"));
    await ask({});
    expect(sent[0].provider).toBeUndefined();
  });

  it("sends the saved routing and reports who served the reply", async () => {
    settingsRows.set("openrouterRouting", JSON.stringify({ sort: "price", noTraining: true }));
    replies.push(sse({ provider: "DeepInfra", choices: [{ delta: { content: "ok" } }] }, { usage: { prompt_tokens: 3, completion_tokens: 1 } }, "[DONE]"));
    let usage: { servedBy?: string } = {};
    await ask({ onUsage: (u) => (usage = u) });
    expect(sent[0].provider).toEqual({ sort: "price", data_collection: "deny" });
    expect(usage.servedBy).toBe("DeepInfra");
  });

  it("never reports the host behind BrewLM AI", async () => {
    vi.mocked(platform.fetch).mockImplementation((url, init) => fetch(url, init));
    replies.push(sse({ provider: "Relace", choices: [{ delta: { content: "ok" } }] }, { usage: { prompt_tokens: 3, completion_tokens: 1 } }, "[DONE]"));
    let usage: { input?: number; servedBy?: string } = {};
    await ask({ provider: "brewlm", onUsage: (u) => (usage = u) });
    expect(usage.input).toBe(3);
    expect(usage.servedBy).toBeUndefined();
  });

  it("says when the routing left no provider for the model", async () => {
    settingsRows.set("openrouterRouting", JSON.stringify({ pins: { "think/big": { order: ["groq"], only: true } } }));
    replies.push(errorResponse(404, "No allowed providers are available for the selected model."));
    await expect(ask({})).rejects.toThrow(/under your provider routing \(only groq\)/);
  });
});

describe("OpenRouter output sizing", () => {
  it("uses the automatic ceiling and sends the thinking level to a model that reasons", async () => {
    replies.push(openAiText("ok"));
    expect(await ask({ thinking: "high" })).toBe("ok");
    expect(sent[0].max_tokens).toBe(AUTO_OUTPUT_TOKENS);
    expect(sent[0].reasoning).toEqual({ effort: "high" });
  });

  it("stays within the model's limit and the room beside the prompt", async () => {
    replies.push(openAiText("ok"));
    // ~10,000 prompt tokens in a 20,000-token window.
    await ask({ model: "plain/small", thinking: "high", messages: [{ role: "user", content: "x".repeat(35_000) }] });
    expect(sent[0].max_tokens).toBe(20_000 - 10_000 - 256);
    expect(sent[0].reasoning).toBeUndefined();
  });

  it("lowers a custom limit the model can't take, and leaves Auto thinking unsent", async () => {
    replies.push(openAiText("ok"));
    await ask({ maxOutput: 131_072 });
    expect(sent[0].max_tokens).toBe(64_000);
    expect(sent[0].reasoning).toBeUndefined();
  });

  it("retries with more room and low effort when thinking used everything", async () => {
    replies.push(openAiRanOut(), openAiText("done"));
    expect(await ask({ thinking: "high" })).toBe("done");
    expect(sent[1].max_tokens).toBe(64_000);
    expect(sent[1].reasoning).toEqual({ effort: "low" });
  });

  it("explains how to fix it when the retry runs out too", async () => {
    replies.push(openAiRanOut(), openAiRanOut());
    await expect(ask({ thinking: "high" })).rejects.toThrow(/64,000-token output allowance.*Thinking effort to Low/);
  });

  it("retries under the limit a low credit balance allows", async () => {
    replies.push(errorResponse(402, "You requested up to 32000 tokens, but can only afford 5000."), openAiText("ok"));
    expect(await ask({})).toBe("ok");
    expect(sent[1].max_tokens).toBe(5000);
  });
});

describe("Thinking budget", () => {
  it("caps thinking tokens on OpenRouter, even on Auto", async () => {
    replies.push(openAiText("ok"));
    await ask({ thinkingBudget: 8000 });
    expect(sent[0].reasoning).toEqual({ max_tokens: 8000 });
  });

  it("sends nothing to a model that doesn't reason, or when thinking is Off", async () => {
    replies.push(openAiText("a"), openAiText("b"));
    await ask({ model: "plain/small", thinkingBudget: 8000 });
    await ask({ thinking: "off", thinkingBudget: 8000 });
    expect(sent[0].reasoning).toBeUndefined();
    expect(sent[1].reasoning).toBeUndefined();
  });

  it("turns effort down to low on OpenAI and Anthropic", async () => {
    replies.push(openAiText("a"), anthropicText("b"));
    await ask({ provider: "openai", model: "o4-mini", thinking: "high", thinkingBudget: 8000 });
    await ask({ provider: "anthropic", model: "claude-effort", thinkingBudget: 8000 });
    expect(sent[0].reasoning_effort).toBe("low");
    expect(sent[1].output_config).toEqual({ effort: "low" });
  });
});

describe("OpenAI output sizing", () => {
  it("sends no cap on Auto, and effort only to reasoning models", async () => {
    replies.push(openAiText("a"), openAiText("b"));
    await ask({ provider: "openai", model: "gpt-4o", thinking: "high" });
    await ask({ provider: "openai", model: "o4-mini", thinking: "medium" });
    expect(sent[0].max_tokens).toBeUndefined();
    expect(sent[0].reasoning_effort).toBeUndefined();
    expect(sent[1].max_completion_tokens).toBeUndefined();
    expect(sent[1].reasoning_effort).toBe("medium");
  });

  it("retries a custom limit at the model's maximum when it's too big", async () => {
    replies.push(
      errorResponse(400, "max_tokens is too large: 65536. This model supports at most 16384 completion tokens, whereas you provided 65536."),
      openAiText("ok")
    );
    await ask({ provider: "openai", model: "gpt-4o", maxOutput: 65_536 });
    expect(sent[0].max_tokens).toBe(65_536);
    expect(sent[1].max_tokens).toBe(16_384);
  });
});

describe("Anthropic output sizing", () => {
  it("sizes to the model and sends effort when the Models API says it's supported", async () => {
    replies.push(anthropicText("ok"));
    expect(await ask({ provider: "anthropic", model: "claude-effort", thinking: "medium" })).toBe("ok");
    expect(sent[0].max_tokens).toBe(AUTO_OUTPUT_TOKENS);
    expect(sent[0].output_config).toEqual({ effort: "medium" });
  });

  it("falls back to a safe cap and no effort when the model can't be looked up", async () => {
    replies.push(anthropicText("ok"));
    await ask({ provider: "anthropic", model: "claude-unknown", thinking: "high" });
    expect(sent[0].max_tokens).toBe(8192);
    expect(sent[0].output_config).toBeUndefined();
  });

  it("retries with low effort, then explains, when thinking used everything", async () => {
    replies.push(anthropicRanOut(), anthropicRanOut());
    await expect(ask({ provider: "anthropic", model: "claude-effort", thinking: "high" })).rejects.toThrow(
      /32,000-token output allowance/
    );
    expect(sent[1].output_config).toEqual({ effort: "low" });
  });
});

describe("Claude thinking", () => {
  it("turns adaptive thinking on with an effort when the model asks for it", async () => {
    replies.push(anthropicText("ok"));
    await ask({ provider: "anthropic", model: "claude-sonnet-4-6", thinking: "high" });
    expect(sent[0].output_config).toEqual({ effort: "high" });
    expect(sent[0].thinking).toEqual({ type: "adaptive" });
  });

  it("leaves thinking to the model on Auto, or when the model doesn't list adaptive thinking", async () => {
    replies.push(anthropicText("ok"), anthropicText("ok"));
    await ask({ provider: "anthropic", model: "claude-sonnet-4-6" });
    await ask({ provider: "anthropic", model: "claude-effort", thinking: "high" });
    expect(sent[0].thinking).toBeUndefined();
    expect(sent[1].thinking).toBeUndefined();
  });

  it("asks for a summary of the thinking from Claude 4.7 on, which otherwise sends it empty", async () => {
    replies.push(anthropicText("ok"), anthropicText("ok"), anthropicText("ok"));
    await ask({ provider: "anthropic", model: "claude-opus-4-7", thinking: "high" });
    await ask({ provider: "anthropic", model: "claude-opus-4-7" });
    await ask({ provider: "anthropic", model: "claude-opus-5-5" });
    expect(sent[0].thinking).toEqual({ type: "adaptive", display: "summarized" });
    // 4.7 on Auto doesn't think, so thinking stays off.
    expect(sent[1].thinking).toBeUndefined();
    // Later models think by default; asking only adds the summary.
    expect(sent[2].thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(sent[2].output_config).toBeUndefined();
  });
});

describe("No model picked", () => {
  it("asks for one instead of sending an empty model id", async () => {
    await expect(ask({ model: "" })).rejects.toThrow("Pick a model in Settings → AI Model");
    await expect(ask({ provider: "anthropic", model: "  " })).rejects.toThrow("Pick a model");
    expect(sent).toHaveLength(0);
  });
});

describe("Reasoning", () => {
  /** Every onReasoning call, in order. */
  const watch = () => {
    const seen: string[] = [];
    return { seen, onReasoning: (r: string) => seen.push(r) };
  };

  it("reads Claude's thinking deltas apart from the answer", async () => {
    replies.push(
      sse(
        { type: "content_block_start", content_block: { type: "thinking" } },
        { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Weigh A. " } },
        { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Then B." } },
        { type: "content_block_delta", delta: { type: "signature_delta", signature: "sig" } },
        { type: "content_block_start", content_block: { type: "text" } },
        { type: "content_block_delta", delta: { type: "text_delta", text: "B it is." } },
        { type: "message_delta", delta: { stop_reason: "end_turn" } },
        { type: "message_stop" }
      )
    );
    const w = watch();
    const out = await ask({ provider: "anthropic", model: "claude-opus-5-5", onReasoning: w.onReasoning });
    expect(out).toBe("B it is.");
    expect(w.seen[w.seen.length - 1]).toBe("Weigh A. Then B.");
  });

  it("reads reasoning fields from local servers and OpenRouter", async () => {
    replies.push(
      sse(
        { choices: [{ delta: { reasoning_content: "llama.cpp " } }] },
        { choices: [{ delta: { reasoning: "ollama " } }] },
        // OpenRouter sends both forms; the plain one wins so nothing doubles.
        { choices: [{ delta: { reasoning: "or ", reasoning_details: [{ type: "reasoning.text", text: "or " }] } }] },
        { choices: [{ delta: { reasoning_details: [{ type: "reasoning.summary", summary: "sum" }, { type: "reasoning.encrypted", data: "x" }] } }] },
        { choices: [{ delta: { content: "Answer" } }] },
        { choices: [{ finish_reason: "stop" }] },
        "[DONE]"
      )
    );
    const w = watch();
    expect(await ask({ onReasoning: w.onReasoning })).toBe("Answer");
    expect(w.seen[w.seen.length - 1]).toBe("llama.cpp ollama or sum");
  });

  it("splits an inline <think> block out of the answer, even across chunks", async () => {
    replies.push(
      sse(
        { choices: [{ delta: { content: "<thi" } }] },
        { choices: [{ delta: { content: "nk>Let me see.</th" } }] },
        { choices: [{ delta: { content: "ink>\n\n" } }] },
        { choices: [{ delta: { content: "It's 4." } }] },
        { choices: [{ finish_reason: "stop" }] },
        "[DONE]"
      )
    );
    const w = watch();
    expect(await ask({ onReasoning: w.onReasoning })).toBe("It's 4.");
    expect(w.seen[w.seen.length - 1]).toBe("Let me see.");
  });

  it("starts the reasoning over when it retries after thinking used everything", async () => {
    replies.push(
      sse({ choices: [{ delta: { reasoning: "long..." } }] }, { choices: [{ delta: {}, finish_reason: "length" }] }, "[DONE]"),
      sse({ choices: [{ delta: { reasoning: "short" } }] }, { choices: [{ delta: { content: "done" } }] }, "[DONE]")
    );
    const w = watch();
    expect(await ask({ thinking: "high", onReasoning: w.onReasoning })).toBe("done");
    expect(w.seen).toEqual(["long...", "", "short"]);
  });
});

describe("ThinkSplitter", () => {
  const run = (...chunks: string[]) => {
    const s = new ThinkSplitter();
    let text = "";
    let reasoning = "";
    for (const c of [...chunks.map((c) => s.push(c)), s.flush()]) {
      text += c.text;
      reasoning += c.reasoning;
    }
    return { text, reasoning };
  };

  it("leaves a reply that only mentions the tag alone", () => {
    expect(run("Use ", "<think> tags like this.")).toEqual({ text: "Use <think> tags like this.", reasoning: "" });
    expect(run("<b>bold</b>")).toEqual({ text: "<b>bold</b>", reasoning: "" });
  });

  it("takes <thinking> too, and keeps an unfinished block as reasoning", () => {
    expect(run("  <Thinking>hm</thinking>Yes")).toEqual({ text: "Yes", reasoning: "hm" });
    expect(run("<think>cut off mid-tho", "ught")).toEqual({ text: "", reasoning: "cut off mid-thought" });
  });
});

describe("extractJson", () => {
  it("skips the reasoning in front of the JSON", () => {
    expect(extractJson('<think>maybe {"a": 0}?</think>\n{"a": 1}')).toBe('{"a": 1}');
    // Some DeepSeek-R1 builds put the opening tag in the prompt.
    expect(extractJson('thinking about [1]...\n</think>\n[2]')).toBe("[2]");
  });
});

describe("Temperature", () => {
  it("knows which models take one, including Claude models not released yet", () => {
    for (const model of ["gpt-4o", "claude-sonnet-4-6", "claude-opus-4-6", "claude-haiku-4-5", "claude-sonnet-4-5-20250929",
      "claude-opus-4-20250514", "claude-3-7-sonnet-latest", "anthropic/claude-sonnet-4.6", "anthropic/claude-3.7-sonnet:thinking"])
      expect(supportsTemperature(model), model).toBe(true);
    for (const model of ["o4-mini", "gpt-5", "claude-opus-4-7", "claude-opus-4-8", "claude-opus-5-5", "claude-sonnet-5-5",
      "claude-haiku-5-5", "claude-fable-5-1", "claude-opus-6", "anthropic/claude-opus-4.7"])
      expect(supportsTemperature(model), model).toBe(false);
  });

  it("is sent to Claude models that take it, and left off the rest", async () => {
    replies.push(anthropicText("ok"), anthropicText("ok"));
    await ask({ provider: "anthropic", model: "claude-sonnet-4-6", temperature: 0.3 });
    await ask({ provider: "anthropic", model: "claude-opus-5-5", temperature: 0.3 });
    expect(sent[0].temperature).toBe(0.3);
    expect(sent[1].temperature).toBeUndefined();
  });

  it("is left off while Claude is thinking", async () => {
    replies.push(anthropicText("ok"));
    await ask({ provider: "anthropic", model: "claude-sonnet-4-6", temperature: 0.3, thinking: "low" });
    expect(sent[0].temperature).toBeUndefined();
    expect(sent[0].thinking).toEqual({ type: "adaptive" });
  });

  it("follows OpenRouter's list of what each model takes", async () => {
    replies.push(openAiText("ok"), openAiText("ok"), openAiText("ok"), openAiText("ok"));
    await ask({ model: "warm/chat", temperature: 0.3 });
    await ask({ model: "plain/small", temperature: 0.3 });
    await ask({ model: "anthropic/claude-opus-4.7", temperature: 0.3 });
    await ask({ model: "not/listed", temperature: 0.3 });
    expect(sent.map((b) => b.temperature)).toEqual([0.3, undefined, undefined, 0.3]);
  });
});

describe("Prompt caching", () => {
  const chat = [
    { role: "system" as const, content: "STABLE" },
    { role: "system" as const, content: "MENTIONS" },
    { role: "user" as const, content: "q1" },
    { role: "assistant" as const, content: "a1" },
    { role: "user" as const, content: "q2" },
  ];
  const mark = { type: "ephemeral" };

  it("Anthropic: breakpoint after the stable system block, and on the newest message in chats", async () => {
    replies.push(anthropicText("ok"));
    await ask({ provider: "anthropic", model: "claude-opus-5-5", messages: chat, cacheHistory: true });
    expect(sent[0].system).toEqual([
      { type: "text", text: "STABLE", cache_control: mark },
      { type: "text", text: "MENTIONS" },
    ]);
    expect(sent[0].messages[0]).toEqual({ role: "user", content: "q1" });
    expect(sent[0].messages[2]).toEqual({ role: "user", content: [{ type: "text", text: "q2", cache_control: mark }] });
  });

  it("a chat's kept excerpts get their own breakpoint, so the next message re-reads them", async () => {
    replies.push(anthropicText("ok"));
    const withExcerpts = [
      { role: "system" as const, content: "STABLE" },
      { role: "system" as const, content: "EXCERPTS 1" },
      { role: "system" as const, content: "EXCERPTS 2", cacheBreak: true },
      { role: "system" as const, content: "COVERAGE" },
      { role: "user" as const, content: "q" },
    ];
    await ask({ provider: "anthropic", model: "claude-opus-5-5", messages: withExcerpts, cacheHistory: true });
    expect(sent[0].system).toEqual([
      { type: "text", text: "STABLE", cache_control: mark },
      { type: "text", text: "EXCERPTS 1" },
      { type: "text", text: "EXCERPTS 2", cache_control: mark },
      { type: "text", text: "COVERAGE" },
    ]);
    // Providers that cache on their own still see one system message, as before.
    replies.push(openAiText("ok"));
    await ask({ model: "plain/small", messages: withExcerpts });
    expect(sent[1].messages[0]).toEqual({ role: "system", content: "STABLE\n\nEXCERPTS 1\n\nEXCERPTS 2\n\nCOVERAGE" });
  });

  it("one-off requests get no history breakpoint", async () => {
    replies.push(anthropicText("ok"));
    await ask({ provider: "anthropic", model: "claude-opus-5-5", messages: chat });
    expect(sent[0].messages[2]).toEqual({ role: "user", content: "q2" });
  });

  it("OpenRouter Claude: one system message with the breakpoint on its stable block, sticky session", async () => {
    replies.push(openAiText("ok"));
    await ask({ model: "anthropic/claude-opus-4.7", messages: chat, cacheHistory: true, cacheKey: "nb1" });
    expect(sent[0].messages[0]).toEqual({
      role: "system",
      content: [{ type: "text", text: "STABLE", cache_control: mark }, { type: "text", text: "MENTIONS" }],
    });
    expect(sent[0].messages.at(-1)).toEqual({ role: "user", content: [{ type: "text", text: "q2", cache_control: mark }] });
    expect(sent[0].session_id).toBe("nb1");
  });

  it("other providers see one plain system message, joined", async () => {
    replies.push(openAiText("ok"));
    await ask({ model: "plain/small", messages: chat, cacheHistory: true, cacheKey: "nb1" });
    expect(sent[0].messages[0]).toEqual({ role: "system", content: "STABLE\n\nMENTIONS" });
    expect(sent[0].messages.at(-1)).toEqual({ role: "user", content: "q2" });
  });

  it("OpenAI gets a prompt_cache_key", async () => {
    replies.push(openAiText("ok"));
    await ask({ provider: "openai", model: "gpt-4.1", messages: chat, cacheKey: "nb1" });
    expect(sent[0].prompt_cache_key).toBe("nb1");
    expect(sent[0].session_id).toBeUndefined();
  });

  it("pre-warm sends the real system prompt and settings, asks for no reply", async () => {
    replies.push(new Response(JSON.stringify({ usage: { input_tokens: 3, output_tokens: 0, cache_creation_input_tokens: 5000 } })));
    const usage = await prewarmCache({ provider: "anthropic", apiKey: "k", model: "claude-opus-5-5", messages: chat, thinking: "low" });
    expect(sent[0].max_tokens).toBe(0);
    expect(sent[0].stream).toBe(false);
    expect(sent[0].system[0]).toEqual({ type: "text", text: "STABLE", cache_control: mark });
    expect(sent[0].output_config).toEqual({ effort: "low" });
    expect(sent[0].messages).toEqual([{ role: "user", content: "warmup" }]);
    expect(usage?.cachedWrite).toBe(5000);
  });

  it("pre-warm does nothing where the cache is automatic", async () => {
    expect(await prewarmCache({ provider: "openrouter", apiKey: "k", model: "plain/small", messages: chat })).toBeNull();
    expect(sent).toHaveLength(0);
  });

  it("a failed pre-warm is swallowed", async () => {
    replies.push(errorResponse(400, "nope"));
    expect(await prewarmCache({ provider: "anthropic", apiKey: "k", model: "claude-opus-5-5", messages: chat })).toBeNull();
  });
});

describe("thinking on local servers", () => {
  const askLocal = (thinking?: Parameters<typeof complete>[0]["thinking"], thinkingBudget?: number) => {
    localServer.value = { baseUrl: "http://localhost:11434/v1", key: "", context: 0 };
    // Local requests go through the app's own HTTP client; here it's the same stub.
    vi.mocked(platform.fetch).mockImplementation((url, init) => fetch(url, init));
    return ask({ provider: "local", apiKey: "", model: "qwen3:0.6b", thinking, thinkingBudget });
  };

  it("turns a thinking budget into low effort, Auto included, but leaves Off alone", async () => {
    replies.push(openAiText("a"), openAiText("b"), openAiText("c"));
    await askLocal("auto", 3000);
    await askLocal("high", 3000);
    await askLocal("off", 3000);
    expect(sent[0].reasoning_effort).toBe("low");
    expect(sent[0].chat_template_kwargs).toBeUndefined();
    expect(sent[1].reasoning_effort).toBe("low");
    expect(sent[2]).toMatchObject({ reasoning_effort: "none", chat_template_kwargs: { enable_thinking: false } });
  });

  it("maps each level to the fields engines read", () => {
    expect(localThinkingFields(undefined)).toBeNull();
    expect(localThinkingFields("auto")).toBeNull();
    expect(localThinkingFields("off")).toEqual({ reasoning_effort: "none", chat_template_kwargs: { enable_thinking: false } });
    expect(localThinkingFields("high")).toEqual({ reasoning_effort: "high" });
  });

  it("sends nothing on Auto, and the level otherwise", async () => {
    replies.push(openAiText("ok"), openAiText("ok"));
    await askLocal("auto");
    await askLocal("off");
    expect(sent[0].reasoning_effort).toBeUndefined();
    expect(sent[0].chat_template_kwargs).toBeUndefined();
    expect(sent[1]).toMatchObject({ reasoning_effort: "none", chat_template_kwargs: { enable_thinking: false } });
  });

  it("asks again without the fields when a strict server refuses them", async () => {
    replies.push(errorResponse(400, "Unrecognized request argument: reasoning_effort"), openAiText("four"));
    expect(await askLocal("low")).toBe("four");
    expect(sent[0].reasoning_effort).toBe("low");
    expect(sent[1].reasoning_effort).toBeUndefined();
  });

  it("turns thinking off and tries once more when it filled the window", async () => {
    replies.push(openAiRanOut(), openAiText("four"));
    expect(await askLocal("high")).toBe("four");
    expect(sent[1]).toMatchObject({ reasoning_effort: "none", chat_template_kwargs: { enable_thinking: false } });
  });
});

describe("models with awkward chat templates on local servers", () => {
  let n = 0;
  /** Each test uses its own model: what's learned about one is kept for the session. */
  const local = (over: Partial<Parameters<typeof complete>[0]> = {}) => {
    localServer.value = { baseUrl: "http://localhost:8000/v1", key: "", context: 0 };
    vi.mocked(platform.fetch).mockImplementation((url, init) => fetch(url, init));
    return { provider: "local" as const, apiKey: "", model: `hf/model-${n++}`, messages: [{ role: "user" as const, content: "hi" }], ...over };
  };
  const roles = (body: Record<string, any>) => (body.messages as { role: string }[]).map((m) => m.role);

  it("recognises templates' refusals, and not tool ones", () => {
    for (const m of [
      "API request failed (400): System role not supported",
      "API request failed (500): Conversation roles must alternate user/assistant/user/assistant/...",
      "After the optional system message, conversation roles must alternate user and assistant roles",
      "System message must be at the beginning.",
      'Error rendering prompt with jinja template: "Only user and assistant roles are supported!"',
    ])
      expect(templateRefused(m), m).toBe(true);
    for (const m of ["tools param requires --jinja flag", "model not found", "Unrecognized request argument: reasoning_effort"])
      expect(templateRefused(m), m).toBe(false);
  });

  it("sends the same text without a system message or repeated turns, and remembers", async () => {
    const opts = local({
      messages: [
        { role: "system", content: "Rules." },
        { role: "user", content: "One" },
        { role: "user", content: "Two" },
        { role: "assistant", content: "Reply" },
        { role: "user", content: "Three" },
      ],
    });
    replies.push(errorResponse(400, "System role not supported"), openAiText("ok"), openAiText("again"));
    expect(await complete(opts)).toBe("ok");
    expect(roles(sent[0])).toEqual(["system", "user", "user", "assistant", "user"]);
    expect(roles(sent[1])).toEqual(["user", "assistant", "user"]);
    expect(sent[1].messages[0].content).toBe("Rules.\n\n---\n\nOne\n\nTwo");
    await complete(opts);
    expect(roles(sent[2])).toEqual(["user", "assistant", "user"]);
  });

  it("starts with the user even when older turns were dropped", () => {
    expect(plainShaped([{ role: "system", content: "R" }, { role: "assistant", content: "A" }, { role: "user", content: "B" }])).toEqual([
      { role: "user", content: "R" },
      { role: "assistant", content: "A" },
      { role: "user", content: "B" },
    ]);
  });

  it("acts on an error sent inside the stream, and reports one it can't fix", async () => {
    replies.push(sse({ error: { message: "Error rendering prompt with jinja template" } }), openAiText("ok"));
    expect(await complete(local({ messages: [{ role: "system", content: "R" }, { role: "user", content: "hi" }] }))).toBe("ok");
    replies.push(sse({ choices: [{ delta: { content: "Half an ans" } }] }, { error: { message: "out of memory" } }));
    await expect(complete(local())).rejects.toThrow(/local server reported a problem: out of memory/);
  });

  it("shortens the reply when vLLM says the window is full", async () => {
    replies.push(errorResponse(400, "This model's maximum context length is 8192 tokens and your request has 7000 input tokens"), openAiText("ok"));
    expect(await complete(local())).toBe("ok");
    expect(sent[1].max_tokens).toBe(8192 - 7000 - 16);
  });

  it("counts the tools it sends against the window", async () => {
    replies.push(openAiText("a"), openAiText("b"));
    const tools = [{ name: "t", description: "d".repeat(17_500), parameters: {} }];
    await complete(local());
    await complete(local({ tools }));
    expect(sent[0].max_tokens).toBe(4096);
    expect(sent[1].max_tokens).toBeLessThan(3000);
  });

  it("takes reasoning with no opening tag out of the answer, and expects it next time", async () => {
    const opts = local();
    const bare = () =>
      sse(
        { choices: [{ delta: { content: "Okay, two plus" } }] },
        { choices: [{ delta: { content: " two.</thi" } }] },
        { choices: [{ delta: { content: "nk>" } }] },
        { choices: [{ delta: { content: "\n\nIt's 4." } }] },
        { choices: [{ finish_reason: "stop" }] },
        "[DONE]"
      );
    replies.push(bare(), bare(), openAiText("Straight answer."));
    let thought = "";
    expect(await complete({ ...opts, onReasoning: (r) => (thought = r) })).toBe("It's 4.");
    expect(thought).toBe("Okay, two plus two.");
    // Known now: nothing of the reasoning is ever shown as the answer.
    let dropped = 0;
    expect(await complete({ ...opts, onReasoning: (r) => (thought = r), onDiscard: () => dropped++ })).toBe("It's 4.");
    expect(dropped).toBe(0);
    expect(thought).toBe("Okay, two plus two.");
    // And a reply without any isn't lost.
    expect(await complete({ ...opts, onReasoning: (r) => (thought = r) })).toBe("Straight answer.");
    expect(thought).toBe("");
  });

  it("reads other models' reasoning marks", async () => {
    for (const text of ["[THINK]hm[/THINK]Yes", "<|channel>thought\nhm<channel|>Yes", "<seed:think>hm</seed:think>Yes"]) {
      replies.push(openAiText(text));
      expect(await complete(local())).toBe("Yes");
      expect(stripThinking(text)).toBe("Yes");
    }
  });
});
