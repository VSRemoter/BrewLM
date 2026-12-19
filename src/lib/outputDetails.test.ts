import { describe, expect, it, vi } from "vitest";

vi.mock("../platform", () => ({ platform: {} }));
import { detailsCost, detailsDuration, detailsModels, detailsTokens, fmtDuration, fmtStage, UNKNOWN } from "./outputDetails";
import {
  addOutputUsage,
  MAX_PROMPTS,
  meterModel,
  meterPrompt,
  meterTotal,
  meterUsage,
  meterVoice,
  newUsageMeter,
  PROMPT_KEEP_CHARS,
  shareableOutputUsage,
  type OutputUsage,
} from "./usage";

const T0 = 1_000_000;

describe("output details meter", () => {
  it("records models, prompt, time and the billed cost", () => {
    const m = newUsageMeter(T0);
    meterModel(m, "openrouter", "z-ai/glm-5.3-flash");
    meterPrompt(m, "Prompt", "  Make flashcards  ");
    meterUsage(m, "openrouter", "z-ai/glm-5.3-flash", { input: 1000, output: 200, costUsd: 0.0012, servedBy: "DeepInfra" });
    meterUsage(m, "openrouter", "z-ai/glm-5.3-flash", { input: 500, output: 100, costUsd: 0.0003 });
    const u = meterTotal(m, T0 + 42_000);
    expect(u.models).toEqual([{ provider: "openrouter", model: "z-ai/glm-5.3-flash" }]);
    expect(u.prompts).toEqual([{ label: "Prompt", text: "Make flashcards" }]);
    expect(u.durationMs).toBe(42_000);
    expect(u.calls).toBe(2);
    expect(u.billedUsd).toBeCloseTo(0.0015);
    expect(u.servedBy).toEqual(["DeepInfra"]);
    expect(u.unbilled).toBeUndefined();
    expect(detailsCost(u)).toMatchObject({ text: "$0.0015" });
    expect(detailsDuration(u).text).toBe("42 s");
  });

  it("never turns a price-table estimate into a cost", () => {
    const m = newUsageMeter(T0);
    meterUsage(m, "anthropic", "claude-sonnet-4-5", { input: 1000, output: 1000 });
    const u = meterTotal(m, T0 + 1);
    // The old footer line still estimates…
    expect(u.estimated).toBe(true);
    // …the details card doesn't.
    expect(u.unbilled).toEqual(["anthropic"]);
    const cost = detailsCost(u);
    expect(cost.text).toBe(UNKNOWN);
    expect(cost.unknown).toBe(true);
    expect(cost.note).toMatch(/Anthropic didn't report/);
  });

  it("treats a cloud model that reported nothing as an unknown cost", () => {
    const m = newUsageMeter(T0);
    meterModel(m, "openai", "gpt-6.1");
    const u = meterTotal(m, T0 + 1);
    expect(u.calls).toBe(0);
    expect(detailsCost(u).text).toBe(UNKNOWN);
    expect(detailsTokens(u).text).toBe(UNKNOWN);
  });

  it("says $0 for a local model, even with no token counts", () => {
    const m = newUsageMeter(T0);
    meterModel(m, "local", "qwen3-0.6b");
    const u = meterTotal(m, T0 + 1);
    expect(detailsCost(u)).toMatchObject({ text: "$0" });
    expect(detailsCost(u).note).toMatch(/nothing billed/);
  });

  it("shows BrewLM AI as included in the plan, never in dollars", () => {
    const m = newUsageMeter(T0);
    meterUsage(m, "brewlm", "z-ai/glm-5.3-flash", { input: 10, output: 10, costUsd: 0.5 });
    const u = meterTotal(m, T0 + 1);
    expect(detailsCost(u).text).toBe("Included in your plan");
  });

  it("makes the cost unknown when paid voices read an audio overview", () => {
    const m = newUsageMeter(T0);
    meterUsage(m, "openrouter", "x/y", { input: 10, output: 10, costUsd: 0.01 });
    meterVoice(m, "elevenlabs", "eleven_multilingual_v2");
    const u = meterTotal(m, T0 + 1);
    const cost = detailsCost(u);
    expect(cost.text).toBe(UNKNOWN);
    expect(cost.note).toMatch(/ElevenLabs doesn't report what the voices cost\. The writing cost \$0\.01\./);

    const free = newUsageMeter(T0);
    meterUsage(free, "openrouter", "x/y", { input: 10, output: 10, costUsd: 0.01 });
    meterVoice(free, "local", "kokoro");
    expect(detailsCost(meterTotal(free, T0 + 1)).text).toBe("$0.01");
  });

  it("cuts long prompts and stops keeping them after MAX_PROMPTS", () => {
    const m = newUsageMeter(T0);
    meterPrompt(m, "Prompt", "x".repeat(PROMPT_KEEP_CHARS + 500));
    for (let i = 0; i < MAX_PROMPTS + 2; i++) meterPrompt(m, "Script prompt", `part ${i}`);
    const u = meterTotal(m, T0 + 1);
    expect(u.prompts![0].text).toHaveLength(PROMPT_KEEP_CHARS);
    expect(u.prompts![0].fullLength).toBe(PROMPT_KEEP_CHARS + 500);
    expect(u.prompts).toHaveLength(MAX_PROMPTS);
    expect(u.promptsOmitted).toBe(3);
  });
});

describe("revisions in place", () => {
  const run = (cost: number | null, ms: number, prompt: string): OutputUsage => {
    const m = newUsageMeter(T0);
    meterPrompt(m, prompt === "first" ? "Prompt" : "Revision", prompt);
    meterUsage(m, "openrouter", "x/y", { input: 100, output: 50, costUsd: cost ?? undefined });
    return meterTotal(m, T0 + ms);
  };

  it("adds time, cost and prompts", () => {
    const u = addOutputUsage(run(0.01, 10_000, "first"), run(0.02, 5_000, "shorter"))!;
    expect(u.durationMs).toBe(15_000);
    expect(u.runs).toBe(2);
    expect(u.billedUsd).toBeCloseTo(0.03);
    expect(u.prompts!.map((p) => p.label)).toEqual(["Prompt", "Revision"]);
    expect(detailsDuration(u).note).toMatch(/2 runs/);
  });

  it("goes unknown when the original was made before details were kept", () => {
    const old: OutputUsage = { input: 100, output: 50, cachedRead: 0, costUsd: 0.01 };
    const u = addOutputUsage(old, run(0.02, 5_000, "shorter"))!;
    expect(u.partial).toBe(true);
    expect(u.durationMs).toBeUndefined();
    expect(detailsDuration(u).text).toBe(UNKNOWN);
    expect(detailsCost(u).text).toBe(UNKNOWN);
    expect(detailsModels(u).note).toMatch(/earlier ones aren't listed/);
  });
});

describe("older outputs", () => {
  it("shows a fully billed old cost and nothing it can't vouch for", () => {
    expect(detailsCost({ input: 1, output: 1, cachedRead: 0, costUsd: 0.004 }).text).toBe("$0.004");
    expect(detailsCost({ input: 1, output: 1, cachedRead: 0, costUsd: 0.004, estimated: true }).text).toBe(UNKNOWN);
    expect(detailsModels({ input: 1, output: 1, cachedRead: 0 }).text).toBe(UNKNOWN);
    expect(detailsDuration({ input: 1, output: 1, cachedRead: 0 }).text).toBe(UNKNOWN);
  });
});

describe("shared links", () => {
  it("leave the prompts out and keep the rest", () => {
    const m = newUsageMeter(T0);
    meterPrompt(m, "Prompt", "private focus");
    meterUsage(m, "openrouter", "x/y", { input: 1, output: 1, costUsd: 0.001 });
    const shared = JSON.parse(shareableOutputUsage(JSON.stringify(meterTotal(m, T0 + 1)))!) as OutputUsage;
    expect(shared.prompts).toBeUndefined();
    expect(shared.models).toEqual([{ provider: "openrouter", model: "x/y" }]);
    expect(shareableOutputUsage(null)).toBeNull();
  });
});

describe("fmtDuration", () => {
  it("reads naturally", () => {
    expect(fmtDuration(950)).toBe("0.95 s");
    expect(fmtDuration(59_400)).toBe("59 s");
    expect(fmtDuration(125_000)).toBe("2 min 5 s");
    expect(fmtDuration(3_600_000)).toBe("1 h");
  });
});

describe("stage timings", () => {
  it("lists where the latest run's time went", () => {
    const u = {
      input: 1,
      output: 1,
      cachedRead: 0,
      models: [],
      durationMs: 150_000,
      runs: 1,
      stages: [
        { label: "Sources", ms: 2000 },
        { label: "Page", waitMs: 1000, thinkMs: 14_000, writeMs: 125_000 },
      ],
    };
    expect(detailsDuration(u).note).toBe("Sources 2 s · Page: waiting 1 s, thinking 14 s, writing 2 min 5 s.");
    expect(fmtStage({ label: "Edits", writeMs: 4000 })).toBe("Edits: writing 4 s");
  });
});
