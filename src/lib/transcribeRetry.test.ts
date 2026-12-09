import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A fake OpenAI transcription endpoint. Pieces are told apart by size (piece
 * i is i + 1 bytes); `fail` says how many more times a piece's requests fail,
 * and with what status.
 */
const api = vi.hoisted(() => ({
  fail: new Map<number, { times: number; status: number }>(),
  requests: [] as number[],
  textFor: (piece: number) => `piece ${piece} text`,
}));

vi.mock("./db", () => ({ getSetting: async () => "", setSetting: async () => {}, hasSetting: async () => false }));
vi.mock("./usage", () => ({ recordUsage: async () => {} }));
vi.mock("./audioEncode", () => ({
  // An hour: three 20-minute pieces.
  compressRecording: async () => ({ bytes: new Uint8Array(10), duration: 3600 }),
  splitRecording: async () => [new Uint8Array(1), new Uint8Array(2), new Uint8Array(3)],
  toTranscribeWav: async () => null,
}));
const builtin = vi.hoisted(() => ({ ready: false as boolean | null }));
vi.mock("./builtinWhisper", () => ({
  builtinModelReady: () => builtin.ready,
  refreshWhisperStatus: async () => ({}),
  transcribeBuiltin: async () => "built-in text",
}));
vi.mock("./retry", async (importOriginal) => {
  const real = await importOriginal<typeof import("./retry")>();
  return { ...real, withRetry: <T,>(fn: (a: number) => Promise<T>, o: object = {}) => real.withRetry(fn, { ...o, wait: async () => {} }) };
});
vi.mock("../platform", () => ({
  platform: {
    kind: "desktop",
    fetch: async (_url: string, init?: RequestInit) => {
      const file = (init?.body as FormData).get("file") as Blob;
      const piece = file.size - 1;
      api.requests.push(piece);
      const f = api.fail.get(piece);
      if (f && f.times > 0) {
        f.times--;
        return new Response("nope", { status: f.status });
      }
      return new Response(JSON.stringify({ text: api.textFor(piece) }));
    },
  },
}));

import { transcribeAudio, transcribeProviders } from "./media";
import type { Settings } from "./types";

const settings = (over: Partial<Settings> = {}) =>
  ({
    provider: "openai",
    transcribeRunsOn: "auto",
    visionRunsOn: "auto",
    localBaseUrl: "",
    localSttEngine: "builtin",
    builtinWhisperModel: "accurate",
    localSttBaseUrl: "",
    localSttKey: "",
    localSttModel: "",
    openaiKey: "sk-test",
    openaiTtsKey: "",
    openrouterKey: "",
    openrouterTtsKey: "",
    anthropicKey: "",
    keepRecordings: true,
    transcribeModels: { openai: "whisper-1" },
    ...over,
  }) as Settings;

const lecture = () => new Blob([new Uint8Array(100)], { type: "audio/mp4" });

beforeEach(() => {
  api.fail.clear();
  api.requests = [];
  api.textFor = (piece) => `piece ${piece} text`;
  builtin.ready = false;
});

describe("transcribing a long recording", () => {
  it("retries a piece through a rate limit and keeps every part", async () => {
    api.fail.set(1, { times: 2, status: 429 });
    const r = await transcribeAudio(lecture(), "lecture.mp4", settings(), { key: "src-a" });
    expect(r.warning).toBeUndefined();
    expect(r.text).toContain("piece 0 text");
    expect(r.text).toContain("[20:00]\npiece 1 text");
    expect(r.text).toContain("[40:00]\npiece 2 text");
    expect(api.requests.filter((p) => p === 1)).toHaveLength(3);
  });

  it("on a lasting failure says which part, and a retry redoes only that part", async () => {
    api.fail.set(2, { times: 99, status: 503 });
    const first = await transcribeAudio(lecture(), "lecture.mp4", settings(), { key: "src-b" });
    expect(first.text).toBe("");
    expect(first.warning).toMatch(/part 3 of 3/);
    expect(first.warning).toMatch(/other parts are kept/);

    api.fail.clear();
    api.requests = [];
    const second = await transcribeAudio(lecture(), "lecture.mp4", settings(), { key: "src-b" });
    expect(api.requests).toEqual([2]);
    expect(second.text).toContain("piece 0 text");
    expect(second.text).toContain("piece 2 text");
  });

  it("doesn't retry a bad key", async () => {
    api.fail.set(0, { times: 99, status: 401 });
    const r = await transcribeAudio(lecture(), "lecture.mp4", settings(), { key: "src-c" });
    expect(r.text).toBe("");
    expect(api.requests.filter((p) => p === 0)).toHaveLength(1);
  });

  it("reports progress part by part", async () => {
    const seen: string[] = [];
    await transcribeAudio(lecture(), "lecture.mp4", settings(), { key: "src-d", onProgress: (l) => seen.push(l) });
    expect(seen[0]).toBe("Preparing audio");
    expect(seen).toContain("Transcribing · part 3 of 3");
  });

  it("keeps a whole-day transcript instead of cutting it after a few hours", async () => {
    api.textFor = () => "word ".repeat(100_000); // 500,000 characters a piece
    const r = await transcribeAudio(lecture(), "review.mp4", settings(), { key: "src-e" });
    expect(r.text.length).toBeGreaterThan(1_400_000);
    expect(r.text).not.toContain("[Truncated]");
  });
});

describe("where transcription runs", () => {
  it("puts the downloaded built-in model first on Automatic, with the cloud as backup", () => {
    builtin.ready = true;
    expect(transcribeProviders(settings())).toEqual(["local", "openai"]);
  });

  it("stays in the cloud until the built-in model is downloaded", () => {
    builtin.ready = false;
    expect(transcribeProviders(settings())).toEqual(["openai"]);
  });

  it("honours an explicit choice of provider", () => {
    builtin.ready = true;
    expect(transcribeProviders(settings({ transcribeRunsOn: "openai" }))).toEqual(["openai"]);
  });
});
