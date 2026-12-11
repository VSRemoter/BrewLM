import { beforeEach, describe, expect, it, vi } from "vitest";

/** BrewLM AI transcribes with a speech-to-text model on /audio/transcriptions, not a chat model. */
const api = vi.hoisted(() => ({
  calls: [] as { url: string; body: Record<string, unknown> }[],
  reply: {} as Record<string, unknown>,
  roles: {} as Record<string, unknown>,
}));

vi.mock("./db", () => ({ getSetting: async () => "", setSetting: async () => {}, hasSetting: async () => false }));
vi.mock("./usage", () => ({ recordUsage: async () => {} }));
vi.mock("./audioEncode", () => ({
  compressRecording: async () => ({ bytes: new Uint8Array(10), duration: 60 }),
  splitRecording: async () => [new Uint8Array(4)],
  toTranscribeWav: async () => null,
}));
vi.mock("./builtinWhisper", () => ({
  builtinModelReady: () => false,
  refreshWhisperStatus: async () => ({}),
  transcribeBuiltin: async () => "",
}));
vi.mock("./brewlmAi", () => ({
  aiConfigNow: () => ({ roles: api.roles }),
  brewlmSession: () => "session-1",
  planHasAi: () => true,
  speaksOpenRouter: (p: string) => p === "brewlm" || p === "openrouter",
  openRouterApi: () => ({ base: "https://sync.test/v1/ai/openrouter", key: "session-1", headers: {} }),
}));
vi.mock("../platform", () => ({
  platform: {
    kind: "web",
    fetch: async (url: string, init?: RequestInit) => {
      api.calls.push({ url, body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify(api.reply));
    },
  },
}));

import { sttParagraphs, transcribeAudio, visionModel } from "./media";
import type { Settings } from "./types";

const settings = {
  provider: "brewlm",
  model: "",
  transcribeRunsOn: "auto",
  visionRunsOn: "auto",
  localBaseUrl: "",
  localSttEngine: "server",
  localSttBaseUrl: "",
  openaiKey: "",
  openaiTtsKey: "",
  openrouterKey: "",
  openrouterTtsKey: "",
  anthropicKey: "",
  keepRecordings: true,
  transcribeModels: {},
} as unknown as Settings;

const clip = () => new Blob([new Uint8Array(50)], { type: "audio/mp4" });

beforeEach(() => {
  api.calls = [];
  api.roles = {
    stt: { model: "openai/whisper-large-v3-turbo", providers: ["deepinfra"] },
    vision: "google/vision-model",
    transcribe: "google/old-audio-chat-model",
  };
});

describe("BrewLM AI speech to text", () => {
  it("sends the audio to /audio/transcriptions with the stt model", async () => {
    api.reply = { text: "Hello there. Today we cover the heart.", usage: { seconds: 60 } };
    const r = await transcribeAudio(clip(), "lecture.m4a", settings, { key: "stt-a" });
    expect(r.text).toBe("[Transcript]\n\nHello there. Today we cover the heart.");
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0].url).toBe("https://sync.test/v1/ai/openrouter/audio/transcriptions");
    expect(api.calls[0].body.model).toBe("openai/whisper-large-v3-turbo");
    expect(api.calls[0].body.input_audio).toMatchObject({ format: "m4a" });
    expect(api.calls[0].body).not.toHaveProperty("messages");
  });

  it("falls back to the chat model when the live config has no stt (an older server)", async () => {
    api.roles = { transcribe: "google/old-audio-chat-model" };
    api.reply = { choices: [{ message: { content: "Old way." } }] };
    const r = await transcribeAudio(clip(), "lecture.m4a", settings, { key: "stt-b" });
    expect(r.text).toBe("[Transcript]\n\nOld way.");
    expect(api.calls[0].url).toBe("https://sync.test/v1/ai/openrouter/chat/completions");
    expect(api.calls[0].body.model).toBe("google/old-audio-chat-model");
  });

  it("reads pictures with the vision role, or the old transcribe role without one", async () => {
    expect(await visionModel(settings, "brewlm")).toBe("google/vision-model");
    api.roles = { transcribe: "google/old-audio-chat-model" };
    expect(await visionModel(settings, "brewlm")).toBe("google/old-audio-chat-model");
  });
});

describe("sttParagraphs", () => {
  it("splits Whisper's segments into paragraphs at pauses", () => {
    const out = sttParagraphs({
      text: "ignored",
      segments: [
        { text: " First point.", start: 0, end: 2 },
        { text: " Still the first.", start: 2.3, end: 4 },
        { text: " After a pause.", start: 7, end: 9 },
      ],
    });
    expect(out).toBe("First point. Still the first.\n\nAfter a pause.");
  });

  it("drops what Whisper itself would call silence", () => {
    const out = sttParagraphs({
      segments: [
        { text: " Real speech.", start: 0, end: 2, no_speech_prob: 0.1, avg_logprob: -0.2 },
        { text: " Thank you for watching.", start: 30, end: 32, no_speech_prob: 0.9, avg_logprob: -1.4 },
      ],
    });
    expect(out).toBe("Real speech.");
  });

  it("uses the plain text when there are no segments", () => {
    expect(sttParagraphs({ text: "  Just text. " })).toBe("Just text.");
  });
});
