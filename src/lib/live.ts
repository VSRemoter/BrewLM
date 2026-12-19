/**
 * Studio "Live": talk with an AI about the notebook, by voice, in real time
 * (full duplex: it hears while it speaks). Nothing is saved: no output, no
 * file, no transcript once the panel closes.
 *
 * The model is GPT-Live 1 through OpenRouter's realtime alpha. The socket is
 * opened by the app's Rust side (src-tauri/src/live.rs), because a WebView
 * can't put the API key on a WebSocket; this file speaks GPT-Live's own
 * protocol over it:
 *
 *   → session.start            model, instructions (the notebook), voice
 *   ← session.started          then the microphone starts streaming
 *   → session.input_audio.append   base64 PCM16 mono 24 kHz, ~100 ms at a time
 *   ← session.output_audio.delta   the same format, played as it arrives
 *   ← session.input_transcript.delta / session.output_transcript.delta
 *   ← session.usage.updated    seconds so far (billed by the minute)
 *   → session.close  ← session.closed
 *
 * GPT-Live sends no "user started talking" event, so when the user's words
 * show up while the reply is still playing and no new reply audio follows,
 * the audio already queued is dropped (see BARGE_IN_GRACE_MS).
 */
import { Channel, invoke } from "@tauri-apps/api/core";
import { platform } from "../platform";
import type { ContextBudget } from "./local";
import { livePerMinute } from "./liveConfig";
import { quickSystemPrompt } from "./studioGrounding";
import type { Settings, Source } from "./types";

/** GPT-Live's audio, both ways: 16-bit little-endian mono PCM. */
export const LIVE_RATE = 24_000;
/** Microphone audio is sent in pieces this long. */
const SEND_MS = 100;
/** OpenRouter ends every realtime session at 30 minutes. */
export const LIVE_MAX_SECONDS = 30 * 60;
/**
 * After the user's words arrive mid-reply, wait this long for more reply
 * audio; none means the model stopped to listen, so the queued rest is cut.
 */
const BARGE_IN_GRACE_MS = 350;
/** Fragments from one speaker closer than this (session time) stay one line. */
const SAME_LINE_MS = 1500;

/**
 * What the notebook part of the instructions may take. GPT-Live accepts up to
 * 16,384 tokens of instructions, fixed for the whole session.
 */
const LIVE_BUDGET: ContextBudget = {
  sources: 32_000,
  perSource: 16_000,
  constitution: 4_000,
  mentions: 0,
  history: 0,
  condenseGroup: 32_000,
  maxOutput: 1024,
};
/** Hard stop on the whole instructions, under the 16,384-token cap. */
const MAX_INSTRUCTION_CHARS = 44_000;

const LIVE_ROLE = {
  persona:
    "You are BrewLM Live, a warm, sharp study partner talking with the user out loud about the sources in their notebook.",
  rules: [
    "- Everything you say is heard, not read: speak naturally, a few sentences at a time, then let the user talk. No lists, headings, markdown, links or citation numbers.",
    "- Answer from the user's sources below. When something isn't in them, say so, and flag anything else as general knowledge.",
    "- Say math and symbols as words (\"x squared\", \"the square root of d\").",
    "- When asked to quiz or drill the user, ask one question at a time, wait for the answer, then say whether it was right and why.",
    "- If the user interrupts, stop and follow them.",
    "- Speak the language the user speaks.",
  ].join("\n"),
};

/* ---------------------------------- setup --------------------------------- */

/** The OpenRouter key Live uses: the main one, else the voices' own. */
export function liveKey(s: Settings): string {
  return (s.openrouterKey || s.openrouterTtsKey).trim();
}

/** Why Live can't start here, or null when it can. */
export function liveUnavailable(s: Settings): string | null {
  if (platform.kind !== "desktop") return "Live runs in the BrewLM desktop app.";
  if (!navigator.mediaDevices?.getUserMedia) return "This device has no microphone access.";
  if (!liveKey(s))
    return "Live talks to OpenRouter's real-time voice models, so it needs an OpenRouter API key. Add one under Settings → AI Model (or Settings → Audio).";
  return null;
}

/**
 * The session's instructions: how to talk, and the notebook to talk about.
 * No AI call first (the user is waiting to talk): a big notebook gets its
 * already-written notes, else passages from all through each source.
 */
export async function liveInstructions(sources: Source[]): Promise<string> {
  const text = await quickSystemPrompt(sources, { budget: LIVE_BUDGET, role: LIVE_ROLE });
  return capInstructions(text);
}

/** Keep the instructions under GPT-Live's token cap (scripts like Chinese or Arabic take more tokens a character). */
export function capInstructions(text: string): string {
  const sample = text.slice(0, 20_000);
  const wide = sample.length ? (sample.match(/[^\x00-\x7f]/g)?.length ?? 0) / sample.length : 0;
  const cap = wide > 0.3 ? Math.floor(MAX_INSTRUCTION_CHARS / 3) : MAX_INSTRUCTION_CHARS;
  return text.length > cap ? text.slice(0, cap) : text;
}

/* ---------------------------------- audio --------------------------------- */

/** Linear resampler that carries its position across pieces, so the joins are seamless. */
export class Resampler {
  /** Where the next output sample falls, in input samples from the start of the next piece (-1…0 = between the last piece's end and it). */
  private pos = 0;
  private last = 0;
  constructor(private readonly from: number, private readonly to: number) {}

  /** `input` at the source rate → samples at the target rate. */
  push(input: Float32Array): Float32Array {
    if (this.from === this.to) return input.slice();
    const n = input.length;
    if (n === 0) return new Float32Array(0);
    const step = this.from / this.to;
    const out: number[] = [];
    while (this.pos <= n - 1) {
      const i = Math.floor(this.pos);
      const frac = this.pos - i;
      const a = i < 0 ? this.last : input[i];
      const b = i + 1 < n ? input[i + 1] : a;
      out.push(a + (b - a) * frac);
      this.pos += step;
    }
    this.pos -= n;
    this.last = input[n - 1];
    return Float32Array.from(out);
  }
}

/** Float samples (-1…1) → PCM16 little-endian bytes. */
export function floatToPcm16(samples: Float32Array): Uint8Array {
  const out = new Uint8Array(samples.length * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true);
  }
  return out;
}

/** PCM16 little-endian bytes → float samples. */
export function pcm16ToFloat(bytes: Uint8Array): Float32Array {
  const n = bytes.length >> 1;
  const view = new DataView(bytes.buffer, bytes.byteOffset, n * 2);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = view.getInt16(i * 2, true) / 0x8000;
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function base64ToBytes(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/* -------------------------------- transcript ------------------------------- */

export type LiveSpeaker = "you" | "ai";
export interface LiveLine {
  who: LiveSpeaker;
  text: string;
}

/**
 * Builds the on-screen transcript from GPT-Live's fragments, which carry no
 * turn boundaries and can interleave when both talk at once: a fragment joins
 * its speaker's last line when that line is still the newest, or was added to
 * moments ago.
 */
export class TranscriptBuilder {
  lines: LiveLine[] = [];
  private lastIndex: Partial<Record<LiveSpeaker, number>> = {};
  private lastMs: Partial<Record<LiveSpeaker, number>> = {};

  add(who: LiveSpeaker, delta: string, startMs?: number): void {
    if (!delta) return;
    const idx = this.lastIndex[who];
    const prevMs = this.lastMs[who];
    const recent = startMs !== undefined && prevMs !== undefined && startMs - prevMs < SAME_LINE_MS;
    if (idx !== undefined && (idx === this.lines.length - 1 || recent)) {
      this.lines[idx] = { who, text: this.lines[idx].text + delta };
    } else {
      this.lines.push({ who, text: delta.trimStart() });
      this.lastIndex[who] = this.lines.length - 1;
    }
    if (startMs !== undefined) this.lastMs[who] = startMs;
  }
}

/* --------------------------------- session -------------------------------- */

export type LiveStatus = "connecting" | "live" | "ending" | "ended";

export interface LiveState {
  status: LiveStatus;
  /** The model is speaking (its audio is playing). */
  speaking: boolean;
  muted: boolean;
  lines: LiveLine[];
  /** Seconds billed so far (the server's count when it has sent one). */
  seconds: number;
  /** Microphone and reply loudness, 0–1, for the visual. */
  micLevel: number;
  aiLevel: number;
  /** Something went wrong (the session may have ended because of it). */
  error: string | null;
  /** Why it ended, in plain words, when the user didn't end it. */
  endNote: string | null;
}

interface Opts {
  settings: Settings;
  instructions: string;
  onChange: (s: LiveState) => void;
}

type ServerEvent = {
  type: string;
  delta?: string;
  start_ms?: number;
  usage?: { seconds?: number };
  reason?: string;
  error?: { message?: string; code?: string };
  delegation?: { id?: string; target?: string };
};

type RelayEvent = { type: "open" } | { type: "message"; text: string } | { type: "closed"; code: number; reason: string };

/** Plain words for why the server ended a session. */
export function endReason(reason: string): string | null {
  switch (reason) {
    case "":
    case "close_requested":
    case "client_closed":
      return null;
    case "expired":
    case "max_session_duration":
      return "Live sessions last up to 30 minutes. Start a new one to keep going.";
    case "idle_timeout":
      return "The session ended after 5 minutes of silence.";
    case "budget_exhausted":
      return "Your OpenRouter credit ran out.";
    case "content":
      return "The model ended the session (content policy).";
    case "rate_limited":
      return "OpenRouter's rate limit ended the session.";
    case "access_revoked":
      return "The OpenRouter key stopped working.";
    case "remote_hangup":
    case "provider_closed":
      return "The voice service ended the session.";
    default:
      return `The connection ended (${reason}).`;
  }
}

export class LiveSession {
  private id: number | null = null;
  private started = false;
  private closed = false;
  private state: LiveState = {
    status: "connecting",
    speaking: false,
    muted: false,
    lines: [],
    seconds: 0,
    micLevel: 0,
    aiLevel: 0,
    error: null,
    endNote: null,
  };
  private transcript = new TranscriptBuilder();
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private proc: ScriptProcessorNode | null = null;
  private outGain: GainNode | null = null;
  private outMeter: AnalyserNode | null = null;
  private resampler: Resampler | null = null;
  private pending: Float32Array[] = [];
  private pendingLen = 0;
  private playHead = 0;
  private playing = new Set<AudioBufferSourceNode>();
  private lastOutputAt = 0;
  private bargeTimer: ReturnType<typeof setTimeout> | null = null;
  private startedAt = 0;
  private tick: ReturnType<typeof setInterval> | null = null;
  private closedWaiter: (() => void) | null = null;

  constructor(private readonly opts: Opts) {}

  get snapshot(): LiveState {
    return this.state;
  }

  private set(patch: Partial<LiveState>) {
    this.state = { ...this.state, ...patch };
    this.opts.onChange(this.state);
  }

  /** Microphone first (so a refusal costs nothing), then the socket. */
  async start(): Promise<void> {
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        // A conversation: cancel the reply's echo so the model doesn't hear itself.
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
    } catch (e) {
      const name = (e as DOMException)?.name;
      return this.fail(
        name === "NotAllowedError" || name === "SecurityError"
          ? "BrewLM isn't allowed to use the microphone. Allow it in System Settings → Privacy & Security → Microphone, then try again."
          : name === "NotFoundError"
            ? "No microphone was found."
            : `Couldn't start the microphone (${(e as Error)?.message ?? e}).`
      );
    }
    if (this.closed) return this.teardown();
    this.setupAudio();

    const channel = new Channel<RelayEvent>();
    channel.onmessage = (ev) => this.onRelay(ev);
    try {
      this.id = await invoke<number>("live_open", { model: this.opts.settings.liveModel, key: liveKey(this.opts.settings), onEvent: channel });
    } catch (e) {
      return this.fail(e instanceof Error ? e.message : String(e));
    }
    if (this.closed) void invoke("live_close", { id: this.id });
  }

  private setupAudio() {
    const ctx = new AudioContext();
    this.ctx = ctx;
    void ctx.resume();
    this.resampler = new Resampler(ctx.sampleRate, LIVE_RATE);
    const src = ctx.createMediaStreamSource(this.stream!);
    // ScriptProcessor: no worklet module to load (the page's CSP), and
    // WebKit runs it reliably; ~43 ms pieces at 48 kHz.
    const proc = ctx.createScriptProcessor(2048, 1, 1);
    this.proc = proc;
    const silent = ctx.createGain();
    silent.gain.value = 0;
    src.connect(proc);
    proc.connect(silent);
    silent.connect(ctx.destination); // WebKit only runs a processor that reaches the output
    proc.onaudioprocess = (e) => this.onMic(e.inputBuffer.getChannelData(0));

    this.outGain = ctx.createGain();
    this.outMeter = ctx.createAnalyser();
    this.outMeter.fftSize = 512;
    this.outGain.connect(this.outMeter);
    this.outGain.connect(ctx.destination);
  }

  private onMic(input: Float32Array) {
    let sum = 0;
    for (let i = 0; i < input.length; i++) sum += input[i] * input[i];
    const micLevel = Math.min(1, Math.sqrt(sum / Math.max(1, input.length)) * 4);
    const aiLevel = this.meter();
    const speaking = this.ctx ? this.playHead > this.ctx.currentTime : false;
    if (Math.abs(micLevel - this.state.micLevel) > 0.02 || Math.abs(aiLevel - this.state.aiLevel) > 0.02 || speaking !== this.state.speaking)
      this.set({ micLevel: this.state.muted ? 0 : micLevel, aiLevel, speaking });
    if (!this.started || this.state.muted || this.id === null) return;
    const piece = this.resampler!.push(input);
    this.pending.push(piece);
    this.pendingLen += piece.length;
    if (this.pendingLen < (LIVE_RATE * SEND_MS) / 1000) return;
    const all = new Float32Array(this.pendingLen);
    let o = 0;
    for (const p of this.pending) {
      all.set(p, o);
      o += p.length;
    }
    this.pending = [];
    this.pendingLen = 0;
    this.send({ type: "session.input_audio.append", audio: bytesToBase64(floatToPcm16(all)) });
  }

  private meter(): number {
    if (!this.outMeter) return 0;
    const buf = new Float32Array(this.outMeter.fftSize);
    this.outMeter.getFloatTimeDomainData(buf);
    let sum = 0;
    for (const v of buf) sum += v * v;
    return Math.min(1, Math.sqrt(sum / buf.length) * 4);
  }

  private send(ev: Record<string, unknown>) {
    if (this.id === null) return;
    invoke("live_send", { id: this.id, text: JSON.stringify(ev) }).catch(() => {});
  }

  private onRelay(ev: RelayEvent) {
    if (ev.type === "open") {
      this.send({
        type: "session.start",
        session: {
          model: this.opts.settings.liveModel,
          instructions: this.opts.instructions,
          audio: { output: { voice: this.opts.settings.liveVoice } },
        },
      });
      return;
    }
    if (ev.type === "closed") {
      this.closedWaiter?.();
      if (this.state.status !== "ended") {
        const note = this.state.status === "ending" ? null : endReason(ev.reason) ?? (this.started ? null : `The connection closed (${ev.code}).`);
        this.finish(note);
      }
      return;
    }
    let msg: ServerEvent;
    try {
      msg = JSON.parse(ev.text) as ServerEvent;
    } catch {
      return;
    }
    this.onServer(msg);
  }

  private onServer(msg: ServerEvent) {
    switch (msg.type) {
      case "session.started":
        this.started = true;
        this.startedAt = Date.now();
        this.set({ status: "live" });
        this.tick = setInterval(() => {
          const local = Math.floor((Date.now() - this.startedAt) / 1000);
          if (local > this.state.seconds) this.set({ seconds: local });
        }, 1000);
        break;
      case "session.output_audio.delta":
        if (msg.delta) this.play(base64ToBytes(msg.delta));
        break;
      case "session.input_transcript.delta":
        if (msg.delta) {
          this.transcript.add("you", msg.delta, msg.start_ms);
          this.set({ lines: [...this.transcript.lines] });
          if (/\p{L}/u.test(msg.delta)) this.maybeBargeIn();
        }
        break;
      case "session.output_transcript.delta":
        if (msg.delta) {
          this.transcript.add("ai", msg.delta, msg.start_ms);
          this.set({ lines: [...this.transcript.lines] });
        }
        break;
      case "session.usage.updated":
        if (typeof msg.usage?.seconds === "number") this.set({ seconds: Math.max(this.state.seconds, msg.usage.seconds) });
        break;
      case "session.delegation.created":
        // GPT-Live hands off what it can't do itself; this app has no tools for it yet.
        if (msg.delegation?.id && msg.delegation.target === "client")
          this.send({
            type: "session.thinking.append",
            delegation_id: msg.delegation.id,
            content:
              "No lookup tools are connected. Answer from the notebook material in your instructions; if it isn't there, say so and offer what you know generally, flagged as general knowledge.",
          });
        break;
      case "session.closed":
        this.closedWaiter?.();
        if (typeof msg.usage?.seconds === "number") this.set({ seconds: msg.usage.seconds });
        this.finish(this.state.status === "ending" ? null : endReason(msg.reason ?? ""));
        break;
      case "error": {
        const text = msg.error?.message || msg.error?.code || "The voice service reported an error.";
        if (!this.started) this.fail(text);
        else this.set({ error: text });
        break;
      }
      default:
        break; // acks and events this client doesn't use
    }
  }

  private play(bytes: Uint8Array) {
    const ctx = this.ctx;
    if (!ctx || !this.outGain || bytes.length < 2) return;
    this.lastOutputAt = Date.now();
    const samples = pcm16ToFloat(bytes);
    const buf = ctx.createBuffer(1, samples.length, LIVE_RATE);
    buf.getChannelData(0).set(samples);
    const node = ctx.createBufferSource();
    node.buffer = buf;
    node.connect(this.outGain);
    const at = Math.max(ctx.currentTime + 0.05, this.playHead);
    node.start(at);
    this.playHead = at + buf.duration;
    this.playing.add(node);
    node.onended = () => this.playing.delete(node);
  }

  /** The user spoke over the reply: if no more reply audio follows, drop what's queued. */
  private maybeBargeIn() {
    if (!this.ctx || this.playHead <= this.ctx.currentTime + 0.1 || this.bargeTimer) return;
    const heardAt = Date.now();
    this.bargeTimer = setTimeout(() => {
      this.bargeTimer = null;
      if (this.lastOutputAt < heardAt) this.stopPlayback();
    }, BARGE_IN_GRACE_MS);
  }

  /** Silence the reply now (the stop button, or the user talking over it). */
  stopPlayback() {
    for (const n of this.playing) {
      try {
        n.stop();
      } catch {
        /* already stopped */
      }
    }
    this.playing.clear();
    this.playHead = 0;
    this.set({ speaking: false, aiLevel: 0 });
  }

  setMuted(muted: boolean) {
    if (muted === this.state.muted) return;
    this.pending = [];
    this.pendingLen = 0;
    this.set({ muted, micLevel: 0 });
    if (this.started) this.send({ type: muted ? "session.input_audio.mute" : "session.input_audio.unmute" });
  }

  /** End the conversation: ask the server to close, then let go of everything. */
  async end(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.id === null || !this.started) {
      if (this.id !== null) void invoke("live_close", { id: this.id });
      this.finish(null);
      return;
    }
    this.set({ status: "ending" });
    this.stopPlayback();
    const done = new Promise<void>((resolve) => {
      this.closedWaiter = resolve;
      setTimeout(resolve, 2000);
    });
    this.send({ type: "session.close" });
    await done;
    void invoke("live_close", { id: this.id });
    this.finish(null);
  }

  private fail(message: string) {
    this.set({ error: message });
    this.finish(null);
  }

  private finish(note: string | null) {
    this.closed = true;
    if (this.id !== null) void invoke("live_close", { id: this.id }).catch(() => {});
    this.teardown();
    if (this.state.status !== "ended") this.set({ status: "ended", speaking: false, micLevel: 0, aiLevel: 0, endNote: note ?? this.state.endNote });
  }

  private teardown() {
    if (this.tick) clearInterval(this.tick);
    if (this.bargeTimer) clearTimeout(this.bargeTimer);
    this.tick = null;
    this.bargeTimer = null;
    if (this.proc) this.proc.onaudioprocess = null;
    for (const t of this.stream?.getTracks() ?? []) t.stop();
    this.stream = null;
    for (const n of this.playing) {
      try {
        n.stop();
      } catch {
        /* already stopped */
      }
    }
    this.playing.clear();
    void this.ctx?.close().catch(() => {});
    this.ctx = null;
  }
}

/** "≈ $0.15" for `seconds` of `model` (billed by the minute), or "" when the price isn't known. */
export function liveCost(model: string, seconds: number): string {
  const rate = livePerMinute(model);
  if (rate === null) return "";
  return `≈ $${((Math.max(1, Math.ceil(seconds / 60)) * rate)).toFixed(2)}`;
}
