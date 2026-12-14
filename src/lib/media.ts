/**
 * Makes image and audio/video sources readable by the model. The chat model
 * only ever sees text, so at ingest time each media file is converted once:
 * images → a detailed description plus verbatim OCR (vision model), audio and
 * video → a transcript (speech-to-text). The result is stored in
 * `sources.text` and flows through retrieval like any other source text.
 *
 * Each job has its own "Runs on" choice (featureRoute.ts). On Automatic with a
 * cloud chat provider, whichever configured key can do the job is used, with
 * small fixed models known to support the modality (so a text-only chat model
 * never breaks ingestion). With a local chat model, Automatic means this
 * computer only: a local vision model reads images, and nothing is sent to a
 * cloud key that happens to be saved.
 */

import { platform } from "../platform";
import { compressRecording, type Recording, splitRecording, toTranscribeWav } from "./audioEncode";
import { isBlobRef, isMediaValue, mediaBlob } from "./blobs";
import { setSourceContent, setSourceText, sourceText, updateSource } from "./db";
import { localThinkingFields, stripThinking, type StreamUsage } from "./llm";
import { openRouterPrefs, routingError } from "./routing";
import { aiConfigNow, brewlmSession, openRouterApi, planHasAi, speaksOpenRouter } from "./brewlmAi";
import { cloudJobsWhileLocal, featureProviders, type MediaFeature, runsOn, staysLocal } from "./featureRoute";
import { encodeWav } from "./audioClips";
import { builtinModelReady, refreshWhisperStatus, transcribeBuiltin } from "./builtinWhisper";
import { localHeaders, normalizeBaseUrl, visionServer } from "./local";
import { loadOpenRouterCatalog } from "./modelLimits";
import { loadSettings } from "./settings";
import type { Provider, Settings, Source } from "./types";
import { recordUsage } from "./usage";
import { isRetryable, withRetry } from "./retry";
import { setSourceStatus, sourceStatus } from "./sourceStatus";
import { fetchYouTubeTranscript, isYouTubeUrl, YOUTUBE_PENDING } from "./youtube";

const VISION_MODELS: Record<Provider, string> = {
  brewlm: "", // the config's transcription model (visionModel), which reads images too
  openai: "gpt-4o-mini",
  openrouter: "google/gemini-2.5-flash",
  anthropic: "claude-haiku-4-5-20251001",
  local: "", // the user's pick: Settings → Local Models → Image reading
};
const OPENROUTER_AUDIO_MODEL = "google/gemini-2.5-flash";

/**
 * The model that reads an image on provider `p`. On OpenRouter, the chat
 * model reads it when OpenRouter lists it as taking images; otherwise (or
 * when the catalog can't be fetched) the fixed default does.
 */
export async function visionModel(s: Pick<Settings, "provider" | "model" | "localVisionModel">, p: Provider): Promise<string> {
  if (p === "local") return s.localVisionModel.trim();
  if (p === "brewlm") return aiConfigNow().roles.vision ?? aiConfigNow().roles.transcribe;
  if (p === "openrouter" && s.provider === "openrouter" && (await acceptsImages(s.model))) return s.model.trim();
  return VISION_MODELS[p];
}

/** Whether OpenRouter lists this model as taking images; false when unknown. */
async function acceptsImages(id: string): Promise<boolean> {
  if (!id.trim()) return false;
  const m = (await loadOpenRouterCatalog())?.find((x) => x.id === id.trim());
  return !!m?.architecture?.input_modalities?.includes("image");
}

/** Local vision models get a smaller picture: it fits small context windows and reads faster on a laptop. */
const LOCAL_IMAGE_SIDE = 1280;
/** Cap on what a local model writes about one image (it's the whole reply, so generous but bounded). */
const LOCAL_VISION_MAX_TOKENS = 2048;
const OPENAI_TRANSCRIBE_MODELS = ["gpt-4o-mini-transcribe", "whisper-1"];
/** What "Automatic" means in Settings → Transcription model, per provider. */
export const AUTO_TRANSCRIBE_MODEL: Partial<Record<Provider, string>> = {
  openai: OPENAI_TRANSCRIBE_MODELS[0],
  openrouter: OPENROUTER_AUDIO_MODEL,
};
/** OpenAI's transcription upload cap; OpenRouter requests are kept under it too. */
const MAX_TRANSCRIBE_BYTES = 25 * 1024 * 1024;
/** Long recordings are transcribed in pieces this long (~7 MB each once compressed). */
const CHUNK_SECONDS = 20 * 60;
/**
 * Longest description or transcript kept: the same as any other source
 * (extractors.ts MAX_SOURCE_CHARS), about 90 hours of speech, so a full-day
 * review course is kept whole rather than cut after its first few hours.
 */
const MAX_TEXT_CHARS = 5_000_000;
/** Pieces of one recording sent to a cloud service at once (the built-in model takes one at a time). */
const CLOUD_PIECES_AT_ONCE = 3;

const IMAGE_PROMPT = `You are preparing an image so a study assistant that cannot see it can answer any question about it.
1. "Text in image": transcribe ALL visible text verbatim (printed, handwritten, labels, captions, code), preserving structure — headings, lists, and tables as markdown. Write "none" if there is no text.
2. "Visual description": describe everything else in detail — diagrams (every node, arrow, and label), charts (type, axes, units, values, trends), equations (as LaTeX), photos, layout.
3. "Key points": 2-5 bullets on what the image conveys.
Only describe what is actually visible; don't speculate.`;

const TRANSCRIBE_PROMPT =
  "Transcribe this audio verbatim. Mark speaker changes when they are clear (Speaker 1:, Speaker 2:). Output only the transcript, no commentary.";

/** `content` of an audio source whose recording was dropped after transcription (Settings → keep recordings off). */
export const TRANSCRIPT_ONLY = "[recording not kept — transcript only]";

export interface MediaResult {
  text: string;
  /** Why the model can't read this file (shown to the user), when text is "". */
  warning?: string;
}

/* ---------------------------------- keys ---------------------------------- */

function keyFor(s: Settings, p: Provider): string {
  switch (p) {
    // BrewLM AI reads media for anyone whose plan includes it, whatever chat runs on.
    case "brewlm":
      return planHasAi() ? brewlmSession() : "";
    case "openai":
      return s.openaiKey || s.openaiTtsKey;
    case "openrouter":
      return s.openrouterKey || s.openrouterTtsKey;
    case "anthropic":
      return s.anthropicKey;
    case "local":
      return s.localKey;
  }
}

const hasKeyIn = (s: Settings) => (p: Provider) => p !== "local" && !!keyFor(s, p);

/**
 * Automatic transcription with a cloud chat model, on the desktop, once the
 * built-in speech model is downloaded: that model goes first. It's free
 * (a semester of lectures doesn't use up BrewLM AI or a key's credit) and the
 * recording never leaves this computer; the cloud is the backup.
 */
export function prefersBuiltinTranscription(s: Settings): boolean {
  return (
    platform.kind === "desktop" &&
    runsOn(s, "transcribe") === "auto" &&
    !staysLocal(s, "transcribe") &&
    s.localSttEngine === "builtin" &&
    builtinModelReady(s.builtinWhisperModel) === true
  );
}

/** Providers to try for a job, in order, per its "Runs on" choice ([] = nothing set up). */
export function mediaProviders(s: Settings, f: MediaFeature): Provider[] {
  const out = featureProviders(s, f, hasKeyIn(s));
  // Built-in transcription waits until its model is downloaded (unknown until the first check: try it).
  if (f === "transcribe" && out[0] === "local" && s.localSttEngine === "builtin" && builtinModelReady(s.builtinWhisperModel) === false)
    return [];
  if (f === "transcribe" && prefersBuiltinTranscription(s)) return ["local", ...out.filter((p) => p !== "local")];
  return out;
}

/** With a local chat model: the jobs that would still reach a cloud service (chat footer). */
export function cloudJobs(s: Settings): string[] {
  return cloudJobsWhileLocal(s, hasKeyIn(s));
}

function cap(text: string): string {
  const t = text.trim();
  return t.length > MAX_TEXT_CHARS ? t.slice(0, MAX_TEXT_CHARS) + "\n\n[Truncated]" : t;
}

async function failure(res: Response): Promise<Error> {
  let detail = "";
  try {
    detail = (await res.text()).slice(0, 300);
  } catch {
    /* ignore */
  }
  return new Error(`HTTP ${res.status}${detail ? ` — ${detail}` : ""}`);
}

/* --------------------------------- images --------------------------------- */

/**
 * Re-encode as a ≤1600px JPEG: every vision API accepts it (HEIC/TIFF/BMP/SVG
 * don't travel well), it stays far below per-image size caps, and it keeps
 * token cost down while leaving text legible for OCR.
 */
function toVisionJpeg(src: Blob | string, maxSide = 1600): Promise<string> {
  return new Promise((resolve, reject) => {
    const url = typeof src === "string" ? src : URL.createObjectURL(src);
    const img = new Image();
    const done = () => {
      if (typeof src !== "string") URL.revokeObjectURL(url);
    };
    img.onload = () => {
      done();
      const w = img.naturalWidth || 1024;
      const h = img.naturalHeight || 1024;
      const scale = Math.min(1, maxSide / Math.max(w, h));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(w * scale));
      canvas.height = Math.max(1, Math.round(h * scale));
      const ctx = canvas.getContext("2d");
      if (!ctx) return reject(new Error("Canvas is unavailable."));
      // White matte: transparent PNG/SVG regions would otherwise turn black.
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL("image/jpeg", 0.9));
    };
    img.onerror = () => {
      done();
      reject(new Error("this image format couldn't be decoded"));
    };
    img.src = url;
  });
}

/**
 * One image and one instruction to the local vision model's chat endpoint.
 * Many vision models now think first (Qwen3.5 and later, Gemma 4), which can
 * use up the whole reply on a page of text, so they're asked not to; a strict
 * server that doesn't know the fields for that is asked again without them.
 */
async function localVisionCall(s: Settings, jpeg: string, prompt: string): Promise<{ text: string; usage: StreamUsage }> {
  const { baseUrl: base, key } = visionServer(s);
  const model = s.localVisionModel.trim();
  if (!base) throw new Error("no local server address is set");
  if (!model) throw new Error("no local vision model is picked");
  const ask = async (extra: Record<string, unknown> | null): Promise<Response> => {
    try {
      return await platform.fetch(`${base}/chat/completions`, {
        method: "POST",
        headers: localHeaders(key),
        body: JSON.stringify({
          model,
          max_tokens: LOCAL_VISION_MAX_TOKENS,
          stream: false,
          ...extra,
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: prompt },
                { type: "image_url", image_url: { url: jpeg } },
              ],
            },
          ],
        }),
        connectTimeout: 10000,
      });
    } catch {
      throw new Error(`couldn't reach your local server at ${base}. Is it running?`);
    }
  };
  let res = await ask(localThinkingFields("off"));
  if (res.status === 400 || res.status === 422) res = await ask(null);
  if (!res.ok) {
    const err = await failure(res);
    throw new Error(`${err.message}. Check that “${model}” can read images`);
  }
  const json = await res.json();
  if (json?.error) throw new Error(`${json.error.message ?? json.error}. Check that “${model}” can read images`);
  const out = readCompletion(json);
  out.text = stripThinking(out.text);
  if (!out.text.trim() && json?.choices?.[0]?.finish_reason === "length")
    throw new Error(`“${model}” spent its whole reply thinking. Use a vision model that doesn't think first`);
  return out;
}

async function visionCall(s: Settings, p: Provider, model: string, jpeg: string, prompt = IMAGE_PROMPT): Promise<string> {
  const key = keyFor(s, p);
  let usage: StreamUsage = {};
  let text = "";
  if (p === "local") {
    const out = await localVisionCall(s, jpeg, prompt);
    text = out.text;
    usage = out.usage;
  } else if (p === "anthropic") {
    const res = await platform.fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
        "anthropic-dangerous-direct-browser-access": "true",
      },
      body: JSON.stringify({
        model,
        max_tokens: 4096,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "image",
                source: { type: "base64", media_type: "image/jpeg", data: jpeg.split(",")[1] },
              },
              { type: "text", text: prompt },
            ],
          },
        ],
      }),
      connectTimeout: 30000,
    });
    if (!res.ok) throw await failure(res);
    const json = await res.json();
    text = (json?.content ?? [])
      .filter((b: { type?: string }) => b?.type === "text")
      .map((b: { text?: string }) => b.text ?? "")
      .join("");
    usage = { input: json?.usage?.input_tokens, output: json?.usage?.output_tokens };
  } else {
    const json = await chatCompletion(p, key, model, [
      { type: "text", text: prompt },
      { type: "image_url", image_url: { url: jpeg } },
    ]);
    text = json.text;
    usage = json.usage;
  }
  void recordUsage("sources", p, model, usage);
  return text;
}

/** OpenAI-compatible, non-streaming, one multimodal user turn. */
async function chatCompletion(
  p: Provider,
  key: string,
  model: string,
  content: unknown[]
): Promise<{ text: string; usage: StreamUsage }> {
  const or = speaksOpenRouter(p) ? openRouterApi(p, key) : null;
  const url = or ? `${or.base}/chat/completions` : "https://api.openai.com/v1/chat/completions";
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${or?.key ?? key}`,
    ...or?.headers,
  };
  const body: Record<string, unknown> = { model, max_tokens: 8192, messages: [{ role: "user", content }] };
  if (p === "openrouter") {
    const prefs = await openRouterPrefs(model);
    if (prefs) body.provider = prefs;
  }
  const res = await platform.fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    connectTimeout: 30000,
  });
  if (!res.ok) {
    const err = await failure(res);
    throw p === "openrouter" ? new Error((await routingError(err.message, model)) || err.message) : err;
  }
  return readCompletion(await res.json());
}

/** Text and token counts from a non-streaming chat-completions reply. */
function readCompletion(json: any): { text: string; usage: StreamUsage } { // eslint-disable-line @typescript-eslint/no-explicit-any
  const msg = json?.choices?.[0]?.message?.content;
  const text = Array.isArray(msg)
    ? msg.map((part: { text?: string }) => part?.text ?? "").join("")
    : String(msg ?? "");
  return {
    text,
    usage: {
      input: json?.usage?.prompt_tokens,
      output: json?.usage?.completion_tokens,
      costUsd: typeof json?.usage?.cost === "number" ? json.usage.cost : undefined,
    },
  };
}

export interface DescribeOptions {
  /** Asks for something other than a full description (a scanned page's text, a figure). */
  prompt?: string;
  /** The text alone, without the "[Image contents, as read by …]" heading. */
  bare?: boolean;
  /** Longest side sent, in pixels (a full page needs more than a photo to stay legible). */
  maxSide?: number;
}

/**
 * Image (File or data URL) → description + OCR text. Never throws. Cloud
 * calls are retried through rate limits and dropped connections.
 */
export async function describeImage(src: Blob | string, settings?: Settings, opts: DescribeOptions = {}): Promise<MediaResult> {
  const s = settings ?? (await loadSettings());
  const providers = mediaProviders(s, "vision");
  if (providers.length === 0)
    return {
      text: "",
      warning: staysLocal(s, "vision")
        ? "pick a vision model in Settings → Local Models so it can be read on this computer — it will be described automatically before your next question. Nothing is sent to the cloud while you use a local model."
        : s.visionRunsOn !== "auto"
          ? "the provider chosen for image reading in Settings → Local Models has no key yet. Add one, or switch image reading back to Automatic."
          : "add an API key in Settings so the AI can read images — it will be described automatically before your next question.",
    };
  let jpeg: string;
  try {
    jpeg = await toVisionJpeg(src, providers[0] === "local" ? LOCAL_IMAGE_SIDE : opts.maxSide);
  } catch (e) {
    return { text: "", warning: e instanceof Error ? e.message : String(e) };
  }
  let lastErr = "";
  for (const p of providers) {
    try {
      const model = await visionModel(s, p);
      const text = cap(
        await withRetry(() => visionCall(s, p, model, jpeg, opts.prompt), { retryable: (e) => p !== "local" && isRetryable(e) })
      );
      if (text) return { text: opts.bare ? text : `[Image contents, as read by ${model}]\n\n${text}` };
    } catch (e) {
      lastErr = e instanceof Error ? e.message : String(e);
    }
  }
  return { text: "", warning: `couldn't analyze the image (${lastErr || "empty response"}).` };
}

/** A small picture of known text, drawn here, so the vision test needs no file. */
function testCardJpeg(code: string): string {
  const canvas = document.createElement("canvas");
  canvas.width = 480;
  canvas.height = 200;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas is unavailable.");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "#000";
  ctx.font = "bold 72px Helvetica, Arial, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(code, canvas.width / 2, canvas.height / 2);
  return canvas.toDataURL("image/jpeg", 0.92);
}

export type VisionTest = { ok: true; seconds: number } | { ok: false; message: string };

/**
 * Settings → Local Models → Test: shows the local vision model a picture of a
 * random number and checks it reads the number back.
 */
export async function testLocalVision(s: Settings): Promise<VisionTest> {
  const code = String(Math.floor(100 + Math.random() * 900));
  const started = Date.now();
  try {
    const { text } = await localVisionCall(
      s,
      testCardJpeg(code),
      "What number is written in this image? Reply with the number only."
    );
    if (text.replace(/\D/g, "").includes(code)) return { ok: true, seconds: Math.round((Date.now() - started) / 1000) };
    return {
      ok: false,
      message: text.trim()
        ? `It answered “${text.trim().slice(0, 80)}” instead of ${code}, so it probably can't read images. Try a vision model such as qwen3-vl, gemma3 or llava.`
        : "It sent back an empty answer, so it probably can't read images. Try a vision model such as qwen3-vl, gemma3 or llava.",
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, message: msg.charAt(0).toUpperCase() + msg.slice(1) + "." };
  }
}

/* ------------------------------ audio / video ------------------------------ */

function extOf(name: string, mime: string): string {
  const fromName = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
  if (fromName) return fromName;
  const sub = mime.split("/")[1]?.split(";")[0] ?? "mp3";
  return sub === "mpeg" ? "mp3" : sub === "x-m4a" || sub === "mp4" ? "m4a" : sub;
}

/** The user's pick first (if any), then the automatic models — a retired or failing pick never blocks transcription. */
function withPick(pick: string | undefined, auto: string[]): string[] {
  const p = pick?.trim();
  return p ? [p, ...auto.filter((m) => m !== p)] : auto;
}

async function openAiTranscribe(key: string, blob: Blob, filename: string, pick?: string): Promise<string> {
  let lastErr: Error | null = null;
  // gpt-4o-mini-transcribe is cheaper and more accurate but caps duration;
  // whisper-1 takes anything under the byte limit.
  for (const model of withPick(pick, OPENAI_TRANSCRIBE_MODELS)) {
    const form = new FormData();
    form.append("file", blob, filename);
    form.append("model", model);
    form.append("response_format", "json");
    const res = await platform.fetch("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}` },
      body: form,
      connectTimeout: 30000,
    });
    if (!res.ok) {
      lastErr = await failure(res);
      if (res.status === 401) break;
      continue;
    }
    const json = await res.json();
    void recordUsage("sources", "openai", model, {
      input: json?.usage?.input_tokens,
      output: json?.usage?.output_tokens,
    });
    return String(json?.text ?? "");
  }
  throw lastErr ?? new Error("transcription failed");
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

/** Built-in whisper.cpp: the piece as 16 kHz WAV, the one format the bundled program reads here. */
async function builtinTranscribe(s: Settings, blob: Blob): Promise<string> {
  const wav = await toTranscribeWav(blob);
  if (!wav) throw new Error("this recording couldn't be converted for built-in transcription on this computer");
  const text = await transcribeBuiltin(wav, s.builtinWhisperModel);
  void recordUsage("sources", "local", `whisper ${s.builtinWhisperModel}`, {});
  // whisper marks silence and music in brackets; they aren't speech.
  return text.replace(/\[(BLANK_AUDIO|MUSIC|NO SPEECH|SILENCE)\]/gi, "").trim();
}

/** What a local transcription request names when no model is picked: most servers map it to their default. */
export const LOCAL_STT_DEFAULT_MODEL = "whisper-1";

/**
 * One piece of audio to the local server's OpenAI-compatible
 * /audio/transcriptions, as 16 kHz WAV when this platform can convert it.
 */
async function localTranscribe(s: Settings, blob: Blob, filename: string): Promise<string> {
  const base = normalizeBaseUrl(s.localSttBaseUrl);
  if (!base) throw new Error("no local transcription server is set");
  const model = s.localSttModel.trim() || LOCAL_STT_DEFAULT_MODEL;
  const wav = await toTranscribeWav(blob);
  const form = new FormData();
  if (wav) form.append("file", new Blob([wav], { type: "audio/wav" }), filename.replace(/\.[a-z0-9]+$/i, "") + ".wav");
  else form.append("file", blob, filename);
  form.append("model", model);
  form.append("response_format", "json");
  let res: Response;
  try {
    res = await platform.fetch(`${base}/audio/transcriptions`, {
      method: "POST",
      headers: s.localSttKey ? { Authorization: `Bearer ${s.localSttKey}` } : {},
      body: form,
      connectTimeout: 10000,
    });
  } catch {
    throw new Error(`couldn't reach your local transcription server at ${base}. Is it running?`);
  }
  if (!res.ok) {
    const err = await failure(res);
    if (res.status === 404 && !/model/i.test(err.message))
      throw new Error(`${base}/audio/transcriptions wasn't found. Check the address in Settings → Local Models (whisper.cpp needs --inference-path /v1/audio/transcriptions)`);
    throw new Error(`${err.message}${/model/i.test(err.message) ? `. Check that “${model}” is on your transcription server` : ""}`);
  }
  // Most servers answer {"text": …}; whisper.cpp may send plain text.
  const raw = await res.text();
  let text = raw;
  try {
    const json = JSON.parse(raw);
    text = typeof json?.text === "string" ? json.text : raw;
  } catch {
    /* plain text */
  }
  void recordUsage("sources", "local", model, {});
  return text;
}

/**
 * Settings → Local Models → Test: a second of silence to the transcription
 * server, which proves the address, model and file format all work.
 */
export async function testLocalTranscription(s: Settings): Promise<VisionTest> {
  const started = Date.now();
  try {
    const silence = encodeWav(new Float32Array(16_000), 16_000);
    await localTranscribe(s, new Blob([silence], { type: "audio/wav" }), "test.wav");
    return { ok: true, seconds: Math.round((Date.now() - started) / 1000) };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, message: msg.charAt(0).toUpperCase() + msg.slice(1) + "." };
  }
}

/** One transcription request: bytes in, transcript out (throws on failure). */
async function transcribeOnce(s: Settings, p: Provider, blob: Blob, filename: string, ext: string): Promise<string> {
  const pick = s.transcribeModels?.[p];
  if (p === "local") return s.localSttEngine === "builtin" ? builtinTranscribe(s, blob) : localTranscribe(s, blob, filename);
  if (p === "openai") return openAiTranscribe(keyFor(s, p), blob, filename, pick);
  const data = bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
  const stt = p === "brewlm" ? aiConfigNow().roles.stt : undefined;
  if (stt?.model) return speechToText(p, keyFor(s, p), stt.model, data, ext);
  let lastErr: unknown = null;
  const models = p === "brewlm" ? [aiConfigNow().roles.transcribe] : withPick(pick, [OPENROUTER_AUDIO_MODEL]);
  for (const model of models) {
    try {
      const out = await chatCompletion(p, keyFor(s, p), model, [
        { type: "text", text: TRANSCRIBE_PROMPT },
        { type: "input_audio", input_audio: { data, format: ext } },
      ]);
      void recordUsage("sources", p, model, out.usage);
      return out.text;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

/** A Whisper segment in a verbose_json reply (the fields vary by provider). */
interface SttSegment {
  text?: string;
  start?: number;
  end?: number;
  no_speech_prob?: number;
  avg_logprob?: number;
}

/** A pause this long between segments starts a new paragraph. */
const PARAGRAPH_PAUSE_SECONDS = 2;

/**
 * Whisper's segments as paragraphs, split at pauses (its plain `text` is one
 * long line). Segments Whisper itself would call silence are dropped: on quiet
 * stretches it tends to invent lines like "Thank you for watching."
 */
export function sttParagraphs(json: { text?: unknown; segments?: unknown }): string {
  const segments = Array.isArray(json.segments) ? (json.segments as SttSegment[]) : [];
  if (!segments.length) return String(json.text ?? "").trim();
  const paragraphs: string[][] = [];
  let lastEnd: number | null = null;
  for (const seg of segments) {
    const text = String(seg.text ?? "").trim();
    if (!text) continue;
    if ((seg.no_speech_prob ?? 0) > 0.6 && (seg.avg_logprob ?? 0) < -1) continue;
    const pause = lastEnd !== null && typeof seg.start === "number" ? seg.start - lastEnd : 0;
    if (!paragraphs.length || pause >= PARAGRAPH_PAUSE_SECONDS) paragraphs.push([]);
    paragraphs[paragraphs.length - 1].push(text);
    if (typeof seg.end === "number") lastEnd = seg.end;
  }
  return paragraphs.map((words) => words.join(" ")).join("\n\n");
}

/** A speech-to-text model (Whisper and the like) on OpenRouter's /audio/transcriptions: base64 audio in, text out. */
async function speechToText(p: Provider, key: string, model: string, data: string, format: string): Promise<string> {
  const or = openRouterApi(p, key);
  const res = await platform.fetch(`${or.base}/audio/transcriptions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${or.key}`, ...or.headers },
    body: JSON.stringify({ model, input_audio: { data, format }, response_format: "verbose_json", timestamp_granularities: ["segment"] }),
    connectTimeout: 30000,
  });
  if (!res.ok) throw await failure(res);
  const json = await res.json();
  void recordUsage("sources", p, model, { costUsd: typeof json?.usage?.cost === "number" ? json.usage.cost : undefined });
  return sttParagraphs(json ?? {});
}

/** Providers that can transcribe with the configured keys, in the order they're tried. */
export function transcribeProviders(s: Settings): Provider[] {
  return mediaProviders(s, "transcribe");
}

/**
 * Whether OpenRouter lists this model as taking audio: true/false, or null
 * when it can't tell (OpenAI, catalog unavailable). Settings uses it to flag
 * a typed id that can't transcribe.
 */
export async function acceptsAudio(p: Provider, id: string): Promise<boolean | null> {
  if (p !== "openrouter" || !id.trim()) return null;
  const catalog = await loadOpenRouterCatalog();
  if (!catalog) return null;
  const m = catalog.find((x) => x.id === id.trim());
  return !!m?.architecture?.input_modalities?.includes("audio");
}

function clock(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return h ? `${h}:${String(m).padStart(2, "0")}:00` : `${m}:00`;
}

/**
 * Pieces of recordings already transcribed by an attempt that failed on
 * another piece, by recording and piece: the retry sends only what's
 * missing. Bounded; transcripts are small next to the audio.
 */
const finishedPieces = new Map<string, string>();
const FINISHED_PIECES_KEPT = 600;

function keepPiece(key: string, text: string) {
  finishedPieces.set(key, text);
  for (const old of finishedPieces.keys()) {
    if (finishedPieces.size <= FINISHED_PIECES_KEPT) break;
    finishedPieces.delete(old);
  }
}

export interface TranscribeOptions {
  /** Names the recording across attempts (its source id), so finished pieces are kept for a retry. */
  key?: string;
  /** What's happening, for the Sources list: a label and the share done (0–1) when known. */
  onProgress?: (label: string, progress?: number) => void;
}

/**
 * Audio/video (File or data URL) → transcript. Never throws.
 *
 * The soundtrack is first compressed to mono speech audio (audioEncode.ts),
 * which drops any video and brings a 50-minute recording from ~100 MB to
 * ~18 MB; that copy is returned as `recording` for the caller to keep. Long
 * recordings are transcribed in CHUNK_SECONDS pieces, which keeps each upload
 * small, within gpt-4o-mini-transcribe's duration cap, and within the
 * OpenRouter model's output limit. Cloud pieces go a few at a time; each is
 * retried through rate limits and dropped connections, and pieces finished
 * before a failure are kept for the next attempt.
 */
export async function transcribeAudio(
  src: Blob | string,
  filename: string,
  settings?: Settings,
  opts: TranscribeOptions = {}
): Promise<MediaResult & { recording?: Recording }> {
  const s = settings ?? (await loadSettings());
  const blob = typeof src === "string" ? await (await fetch(src)).blob() : src;
  opts.onProgress?.("Preparing audio");
  const recording = (await compressRecording(blob).catch(() => null)) ?? undefined;
  const base = filename.replace(/\.[a-z0-9]+$/i, "") || "recording";
  if (!recording && blob.size > MAX_TRANSCRIBE_BYTES)
    return {
      text: "",
      warning: `too large to transcribe (${(blob.size / 1024 / 1024).toFixed(1)} MB; the limit is 25 MB) and its audio couldn't be extracted on this device — convert it to MP3 or M4A, then re-add.`,
    };
  // Whether the built-in model is on disk decides where this runs (and whether it can).
  if (s.localSttEngine === "builtin" && platform.kind === "desktop") await refreshWhisperStatus();
  const providers = transcribeProviders(s);
  if (providers.length === 0)
    return {
      text: "",
      recording,
      warning: staysLocal(s, "transcribe")
        ? s.localSttEngine === "builtin"
          ? "download the built-in speech model in Settings → Local Models so it can be transcribed on this computer — it will be transcribed automatically before your next question. Nothing is sent to the cloud while you use a local model."
          : "set up a transcription server in Settings → Local Models so it can be transcribed on this computer — it will be transcribed automatically before your next question. Nothing is sent to the cloud while you use a local model."
        : s.transcribeRunsOn !== "auto"
          ? "the provider chosen for transcription in Settings → Local Models has no key yet. Add one, or switch transcription back to Automatic."
          : "transcribing audio needs an OpenAI or OpenRouter key (Anthropic models can't hear audio), or the built-in speech model in Settings → Local Models. Add one and it will be transcribed automatically before your next question.",
    };
  let pieces: Blob[];
  let ext: string;
  let name: string;
  if (recording) {
    try {
      pieces = (await splitRecording(recording, CHUNK_SECONDS)).map((b) => new Blob([b], { type: "audio/mp4" }));
    } catch (e) {
      return { text: "", recording, warning: `couldn't prepare it for transcription (${e instanceof Error ? e.message : String(e)}).` };
    }
    ext = "m4a";
    name = `${base}.m4a`;
  } else {
    pieces = [blob];
    ext = extOf(filename, blob.type);
    name = filename.includes(".") ? filename : `${filename}.${ext}`;
  }
  const n = pieces.length;
  const pieceKey = (i: number) => `${opts.key ?? `${filename}:${recording?.bytes.length ?? blob.size}`}#${n}#${i}`;
  const progress = (done: number) =>
    opts.onProgress?.(n > 1 ? `Transcribing · part ${Math.min(done + 1, n)} of ${n}` : "Transcribing", n > 1 ? done / n : undefined);

  /** One piece's transcript ("" = no speech), or the reason it couldn't be read. */
  const transcribePiece = async (i: number): Promise<{ text: string } | { error: string }> => {
    const kept = finishedPieces.get(pieceKey(i));
    if (kept !== undefined) return { text: kept };
    let lastErr = "";
    for (const p of providers) {
      try {
        // The built-in model fails the same way twice; a cloud service often doesn't.
        const text = (
          await withRetry(() => transcribeOnce(s, p, pieces[i], name, ext), { retryable: (e) => p !== "local" && isRetryable(e) })
        ).trim();
        if (text) {
          keepPiece(pieceKey(i), text);
          return { text };
        }
        lastErr = "no speech detected";
      } catch (e) {
        lastErr = e instanceof Error ? e.message : String(e);
      }
    }
    return lastErr === "no speech detected" ? { text: "" } : { error: lastErr };
  };

  const results = new Array<{ text: string } | { error: string }>(n);
  let next = 0;
  let done = 0;
  progress(0);
  const lanes = providers[0] === "local" ? 1 : Math.min(CLOUD_PIECES_AT_ONCE, n);
  await Promise.all(
    Array.from({ length: lanes }, async () => {
      while (next < n) {
        const i = next++;
        results[i] = await transcribePiece(i);
        progress(++done);
      }
    })
  );
  // A partial transcript would read as the whole recording; fail it and retry later instead (finished pieces are kept).
  const failed = results.findIndex((r) => "error" in r);
  if (failed >= 0) {
    const why = (results[failed] as { error: string }).error;
    const parts = results.filter((r) => "error" in r).length;
    return {
      text: "",
      recording,
      warning:
        n > 1
          ? `couldn't transcribe ${parts === 1 ? `part ${failed + 1}` : `${parts} parts`} of ${n} (${why}). The other parts are kept, so a retry only redoes ${parts === 1 ? "that one" : "those"}.`
          : `couldn't transcribe it (${why}).`,
    };
  }
  for (let i = 0; i < n; i++) finishedPieces.delete(pieceKey(i));
  const parts = results.map((r, i) => ((r as { text: string }).text ? (n > 1 ? `[${clock(i * CHUNK_SECONDS)}]\n${(r as { text: string }).text}` : (r as { text: string }).text) : "")).filter(Boolean);
  const text = cap(parts.join("\n\n"));
  return text ? { text: `[Transcript]\n\n${text}`, recording } : { text: "", recording, warning: "couldn't transcribe it (no speech detected)." };
}

/* --------------------------------- backfill -------------------------------- */

/** One attempt per source per app session — a failing key never storms. */
const attempted = new Set<string>();

/**
 * Before retrieval: give unreadable sources their text. Covers media added
 * before this existed, media added while no suitable key was configured, and
 * YouTube links queued from the phone. Mutates the passed Source objects so
 * the caller's current prompt already sees the new text.
 */
export async function ensureMediaText(sources: Source[], settings?: Settings): Promise<void> {
  const pending = sources.filter(
    (s) =>
      !attempted.has(s.id) &&
      // Being added or transcribed in the background right now: that run finishes it.
      sourceStatus(s.id)?.kind !== "working" &&
      (((s.type === "image" || s.type === "audio") &&
        !sourceText(s) &&
        isMediaValue(s.content)) ||
        (s.type === "link" && s.content === YOUTUBE_PENDING && isYouTubeUrl(s.mime ?? "")))
  );
  if (pending.length === 0) return;
  const st = settings ?? (await loadSettings());
  // Know whether the built-in model is on disk before deciding what can be read now.
  if (st.localSttEngine === "builtin" && pending.some((p) => p.type === "audio")) await refreshWhisperStatus();
  for (const src of pending) {
    // Nothing set up to read it yet: try again once something is, without a restart.
    if (src.type !== "link" && mediaProviders(st, src.type === "image" ? "vision" : "transcribe").length === 0) continue;
    attempted.add(src.id);
    try {
      if (src.type === "link") {
        const { title, text } = await fetchYouTubeTranscript(src.mime ?? "");
        await updateSource(src.id, title, text);
        src.title = title;
        src.content = text;
        continue;
      }
      if (src.type === "audio") {
        await transcribeSource(src, st);
        continue;
      }
      const media = isBlobRef(src.content) ? await mediaBlob(src.content) : src.content;
      const r = await describeImage(media, st);
      if (!r.text) continue;
      await setSourceText(src.id, r.text);
      src.text = r.text;
    } catch (e) {
      console.warn("media: couldn't extract", src.title, e);
    }
  }
}

/** "Couldn't…" from "couldn't…" (warnings are written to follow "added, but…"). */
const sentence = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

/**
 * Transcribe an audio source whose recording is stored, and save the
 * transcript (dropping the recording when the user keeps transcripts only).
 * The Sources list sees each step and, on failure, why — with a Retry that
 * redoes only the pieces that failed. Mutates `src` so a caller's prompt sees
 * the text. Returns whether a transcript was saved. Never throws.
 */
export async function transcribeSource(src: Source, settings?: Settings): Promise<boolean> {
  const st = settings ?? (await loadSettings());
  const working = (label: string, progress?: number) => setSourceStatus(src.id, { kind: "working", label, progress });
  working("Preparing audio");
  try {
    const media = isBlobRef(src.content) ? await mediaBlob(src.content) : src.content;
    const r = await transcribeAudio(media, src.title, st, { key: src.id, onProgress: working });
    if (!r.text) {
      setSourceStatus(src.id, { kind: "failed", message: sentence(r.warning ?? "couldn't transcribe it."), retry: "transcribe" });
      return false;
    }
    await setSourceText(src.id, r.text);
    src.text = r.text;
    // Kept only so this could be retried; the user asked for transcripts alone.
    if (!st.keepRecordings) {
      await setSourceContent(src.id, TRANSCRIPT_ONLY);
      src.content = TRANSCRIPT_ONLY;
    }
    setSourceStatus(src.id, null);
    return true;
  } catch (e) {
    console.warn("media: couldn't transcribe", src.title, e);
    setSourceStatus(src.id, {
      kind: "failed",
      message: `Couldn't transcribe it (${e instanceof Error ? e.message : String(e)}).`,
      retry: "transcribe",
    });
    return false;
  }
}
