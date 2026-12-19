import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ Channel: class {}, invoke: vi.fn() }));
vi.mock("./studioGrounding", () => ({ quickSystemPrompt: vi.fn() }));
vi.mock("../platform", () => ({ platform: { kind: "desktop" } }));

import {
  base64ToBytes,
  bytesToBase64,
  capInstructions,
  endReason,
  floatToPcm16,
  liveCost,
  pcm16ToFloat,
  Resampler,
  TranscriptBuilder,
} from "./live";

describe("Resampler", () => {
  it("turns 48 kHz into 24 kHz at half the length, across pieces", () => {
    const r = new Resampler(48_000, 24_000);
    let total = 0;
    for (let k = 0; k < 10; k++) total += r.push(new Float32Array(2048)).length;
    expect(total).toBeGreaterThanOrEqual(10 * 1024 - 1);
    expect(total).toBeLessThanOrEqual(10 * 1024 + 1);
  });

  it("keeps a smooth ramp smooth over the join", () => {
    const r = new Resampler(44_100, 24_000);
    const ramp = Float32Array.from({ length: 4410 }, (_, i) => i / 4410);
    const out = [...r.push(ramp.subarray(0, 2000)), ...r.push(ramp.subarray(2000))];
    for (let i = 1; i < out.length; i++) {
      const d = out[i] - out[i - 1];
      expect(d).toBeGreaterThan(0);
      expect(d).toBeLessThan(0.0005);
    }
  });

  it("passes the same rate through", () => {
    expect(new Resampler(24_000, 24_000).push(Float32Array.of(0.1, 0.2)).length).toBe(2);
  });
});

describe("PCM16", () => {
  it("round-trips through base64", () => {
    const s = Float32Array.of(0, 0.5, -0.5, 1, -1);
    const back = pcm16ToFloat(base64ToBytes(bytesToBase64(floatToPcm16(s))));
    s.forEach((v, i) => expect(back[i]).toBeCloseTo(v, 3));
  });

  it("writes little-endian with clipping", () => {
    const b = floatToPcm16(Float32Array.of(2));
    expect([b[0], b[1]]).toEqual([0xff, 0x7f]);
  });
});

describe("TranscriptBuilder", () => {
  it("joins one speaker's fragments and starts a line when the other speaks", () => {
    const t = new TranscriptBuilder();
    t.add("you", "What is ", 0);
    t.add("you", "entropy?", 200);
    t.add("ai", "Entropy is", 1500);
    t.add("ai", " disorder.", 1700);
    t.add("you", " And heat?", 5000);
    expect(t.lines).toEqual([
      { who: "you", text: "What is entropy?" },
      { who: "ai", text: "Entropy is disorder." },
      { who: "you", text: "And heat?" },
    ]);
  });

  it("keeps a reply in one line when the user's words land in the middle", () => {
    const t = new TranscriptBuilder();
    t.add("ai", "So the first", 1000);
    t.add("you", "mm-hm", 1200);
    t.add("ai", " law says", 1400);
    expect(t.lines.map((l) => l.text)).toEqual(["So the first law says", "mm-hm"]);
  });
});

describe("helpers", () => {
  it("caps long instructions, tighter for wide scripts", () => {
    expect(capInstructions("a".repeat(100_000)).length).toBe(44_000);
    expect(capInstructions("漢".repeat(100_000)).length).toBeLessThan(15_000);
    expect(capInstructions("short")).toBe("short");
  });

  it("explains server endings and stays quiet for the user's own", () => {
    expect(endReason("close_requested")).toBeNull();
    expect(endReason("max_session_duration")).toMatch(/30 minutes/);
    expect(endReason("idle_timeout")).toMatch(/silence/);
  });

  it("prices whole minutes", () => {
    expect(liveCost("openai/gpt-live-1", 61)).toBe("≈ $0.10");
    expect(liveCost("openai/gpt-live-1", 0)).toBe("≈ $0.05");
    expect(liveCost("x/unknown", 60)).toBe("");
  });
});
