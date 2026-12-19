/** Text-to-speech for studio audio: OpenAI, OpenRouter, ElevenLabs, a local speech server, or in-app system voices. */

import { platform } from "../platform";
import { encodeWav, joinSamples, parseWav, sniffAudio } from "./audioClips";
import { encodeM4a } from "./audioEncode";
import { isAbortError, sseLines } from "./llm";
import { listLocalVoices, localHeaders, localHostVoices, normalizeBaseUrl } from "./local";
import { openRouterPrefs, routingError } from "./routing";
import { aiBlock, aiConfigNow, OPENROUTER_API, openRouterApi, type BrewlmVoices } from "./brewlmAi";
import { DEFAULT_TTS_MODELS, hostVoice, type Host } from "./settings";
import type { Settings } from "./types";

/** A script line. Speakers keep their stored ids (Alex = host, Sam = co-host); users see SPEAKER_LABEL. */
export interface ScriptTurn {
  speaker: "Alex" | "Sam";
  text: string;
}

/** What the hosts are called in scripts and on screen. */
export const SPEAKER_LABEL: Record<ScriptTurn["speaker"], string> = { Alex: "Host", Sam: "Co-Host" };

/** One script line as the model reads and writes it, e.g. "Co-Host: …". */
export function scriptLine(t: ScriptTurn): string {
  return `${SPEAKER_LABEL[t.speaker]}: ${t.text}`;
}

export interface TtsResult {
  /** data:audio/mpeg;base64 url, or null when only the script is available. */
  audio: string | null;
  /** User-facing explanation when audio is null (or a warning). */
  note?: string;
  /** The model that spoke, when it depends on the script (BrewLM AI). */
  model?: string;
}

/** OpenAI audio models output raw pcm16 at 24kHz mono. */
const PCM16_RATE = 24000;

/** base64 → raw bytes → 16-bit LE PCM → float samples. */
function pcm16Base64ToFloat32(b64: string): Float32Array {
  const bin = atob(b64);
  const n = (bin.length - (bin.length % 2)) / 2;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8);
    out[i] = (v >= 0x8000 ? v - 0x10000 : v) / 32768;
  }
  return out;
}

/** Raw 16-bit LE PCM bytes → float samples. */
function pcm16BytesToFloat32(bytes: Uint8Array): Float32Array {
  const n = (bytes.length - (bytes.length % 2)) / 2;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const v = bytes[2 * i] | (bytes[2 * i + 1] << 8);
    out[i] = (v >= 0x8000 ? v - 0x10000 : v) / 32768;
  }
  return out;
}

/**
 * What OpenRouter's /audio/speech can return for this model: Gemini's TTS
 * and HeyGen's voices only give raw mono pcm (they refuse "mp3"), and Qwen's
 * are asked for it too (BrewLM AI's voices, encoded once at the end); others give mp3.
 */
function speechFormat(model: string): "pcm" | "mp3" {
  return /gemini.*tts|heygen|qwen-audio-3\.1-tts-flash/i.test(model) ? "pcm" : "mp3";
}

/** The sample rate a pcm response says it has (`audio/pcm;rate=44100`), else 24 kHz. */
function pcmRate(contentType: string | null): number {
  const rate = Number(/rate=(\d+)/i.exec(contentType ?? "")?.[1]);
  return rate >= 8000 && rate <= 96000 ? rate : PCM16_RATE;
}

/**
 * gpt-audio is a chat model — a system role barely steers it, but a direct
 * imperative user message makes it read verbatim (verified live). The strict
 * variant is the retry framing.
 */
const OR_TTS_ASK = (text: string) => `Read this aloud exactly: ${text}`;
const OR_TTS_ASK_STRICT = (text: string) =>
  `Repeat the following sentence word for word, adding nothing: "${text}"`;

/** Word-overlap check: the streamed transcript must reproduce most of the line's words. */
function speechMatches(expected: string, heard: string): boolean {
  const words = (s: string) =>
    s
      .toLowerCase()
      .replace(/[‘’]/g, "'")
      .replace(/[“”]/g, '"')
      .replace(/[^a-z0-9\s']/g, " ")
      .split(/\s+/)
      .filter(Boolean);
  const want = words(expected);
  if (!want.length) return true;
  const bag = new Map<string, number>();
  for (const w of words(heard)) bag.set(w, (bag.get(w) ?? 0) + 1);
  let hit = 0;
  for (const w of want) {
    const n = bag.get(w) ?? 0;
    if (n > 0) {
      bag.set(w, n - 1);
      hit++;
    }
  }
  return hit / want.length >= 0.8;
}

interface OpenRouterAudio {
  pcm: Float32Array;
  transcript: string;
}

/** Options for a long-running synthesis — cooperative cancellation + progress. */
export interface SynthesizeOptions {
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
}

/** Throws a recognisable AbortError so callers can tell cancel from failure. */
function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
}

/** Where an OpenRouter-format TTS request goes: OpenRouter with the user's key, or BrewLM AI. */
type OrApi = ReturnType<typeof openRouterApi>;

async function requestOpenRouterAudio(
  api: OrApi,
  model: string,
  voice: string,
  text: string,
  strict: boolean,
  signal?: AbortSignal
): Promise<OpenRouterAudio> {
  throwIfAborted(signal);
  // Provider routing is the user's own OpenRouter setting.
  const provider = api.base === OPENROUTER_API ? await openRouterPrefs(model) : null;
  const resp = await api.fetch(`${api.base}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${api.key}`,
      "Content-Type": "application/json",
      ...api.headers,
    },
    body: JSON.stringify({
      model,
      ...(provider ? { provider } : {}),
      // audio output is only delivered via SSE chunks
      stream: true,
      modalities: ["text", "audio"],
      audio: { voice, format: "pcm16" },
      messages: [{ role: "user", content: (strict ? OR_TTS_ASK_STRICT : OR_TTS_ASK)(text) }],
    }),
    signal,
  });
  if (!resp.ok) {
    const raw = await resp.text();
    let detail = raw.slice(0, 160);
    try {
      detail = (JSON.parse(raw) as { error?: { message?: string } }).error?.message ?? detail;
    } catch {
      /* keep raw */
    }
    const routed = await routingError(detail, model);
    if (routed) throw new Error(routed);
    if (/modalit|no endpoints|not a valid model/i.test(detail))
      throw new Error(
        `“${model}” can't generate audio on OpenRouter — use an audio-output model there (e.g. ${DEFAULT_TTS_MODELS.openrouter}). Pick one in Settings → Audio voices.`
      );
    throw new Error(`OpenRouter TTS HTTP ${resp.status}: ${detail}`);
  }
  if (!resp.body) throw new Error("OpenRouter TTS: empty response body");
  let b64 = "";
  let transcript = "";
  for await (const payload of sseLines(resp.body)) {
    if (payload === "[DONE]") break;
    try {
      const json = JSON.parse(payload);
      const a = json.choices?.[0]?.delta?.audio;
      if (a?.data) b64 += a.data as string;
      if (a?.transcript) transcript += a.transcript as string;
    } catch {
      // partial JSON chunk — ignore
    }
  }
  if (!b64)
    throw new Error(`Model returned no audio — is "${model}" an audio-output model on OpenRouter?`);
  return { pcm: pcm16Base64ToFloat32(b64), transcript };
}

/**
 * Speak one script line, verifying the streamed transcript against it.
 * gpt-audio likes to improvise its own reply instead of reading — retry once
 * with stricter framing, then give up (mismatched audio is worse than none).
 */
async function speakScriptLine(
  api: OrApi,
  model: string,
  voice: string,
  text: string,
  signal?: AbortSignal
): Promise<Float32Array> {
  let lastTranscript = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    throwIfAborted(signal);
    const { pcm, transcript } = await requestOpenRouterAudio(api, model, voice, text, attempt === 1, signal);
    if (speechMatches(text, transcript)) return pcm;
    lastTranscript = transcript;
  }
  throw new Error(
    `The OpenRouter audio model improvised instead of reading the script (heard: “${lastTranscript.slice(0, 80) || "nothing"}”). ` +
      "gpt-audio can't be trusted to follow a script — switch to OpenAI (gpt-4o-mini-tts) or ElevenLabs in Settings → Audio voices."
  );
}

/** gpt-audio models speak through chat completions; every other OpenRouter TTS model uses /audio/speech. */
function isOpenRouterChatAudio(model: string): boolean {
  return /gpt-audio/i.test(model);
}

/**
 * One line through OpenRouter's OpenAI-compatible speech endpoint (Voxtral and
 * other dedicated TTS models). The body is the audio file itself. An empty
 * `voice` is left out so the model uses its own default.
 */
async function openRouterSpeech(
  api: OrApi,
  model: string,
  voice: string,
  text: string,
  signal?: AbortSignal
): Promise<{ bytes: Uint8Array; rate: number }> {
  throwIfAborted(signal);
  const resp = await api.fetch(`${api.base}/audio/speech`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${api.key}`,
      "Content-Type": "application/json",
      ...api.headers,
    },
    body: JSON.stringify({ model, input: text, ...(voice ? { voice } : {}), response_format: speechFormat(model) }),
    signal,
  });
  if (!resp.ok) {
    const raw = await resp.text();
    let detail = raw.slice(0, 200);
    try {
      detail = (JSON.parse(raw) as { error?: { message?: string } }).error?.message ?? detail;
    } catch {
      /* keep raw */
    }
    if (/voice/i.test(detail))
      throw new Error(
        `“${model}” didn't accept the voice “${voice || "(default)"}”: ${detail} Set voices this model supports — they're listed on its OpenRouter page — with /voicehost and /voicecohost, or in Settings → Audio voices.`
      );
    if (/not a valid model|no endpoints|modalit/i.test(detail))
      throw new Error(
        `“${model}” isn't a text-to-speech model on OpenRouter. Pick one in Settings → Audio voices (e.g. ${DEFAULT_TTS_MODELS.openrouter} or mistralai/voxtral-mini-tts-3-0).`
      );
    throw new Error(`OpenRouter TTS HTTP ${resp.status}: ${detail}`);
  }
  // pcm comes at the model's own rate (Gemini and Qwen 24 kHz, HeyGen 44.1 kHz).
  return { bytes: new Uint8Array(await resp.arrayBuffer()), rate: pcmRate(resp.headers.get("content-type")) };
}

/**
 * One line through a local speech server's OpenAI-compatible /audio/speech,
 * via the app's own HTTP client (no CORS setup needed). Returns the reply's
 * bytes as they came. mp3 is asked for first; a server that refuses it, or
 * answers in something else that can't be joined (opus, flac, raw samples), is
 * asked for wav, which every one of them can write.
 */
const wavServers = new Set<string>();
async function localSpeech(
  settings: Settings,
  model: string,
  voice: string,
  text: string,
  signal?: AbortSignal
): Promise<Uint8Array> {
  throwIfAborted(signal);
  const base = normalizeBaseUrl(settings.localTtsBaseUrl);
  const format = wavServers.has(base) ? "wav" : "mp3";
  const asWav = () => {
    wavServers.add(base);
    return localSpeech(settings, model, voice, text, signal);
  };
  let resp: Response;
  try {
    resp = await platform.fetch(`${base}/audio/speech`, {
      method: "POST",
      headers: localHeaders(settings.localTtsKey),
      body: JSON.stringify({ model, input: text, ...(voice ? { voice } : {}), response_format: format }),
      signal,
      connectTimeout: 10000,
    });
  } catch (e) {
    if (isAbortError(e) || signal?.aborted) throw new DOMException("Aborted", "AbortError");
    throw new Error(
      `Couldn't reach your local speech server at ${base}. Start it, or choose the Built-in voice in Settings → Audio Voices (no server needed).`
    );
  }
  if (!resp.ok) {
    const raw = await resp.text().catch(() => "");
    let detail = raw.slice(0, 200);
    try {
      const j = JSON.parse(raw) as { error?: { message?: string } | string; detail?: unknown; message?: string };
      const d = typeof j.error === "string" ? j.error : j.error?.message ?? j.message ?? j.detail;
      if (d) detail = typeof d === "string" ? d : JSON.stringify(d).slice(0, 200);
    } catch {
      /* keep raw */
    }
    if (format === "mp3" && /response_format|\bmp3\b|\bformat\b|ffmpeg|\blame\b|codec|encod/i.test(detail)) return asWav();
    if (resp.status === 404 && !/voice|model/i.test(detail))
      throw new Error(`Your speech server has no ${base}/audio/speech. Check the address in Settings → Audio Voices; it usually ends in /v1.`);
    if (/voice/i.test(detail))
      throw new Error(`Your speech server didn't accept the voice “${voice || "(default)"}”: ${detail} Pick one of its voices in Settings → Audio Voices.`);
    if (/model/i.test(detail))
      throw new Error(`Your speech server didn't accept the model “${model}”: ${detail} Pick one of its models in Settings → Audio Voices.`);
    throw new Error(`Local speech server HTTP ${resp.status}: ${detail}`);
  }
  const bytes = new Uint8Array(await resp.arrayBuffer());
  return format === "mp3" && sniffAudio(bytes) === "unknown" ? asWav() : bytes;
}

/** A script spoken in the built-in voice (Kokoro, inside the app), joined into one file. */
async function synthesizeBuiltin(turns: ScriptTurn[], settings: Settings, opts: SynthesizeOptions): Promise<TtsResult> {
  const { signal, onProgress } = opts;
  const { kokoroLanes, kokoroReady, kokoroSpeak, KOKORO_VOICES } = await import("./builtinKokoro");
  if (!(await kokoroReady()))
    return { audio: null, note: "Download the built-in voice in Settings → Audio Voices to synthesize audio." };
  const voices = localHostVoices(
    { Alex: hostVoice(settings, "Alex"), Sam: hostVoice(settings, "Sam") },
    KOKORO_VOICES.map((v) => v.id)
  );
  // Lines are spoken side by side on the voice's workers, then joined in script order.
  const pcm: Float32Array[] = new Array(turns.length);
  let rate = 24000;
  let next = 0;
  let done = 0;
  onProgress?.(0, turns.length);
  await Promise.all(
    Array.from({ length: Math.min(kokoroLanes(), turns.length) }, async () => {
      while (next < turns.length) {
        const i = next++;
        throwIfAborted(signal);
        const clip = await kokoroSpeak(turns[i].text, voices[turns[i].speaker], signal);
        rate = clip.rate;
        pcm[i] = clip.samples;
        onProgress?.(++done, turns.length);
      }
    })
  );
  const merged = joinSamples(pcm);
  const m4a = await encodeM4a(merged, rate).catch(() => null);
  if (m4a) return { audio: `data:audio/mp4;base64,${chunksToBase64([m4a])}` };
  return { audio: `data:audio/wav;base64,${chunksToBase64([encodeWav(merged, rate)])}` };
}

/** A script's lines spoken on the local speech server (or the built-in voice), joined into one file. */
async function synthesizeLocal(turns: ScriptTurn[], settings: Settings, opts: SynthesizeOptions): Promise<TtsResult> {
  if (settings.localTtsEngine === "builtin") return synthesizeBuiltin(turns, settings, opts);
  const { signal, onProgress } = opts;
  if (!normalizeBaseUrl(settings.localTtsBaseUrl))
    return { audio: null, note: "Set your local speech server's address in Settings → Audio Voices to synthesize audio." };
  const model = settings.ttsModel.trim() || DEFAULT_TTS_MODELS.local;
  const served = await listLocalVoices({ baseUrl: settings.localTtsBaseUrl, key: settings.localTtsKey });
  const voices = localHostVoices({ Alex: hostVoice(settings, "Alex"), Sam: hostVoice(settings, "Sam") }, served);
  const mp3: Uint8Array[] = [];
  const pcm: Float32Array[] = [];
  let rate = 0;
  for (let i = 0; i < turns.length; i++) {
    onProgress?.(i, turns.length);
    const bytes = await localSpeech(settings, model, voices[turns[i].speaker], turns[i].text, signal);
    const format = sniffAudio(bytes);
    if (format === "wav") {
      const clip = parseWav(bytes);
      if (rate && clip.rate !== rate) throw new Error("Your speech server changed sample rate mid-script, so the clips can't be joined.");
      rate = clip.rate;
      pcm.push(clip.samples);
    } else if (format === "mp3") mp3.push(bytes);
    else throw new Error("Your speech server sent audio in a format BrewLM can't join (only mp3 and wav).");
    if (mp3.length && pcm.length) throw new Error("Your speech server mixed mp3 and wav replies, so the clips can't be joined.");
  }
  if (mp3.length) return { audio: `data:audio/mpeg;base64,${chunksToBase64(mp3)}` };
  const merged = joinSamples(pcm);
  const m4a = await encodeM4a(merged, rate).catch(() => null);
  if (m4a) return { audio: `data:audio/mp4;base64,${chunksToBase64([m4a])}` };
  return { audio: `data:audio/wav;base64,${chunksToBase64([encodeWav(merged, rate)])}` };
}

/**
 * Settings → Audio Voices → Test: one short line in a host's voice on the
 * local speech server, as a playable data URL.
 */
export async function speakLocalSample(settings: Settings, host: Host): Promise<string> {
  const { audio, note } = await synthesizeLocal(
    [{ speaker: host, text: host === "Alex" ? "Hi! I'm the host of your audio overviews." : "And I'm the co-host. Nice to meet you." }],
    settings,
    {}
  );
  if (!audio) throw new Error(note ?? "No audio came back.");
  return audio;
}

/**
 * Parse a raw LLM script into speaker turns. Reads "Host:" / "Co-Host:" (and
 * the older "Alex:" / "Sam:"), tolerating list markers and bold names.
 * Capped so a runaway reply can't queue thousands of TTS calls.
 */
export function parseScript(raw: string): ScriptTurn[] {
  const turns: ScriptTurn[] = [];
  /** The speaker whose turn later lines continue (null after a heading or before the first label). */
  let current: ScriptTurn | null = null;
  for (const line of raw.split("\n")) {
    const label = SPEAKER_LINE.exec(line);
    if (label) {
      const speaker = speakerOf(label[1]);
      const text = cleanLine(label[2]);
      current = { speaker, text };
      turns.push(current);
      continue;
    }
    // The model talking to the reader, not a host ("I hope this helps!"): the script is over.
    if (META_LINE.test(line)) {
      current = null;
      continue;
    }
    // Small local models wrap a turn over several lines, or put the name on a line of its own.
    if (current && !NOT_SPOKEN.test(line)) {
      const more = cleanLine(line);
      if (more) current.text = current.text ? `${current.text} ${more}` : more;
    } else if (NOT_SPOKEN.test(line) && /^\s*(#|\*\*[^*]+\*\*\s*$|-{3,})/.test(line)) current = null;
  }
  return turns.filter((t) => t.text).slice(0, 600);
}

/**
 * A line that starts a turn: the speaker's label (Host, Co-Host, the older
 * Alex/Sam, or Speaker/Host/Person 1·2·A·B, as small models write it), in
 * bold or not, maybe with a name in brackets, then a colon and the words.
 */
const SPEAKER_LINE =
  /^\s*(?:[-*>#]\s*)*(?:\*\*|__)?\s*(?:the\s+)?(co-?\s?host|host\s*[12ab]?|alex|sam|speaker\s*[12ab]|person\s*[12ab])\s*(?:\([^)]*\))?\s*(?:\*\*|__)?\s*[:：]\s*(?:\*\*|__)?\s*(.*)$/i;
/** The model's own notes around a script: an intro, a sign-off, an offer to change it. */
const META_LINE =
  /^\s*(?:\*\*)?\s*(?:i hope|hope this|let me know|feel free|would you like|do you want|want me to|note:|notes:|here(?:'|’)?s (?:the|a|your)|okay,? here|sure,? here|this (?:script|podcast|episode) (?:is|was|covers)|word count|\(?approx(?:imately)?\.? \d)/i;
/** Lines that aren't speech: blank, headings, rules, stage directions like [music] or (laughs). */
const NOT_SPOKEN = /^\s*$|^\s*#|^\s*-{3,}\s*$|^\s*\*\*[^*]+\*\*\s*$|^\s*[[(][^\])]*[\])]\s*$/;

function speakerOf(label: string): ScriptTurn["speaker"] {
  const l = label.toLowerCase().replace(/[\s-]/g, "");
  return l === "cohost" || l === "sam" || /^(host|speaker|person)(2|b)$/.test(l) ? "Sam" : "Alex";
}

/** The spoken words: no bold, no wrapping quotes, no stage directions. */
function cleanLine(text: string): string {
  let t = text.replace(/\*\*|__/g, "").replace(/\[[^\]]*\]/g, "").trim();
  const q = /^["“”'‘](.*)["“”'’]$/.exec(t);
  if (q) t = q[1].trim();
  return t.replace(/\s+/g, " ");
}

export function chunksToBase64(chunks: Uint8Array[]): string {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  let bin = "";
  const STEP = 0x8000;
  for (let i = 0; i < out.length; i += STEP) {
    bin += String.fromCharCode(...out.subarray(i, i + STEP));
  }
  return btoa(bin);
}

/* --------------------------- BrewLM AI's voices --------------------------- */

/** Common English words that other languages written in Latin letters rarely share. */
const ENGLISH_WORDS = new Set("the and of to that is it you with for this are we so what but they how was which be as your there".split(" "));

/**
 * Whether a script is in English, for voices that speak nothing else. The
 * words above are a third or more of spoken English and a few percent of any
 * other language; a script with more than a little of another alphabet isn't
 * treated as English either, since those voices can't read it.
 */
export function isEnglish(text: string): boolean {
  const letters = text.match(/\p{L}/gu)?.length ?? 0;
  const latin = text.match(/\p{Script=Latin}/gu)?.length ?? 0;
  if (letters === 0 || latin / letters < 0.98) return false;
  const words = text.toLowerCase().match(/\p{L}+/gu) ?? [];
  return words.filter((w) => ENGLISH_WORDS.has(w)).length / words.length >= 0.2;
}

/** Capitals said as a word, not letter by letter: acronyms, Roman numerals, and words written large for emphasis. */
const SAID_AS_WORDS = new Set(
  (
    "ACE AIDS APGAR CABG COVID CREAC ELISA ERISA FICA FOIA GABA GAAP HIPAA IRAC LASER LASIK MRSA NASA NATO NSAID OPEC OSHA RICO SARS SCOTUS SWOT TORCH UNICEF " +
    "II III IV VI VII VIII IX XI XII XIII XIV XV " +
    "A ALL ALWAYS AND ANY ARE BEFORE AFTER BEST BIG BOTH BUT CAN CANNOT DO DOES DOWN EVERY FIRST FOR HIGH HOW HUGE IF IN IS IT JUST KEY LAST LESS LOW MAIN MORE MOST MUST NEVER NEW NO NOT NOW OF OFF ON ONE ONLY OR OUT REAL SAME SO STOP THAT THE THEN THIS TO TOO TWO UP VERY WHAT WHEN WHO WHY WITH YES YOU YOUR"
  ).split(" ")
);

/**
 * Qwen's voices slur acronyms: "SIADH" and "ADH" came out wrong about half the
 * time, and right every time as "S-I-A-D-H" (measured 2026-12-14). Only what's
 * spoken changes; the script on screen keeps its spelling.
 */
export function spellAcronyms(text: string): string {
  return text.replace(/\b[A-Z]{2,6}\b/g, (w) => (SAID_AS_WORDS.has(w) ? w : [...w].join("-")));
}

/** The voices to try for a script, in order: the English ones when it's in English, then the ones for any language. */
function brewlmVoices(turns: ScriptTurn[]): BrewlmVoices[] {
  const { english, ...general } = aiConfigNow().roles.tts;
  return english && isEnglish(turns.map((t) => t.text).join(" ")) ? [english, general] : [general];
}

/**
 * A script in BrewLM AI's voices. When the first choice fails part-way, the
 * whole script is read again by the next, so the hosts never change voice
 * mid-episode; a used-up allowance or a missing plan would stop that one too.
 */
async function speakBrewlm(turns: ScriptTurn[], api: OrApi, opts: SynthesizeOptions): Promise<TtsResult> {
  const choices = brewlmVoices(turns);
  for (let i = 0; ; i++) {
    const { model, voices } = choices[i];
    try {
      return { audio: await speakOpenRouter(turns, api, model, { Alex: voices.host, Sam: voices.cohost }, opts), model };
    } catch (e) {
      if (isAbortError(e) || opts.signal?.aborted || i === choices.length - 1 || aiBlock(e instanceof Error ? e.message : String(e))) throw e;
      console.warn(`tts: ${model} failed, using ${choices[i + 1].model}`, e);
    }
  }
}

/** A script's lines spoken by one OpenRouter model, joined into one audio file (a data URL). */
async function speakOpenRouter(turns: ScriptTurn[], api: OrApi, model: string, voices: Record<Host, string>, opts: SynthesizeOptions): Promise<string> {
  const { signal, onProgress } = opts;
  const clips: Float32Array[] = [];
  // One model, one rate: gpt-audio's 24 kHz, or what the speech model reported.
  let rate = PCM16_RATE;
  if (!isOpenRouterChatAudio(model)) {
    const pcm = speechFormat(model) === "pcm";
    const say = model.startsWith("qwen/qwen-audio") ? spellAcronyms : (text: string) => text;
    const parts: Uint8Array[] = [];
    for (let i = 0; i < turns.length; i++) {
      onProgress?.(i, turns.length);
      const clip = await openRouterSpeech(api, model, voices[turns[i].speaker], say(turns[i].text), signal);
      if (pcm) {
        clips.push(pcm16BytesToFloat32(clip.bytes));
        rate = clip.rate;
      } else parts.push(clip.bytes);
    }
    // mp3 clips join as they are; pcm ones are merged and encoded below.
    if (!pcm) return `data:audio/mpeg;base64,${chunksToBase64(parts)}`;
  } else {
    for (let i = 0; i < turns.length; i++) {
      throwIfAborted(signal);
      onProgress?.(i, turns.length);
      clips.push(await speakScriptLine(api, model, voices[turns[i].speaker], turns[i].text, signal));
    }
  }
  const merged = new Float32Array(clips.reduce((n, c) => n + c.length, 0));
  let off = 0;
  for (const c of clips) {
    merged.set(c, off);
    off += c.length;
  }
  // AAC where the platform can encode it (~6× smaller than WAV); WAV otherwise.
  const m4a = await encodeM4a(merged, rate).catch(() => null);
  return m4a ? `data:audio/mp4;base64,${chunksToBase64([m4a])}` : `data:audio/wav;base64,${chunksToBase64([encodeWav(merged, rate)])}`;
}

/** The voice provider and model synthesizeScript uses for this script (for an output's details). */
export function voiceUsed(settings: Settings, turns: ScriptTurn[]): { provider: Settings["ttsProvider"]; model?: string } {
  const p = settings.ttsProvider;
  if (p === "system") return { provider: p };
  if (p === "brewlm") return { provider: p, model: brewlmVoices(turns)[0].model };
  return { provider: p, model: settings.ttsModel.trim() || DEFAULT_TTS_MODELS[p] };
}

/**
 * Turn a script (solo narration or two-host conversation) into one
 * concatenated audio file, using the TTS provider configured in Settings →
 * Audio voices. Returns a note (not an error) when synthesis is unavailable,
 * so the caller can still keep the script.
 * `opts.signal` cancels mid-synthesis (an AbortError propagates).
 */
export async function synthesizeScript(
  turns: ScriptTurn[],
  settings: Settings,
  opts: SynthesizeOptions = {}
): Promise<TtsResult> {
  const { signal, onProgress } = opts;
  throwIfAborted(signal);
  switch (settings.ttsProvider) {
    case "system":
      return {
        audio: null,
        note: "TTS provider is “System voices” — play the script in-app, or switch to Local, OpenAI or ElevenLabs in Settings → Audio voices for a downloadable file.",
      };
    case "local":
      return synthesizeLocal(turns, settings, opts);
    case "openai": {
      const key = settings.openaiTtsKey.trim() || settings.openaiKey;
      if (!key)
        return { audio: null, note: "Add an OpenAI TTS key in Settings → Audio voices to synthesize audio." };
      const model = settings.ttsModel.trim() || DEFAULT_TTS_MODELS.openai;
      const voices = {
        Alex: hostVoice(settings, "Alex"),
        Sam: hostVoice(settings, "Sam"),
      };
      const instructions = settings.ttsInstructions.trim();
      const parts: Uint8Array[] = [];
      for (let i = 0; i < turns.length; i++) {
        throwIfAborted(signal);
        onProgress?.(i, turns.length);
        const resp = await fetch("https://api.openai.com/v1/audio/speech", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model,
            input: turns[i].text,
            voice: voices[turns[i].speaker],
            response_format: "mp3",
            ...(instructions ? { instructions } : {}),
          }),
          signal,
        });
        if (!resp.ok)
          throw new Error(`OpenAI TTS HTTP ${resp.status}: ${(await resp.text()).slice(0, 140)}`);
        parts.push(new Uint8Array(await resp.arrayBuffer()));
      }
      return { audio: `data:audio/mpeg;base64,${chunksToBase64(parts)}` };
    }
    /**
     * OpenRouter, two routes:
     * - Dedicated TTS models (Voxtral…) use the OpenAI-compatible
     *   /audio/speech endpoint; mp3 clips are joined like OpenAI's.
     * - gpt-audio models only speak through **streaming** chat completions,
     *   as base64 pcm16 in `delta.audio.data` SSE chunks. Turns are merged and
     *   encoded once at the end (AAC .m4a, or WAV); a direct "read this" prompt
     *   makes the (conversational) model read verbatim.
     */
    /** BrewLM AI: the config's voice model and host voices, through the same two routes. */
    case "brewlm":
    case "openrouter": {
      const brewlm = settings.ttsProvider === "brewlm";
      const key = brewlm ? "" : settings.openrouterTtsKey.trim() || settings.openrouterKey;
      if (!brewlm && !key)
        return { audio: null, note: "Add an OpenRouter key in Settings → Audio voices to synthesize audio." };
      let api: OrApi;
      try {
        api = openRouterApi(settings.ttsProvider, key);
      } catch (e) {
        return { audio: null, note: e instanceof Error ? e.message : String(e) };
      }
      if (brewlm) return speakBrewlm(turns, api, opts);
      const model = settings.ttsModel.trim() || DEFAULT_TTS_MODELS.openrouter;
      const voices = { Alex: hostVoice(settings, "Alex"), Sam: hostVoice(settings, "Sam") };
      if (isOpenRouterChatAudio(model)) return { audio: await speakOpenRouter(turns, api, model, voices, opts) };
      // hostVoice falls back to nova/onyx (gpt-audio voices); when a host has
      // no usable voice of its own, leave it out so the model uses its default.
      const own = (host: Host) => {
        const raw = (host === "Alex" ? settings.ttsVoiceAlex : settings.ttsVoiceSam).trim();
        return raw && voices[host] === raw ? raw : "";
      };
      return { audio: await speakOpenRouter(turns, api, model, { Alex: own("Alex"), Sam: own("Sam") }, opts) };
    }
    case "elevenlabs": {
      const key = settings.elevenlabsKey.trim();
      if (!key)
        return { audio: null, note: "Add an ElevenLabs API key in Settings → Audio voices to synthesize audio." };
      const voices = {
        Alex: hostVoice(settings, "Alex"),
        Sam: hostVoice(settings, "Sam"),
      };
      if (!voices.Alex || (turns.some((t) => t.speaker === "Sam") && !voices.Sam))
        return { audio: null, note: "Set the host voice IDs (Settings → Audio voices) — ElevenLabs needs a voice ID for every speaker in the script." };
      const model = settings.ttsModel.trim() || DEFAULT_TTS_MODELS.elevenlabs;
      const parts: Uint8Array[] = [];
      for (let i = 0; i < turns.length; i++) {
        throwIfAborted(signal);
        onProgress?.(i, turns.length);
        const voiceId = voices[turns[i].speaker];
        const resp = await platform.fetch(
          `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`,
          {
            method: "POST",
            headers: {
              "xi-api-key": key,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              text: turns[i].text,
              model_id: model,
              voice_settings: { stability: 0.5, similarity_boost: 0.75 },
            }),
          }
        );
        if (!resp.ok)
          throw new Error(`ElevenLabs HTTP ${resp.status}: ${(await resp.text()).slice(0, 140)}`);
        parts.push(new Uint8Array(await resp.arrayBuffer()));
      }
      return { audio: `data:audio/mpeg;base64,${chunksToBase64(parts)}` };
    }
    default:
      return { audio: null, note: "Unknown TTS provider — check Settings → Audio voices." };
  }
}
