import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Settings } from "./types";

/** A fake speech proxy: records requests; `fail` decides which ones it refuses. */
const sent: { model: string; voice: string; input: string; response_format: string }[] = [];
let fail: (model: string, nth: number) => string | null = () => null;

vi.mock("./db", () => ({ getSetting: async () => "", setSetting: async () => {}, hasSetting: async () => false }));
vi.mock("./audioEncode", () => ({ encodeM4a: () => Promise.reject(new Error("no encoder in tests")) }));
// BrewLM AI requests go through the app's own fetch; here it hands them to the stubbed global one.
vi.mock("../platform", () => ({ platform: { kind: "desktop", fetch: (url: string, init?: RequestInit) => globalThis.fetch(url, init) } }));
vi.mock("./sync", async (original) => ({
  ...(await original<object>()),
  shareServer: () => ({ url: "https://sync.example", session: "sess-1" }),
}));

const { isEnglish, spellAcronyms, synthesizeScript, voiceUsed } = await import("./tts");

const settings = { ttsProvider: "brewlm" } as Settings;
const QWEN = "qwen/qwen-audio-3.1-tts-flash";
const HEYGEN = "heygen/heygen-voice-1-turbo";
const script = (...lines: string[]) => lines.map((text, i) => ({ speaker: i % 2 ? ("Sam" as const) : ("Alex" as const), text }));
const english = script(
  "Welcome back. Today we're looking at the loop of Henle, and it's the part of the kidney most people dread.",
  "Right, because it seems backwards. Why would you pump salt out, just to let the water follow it?"
);
const spanish = script(
  "Bienvenidos. Hoy hablamos del asa de Henle, la parte del riñón que más miedo da a los estudiantes.",
  "Claro, porque parece al revés. ¿Por qué sacar la sal solo para que el agua la siga?"
);

beforeEach(() => {
  sent.length = 0;
  fail = () => null;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (!String(url).endsWith("/audio/speech")) return new Response("no", { status: 404 });
    const body = JSON.parse(String(init?.body));
    sent.push(body);
    const error = fail(body.model, sent.filter((s) => s.model === body.model).length);
    if (error) return new Response(JSON.stringify({ error: { message: error } }), { status: 500 });
    return new Response(new Uint8Array(480), { headers: { "content-type": "audio/pcm;rate=24000;channels=1" } });
  });
});

describe("isEnglish", () => {
  it("knows English scripts from other languages", () => {
    const all = (t: { text: string }[]) => t.map((x) => x.text).join(" ");
    expect(isEnglish(all(english))).toBe(true);
    expect(isEnglish("The β-lactam ring is what the enzyme attacks, so it's the part that you have to protect.")).toBe(true);
    for (const other of [
      all(spanish),
      "Willkommen zurück. Heute geht es um die Henle-Schleife, und was sie in der Niere so wichtig macht.",
      "Bon retour. Aujourd'hui, on parle de l'anse de Henle, la partie du rein que tout le monde redoute.",
      "Welkom terug. Vandaag hebben we het over de lis van Henle, en dat is het deel van de nier dat we vaak vergeten.",
      "Velkommen tilbage. I dag ser vi på Henles slynge, og hvorfor den er så vigtig for nyren.",
      "おかえりなさい。今日はヘンレのループについて話します。",
      "Сегодня мы говорим о петле Генле.",
      // A language lesson taught in English still needs a voice that can read the other alphabet.
      "So the word for water is 水, and the word for fire is 火, and you write them like this: 水と火.",
      "",
    ])
      expect(isEnglish(other), other).toBe(false);
  });
});

describe("BrewLM AI's voices", () => {
  it("reads English in the cheaper voices", async () => {
    const r = await synthesizeScript(english, settings);
    expect(r.audio).toMatch(/^data:audio\/wav/);
    expect(r.model).toBe(QWEN);
    expect(sent.map((s) => [s.model, s.voice, s.response_format])).toEqual([
      [QWEN, "Ava_v3.1", "pcm"],
      [QWEN, "Brian_v3.1", "pcm"],
    ]);
    expect(voiceUsed(settings, english).model).toBe(QWEN);
  });

  it("spells acronyms out for the cheaper voices only", async () => {
    expect(spellAcronyms("In SIADH, ADH is high. GABA is NOT, and factor VIII and mRNA aren't either.")).toBe(
      "In S-I-A-D-H, A-D-H is high. GABA is NOT, and factor VIII and mRNA aren't either."
    );
    const turns = script("So what is it that the ADH does, and why is it there?");
    fail = (model) => (model === QWEN ? "down" : null);
    await synthesizeScript(turns, settings);
    expect(sent.map((s) => s.input)).toEqual(["So what is it that the A-D-H does, and why is it there?", turns[0].text]);
  });

  it("keeps every other language on the voices that speak it", async () => {
    expect((await synthesizeScript(spanish, settings)).model).toBe(HEYGEN);
    expect(sent.map((s) => [s.model, s.voice])).toEqual([
      [HEYGEN, "nadine"],
      [HEYGEN, "gareth"],
    ]);
    expect(voiceUsed(settings, spanish).model).toBe(HEYGEN);
  });

  it("reads the whole script again in the other voices when one line fails", async () => {
    fail = (model, nth) => (model === QWEN && nth === 2 ? "inappropriate content" : null);
    expect((await synthesizeScript(english, settings)).model).toBe(HEYGEN);
    expect(sent.filter((s) => s.model === HEYGEN).map((s) => s.input)).toEqual(english.map((t) => t.text));
  });

  it("doesn't try again when the allowance is used up or it's cancelled", async () => {
    fail = () => "You've used this month's BrewLM AI. It refills on January 1.";
    await expect(synthesizeScript(english, settings)).rejects.toThrow(/used this month's BrewLM AI/);
    expect(sent).toHaveLength(1);

    sent.length = 0;
    const ctrl = new AbortController();
    fail = () => (ctrl.abort(), "stopped");
    await expect(synthesizeScript(english, settings, { signal: ctrl.signal })).rejects.toThrow();
    expect(sent).toHaveLength(1);
  });
});
