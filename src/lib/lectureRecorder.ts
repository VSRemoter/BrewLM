/**
 * The in-app lecture recorder (Sources → Record). Records the microphone with
 * the platform's MediaRecorder; on Stop the recording goes through the same
 * path as an uploaded audio file (ingest.ts: compressed to speech .m4a,
 * transcribed — on this computer when the built-in model is downloaded —
 * then indexed), so nothing about transcription is new here.
 *
 * One recording at a time, app-wide: it keeps going while the user moves
 * around the app (a Drawing, another notebook). Every few seconds what's been
 * recorded is written to IndexedDB, so a crash or a closed window doesn't
 * lose the lecture: the Sources list offers the unfinished recording back.
 */
import { useSyncExternalStore } from "react";
import { ingestFiles } from "./ingest";
import { announceSourcesChanged } from "./sourceStatus";
import { listSources, sourceTitleContent } from "./db";
import { isMediaValue } from "./blobs";
import { TRANSCRIPT_ONLY } from "./media";
import { loadSettings } from "./settings";

/** How often the recorder hands over audio (and it's saved to disk). */
const SLICE_MS = 4000;
/**
 * Recorded at raw-file quality (~58 MB an hour), so "Save the raw audio
 * file" can be ticked any time before Stop. The copy BrewLM plays,
 * transcribes and syncs is then compressed from it to 48 kbps mono
 * (audioEncode.ts): ~22 MB an hour, a 4-hour recording ~86 MB, under Sync's
 * 100 MB file limit. Without the raw file, only that copy is stored.
 */
const RECORDING_BITRATE = 128_000;
/** Longest recording: it stops and is added by itself at this point. */
export const MAX_RECORDING_MS = 4 * 3600_000;
/** From here the bar says when it will stop. */
export const RECORDING_WARN_MS = MAX_RECORDING_MS - 15 * 60_000;

const GUIDE_KEY = "brewlm.recorder.studyGuide";
/** Make a study guide from a recording once it's transcribed (on unless turned off). */
export function studyGuideAfterRecording(): boolean {
  try {
    return localStorage.getItem(GUIDE_KEY) !== "0";
  } catch {
    return true;
  }
}
export function setStudyGuideAfterRecording(on: boolean): void {
  try {
    localStorage.setItem(GUIDE_KEY, on ? "1" : "0");
  } catch {
    /* kept for this session only */
  }
}

export type RecorderState =
  | { kind: "idle"; error?: string; /** What happened to the last recording. */ notice?: string; notebookId?: string }
  | { kind: "starting"; notebookId: string }
  | {
      kind: "recording" | "paused";
      notebookId: string;
      name: string;
      /** Milliseconds recorded before the current stretch (pauses excluded). */
      banked: number;
      /** When the current stretch began (Date.now()); null while paused. */
      since: number | null;
      /** Keep the file as recorded too (this device only), besides the compressed copy. */
      keepRaw: boolean;
    }
  | { kind: "saving"; notebookId: string; name: string };

let state: RecorderState = { kind: "idle" };
const listeners = new Set<() => void>();
function set(next: RecorderState) {
  state = next;
  for (const fn of listeners) fn();
}
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

export function useRecorder(): RecorderState {
  return useSyncExternalStore(subscribe, () => state);
}
export function recorderState(): RecorderState {
  return state;
}

/** Milliseconds recorded so far. */
export function elapsedMs(s: RecorderState = state): number {
  if (s.kind !== "recording" && s.kind !== "paused") return 0;
  return s.banked + (s.since ? Date.now() - s.since : 0);
}

/* ------------------------------ live session ------------------------------ */

interface Live {
  id: string;
  stream: MediaStream;
  recorder: MediaRecorder;
  mime: string;
  ctx: AudioContext | null;
  analyser: AnalyserNode | null;
  /** Writes to IndexedDB, in order. */
  saving: Promise<unknown>;
}
let live: Live | null = null;
/** Recordings handed to ingest and not yet stored as sources (not "unfinished"). */
const processing = new Set<string>();

/** Container and file extension this platform records to (WebKit: MP4/AAC; Chromium: WebM/Opus). */
function pickFormat(): { mime: string; ext: string } {
  const R = globalThis.MediaRecorder;
  for (const [mime, ext] of [
    ["audio/mp4;codecs=mp4a.40.2", "m4a"],
    ["audio/mp4", "m4a"],
    ["audio/webm;codecs=opus", "webm"],
    ["audio/webm", "webm"],
    ["audio/ogg;codecs=opus", "ogg"],
  ] as const) {
    if (R?.isTypeSupported?.(mime)) return { mime, ext };
  }
  return { mime: "", ext: "webm" };
}
const extFor = (mime: string) => (/mp4|m4a|aac/i.test(mime) ? "m4a" : /ogg/i.test(mime) ? "ogg" : "webm");

/** "Recording — Dec 9, 10:30 AM" */
export function defaultRecordingName(d = new Date()): string {
  const day = d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return `Recording — ${day}, ${time}`;
}

/** Why recording can't start here, or null. */
export function recorderUnsupported(): string | null {
  if (!navigator.mediaDevices?.getUserMedia || !globalThis.MediaRecorder) return "Recording isn't available on this device.";
  return null;
}

/** Start recording into `notebookId`. Resolves once the microphone is live (or failed: state carries the error). */
export async function startRecording(notebookId: string): Promise<void> {
  if (state.kind !== "idle") return;
  const why = recorderUnsupported();
  if (why) return set({ kind: "idle", error: why });
  set({ kind: "starting", notebookId });
  let stream: MediaStream;
  let keepRaw = false;
  try {
    // A lecture hall: keep the room's sound (no echo cancelling or noise
    // gating, which clip a distant speaker), but level it out.
    // The raw-file box starts as Settings → Also keep the original audio says.
    keepRaw = (await loadSettings().catch(() => null))?.keepOriginalAudio ?? false;
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true },
    });
  } catch (e) {
    const name = (e as DOMException)?.name;
    return set({
      kind: "idle",
      error:
        name === "NotAllowedError" || name === "SecurityError"
          ? "BrewLM isn't allowed to use the microphone. Allow it in System Settings → Privacy & Security → Microphone, then try again."
          : name === "NotFoundError"
            ? "No microphone was found."
            : `Couldn't start the microphone (${(e as Error)?.message ?? e}).`,
    });
  }
  const fmt = pickFormat();
  let recorder: MediaRecorder;
  try {
    recorder = new MediaRecorder(stream, {
      ...(fmt.mime ? { mimeType: fmt.mime } : {}),
      audioBitsPerSecond: RECORDING_BITRATE,
    });
  } catch {
    recorder = new MediaRecorder(stream);
  }
  const mime = recorder.mimeType || fmt.mime || "audio/webm";
  const id = crypto.randomUUID();
  const name = defaultRecordingName();
  let ctx: AudioContext | null = null;
  let analyser: AnalyserNode | null = null;
  try {
    ctx = new AudioContext();
    analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    ctx.createMediaStreamSource(stream).connect(analyser);
  } catch {
    /* no level meter; recording still works */
  }
  live = { id, stream, recorder, mime, ctx, analyser, saving: Promise.resolve() };
  const session: Session = { id, notebookId, name, mime, startedAt: Date.now() };
  live.saving = idb.putSession(session).catch((e) => console.warn("recorder: couldn't save session", e));
  let seq = 0;
  recorder.ondataavailable = (e) => {
    if (!e.data.size || !live || live.id !== id) return;
    const n = seq++;
    live.saving = live.saving.then(() => idb.putChunk(id, n, e.data)).catch((err) => console.warn("recorder: couldn't save audio", err));
  };
  // The microphone was unplugged or taken away: keep what was recorded.
  stream.getAudioTracks()[0]?.addEventListener("ended", () => {
    if (live?.id === id && (state.kind === "recording" || state.kind === "paused")) void stopRecording();
  });
  recorder.start(SLICE_MS);
  set({ kind: "recording", notebookId, name, banked: 0, since: Date.now(), keepRaw });
  // The 4-hour limit: stop and add it, wherever the user is in the app.
  const cap = window.setInterval(() => {
    if (live?.id !== id) return window.clearInterval(cap);
    if (elapsedMs() >= MAX_RECORDING_MS) {
      window.clearInterval(cap);
      void stopRecording({ capped: true });
    }
  }, 1000);
}

export function pauseRecording(): void {
  if (state.kind !== "recording" || !live) return;
  live.recorder.pause();
  set({ ...state, kind: "paused", banked: elapsedMs(), since: null });
}

export function resumeRecording(): void {
  if (state.kind !== "paused" || !live) return;
  live.recorder.resume();
  set({ ...state, kind: "recording", since: Date.now() });
}

/** "Save the raw audio file" for this recording (any time before Stop). */
export function setKeepRaw(keepRaw: boolean): void {
  if (state.kind !== "recording" && state.kind !== "paused") return;
  set({ ...state, keepRaw });
}

export function renameRecording(name: string): void {
  if (state.kind !== "recording" && state.kind !== "paused") return;
  set({ ...state, name });
  if (live) void idb.updateName(live.id, name).catch(() => {});
}

/** Loudness 0–1 right now, for the level meter. */
export function recorderLevel(): number {
  const a = live?.analyser;
  if (!a || state.kind !== "recording") return 0;
  const buf = new Uint8Array(a.fftSize);
  a.getByteTimeDomainData(buf);
  let sum = 0;
  for (const v of buf) sum += ((v - 128) / 128) ** 2;
  return Math.min(1, Math.sqrt(sum / buf.length) * 4);
}

function release(l: Live) {
  for (const t of l.stream.getTracks()) t.stop();
  void l.ctx?.close().catch(() => {});
}

/** Throw the recording away. */
export async function discardRecording(): Promise<void> {
  if (!live) return set({ kind: "idle" });
  const l = live;
  live = null;
  l.recorder.ondataavailable = null;
  if (l.recorder.state !== "inactive") l.recorder.stop();
  release(l);
  set({ kind: "idle" });
  await l.saving;
  await idb.deleteSession(l.id).catch(() => {});
}

/** A finished recording became this source (lectureReady fires when it's transcribed). */
type ReadyFn = (e: { notebookId: string; sourceId: string; name: string; transcribed: boolean }) => void;
const readyListeners = new Set<ReadyFn>();
export function onLectureReady(fn: ReadyFn): () => void {
  readyListeners.add(fn);
  return () => readyListeners.delete(fn);
}

/** Stop and add the recording to its notebook's sources (transcribed in the background). */
export async function stopRecording(opts: { capped?: boolean } = {}): Promise<{ errors: string[] }> {
  if (!live || (state.kind !== "recording" && state.kind !== "paused")) return { errors: [] };
  const l = live;
  const { notebookId, name, keepRaw } = state;
  set({ kind: "saving", notebookId, name });
  // The last slice arrives just before "stop".
  await new Promise<void>((resolve) => {
    l.recorder.addEventListener("stop", () => resolve(), { once: true });
    if (l.recorder.state === "inactive") resolve();
    else l.recorder.stop();
  });
  live = null;
  release(l);
  await l.saving;
  const blob = await idb.joinChunks(l.id, l.mime).catch(() => null);
  if (!blob || blob.size === 0) {
    await idb.deleteSession(l.id).catch(() => {});
    set({ kind: "idle", error: "Nothing was recorded — check that the right microphone is selected in System Settings → Sound." });
    return { errors: [] };
  }
  return addRecording({ id: l.id, notebookId, name, mime: l.mime, startedAt: 0 }, blob, opts.capped, keepRaw);
}

/** A recording (just stopped, or recovered) → a source, the same way an uploaded file becomes one. */
async function addRecording(session: Session, blob: Blob, capped = false, keepRaw?: boolean): Promise<{ errors: string[] }> {
  const fileName = `${(session.name.trim() || defaultRecordingName()).replace(/[/\\:]/g, "-")}.${extFor(session.mime)}`;
  const file = new File([blob], fileName, { type: session.mime.split(";")[0] || "audio/webm" });
  let result: Awaited<ReturnType<typeof ingestFiles>>;
  processing.add(session.id);
  try {
    // keepRaw: this recording's box; absent (a recovered one): Settings decide.
    result = await ingestFiles(session.notebookId, [file], undefined, keepRaw === undefined ? undefined : { keepOriginalAudio: keepRaw });
  } catch (e) {
    processing.delete(session.id);
    // Kept on disk: the Sources list offers it again.
    set({ kind: "idle", error: `The recording couldn't be added (${(e as Error)?.message ?? e}). It's kept — add it from the Sources list.` });
    return { errors: [] };
  }
  const src = result.added[0];
  const guide = src && studyGuideAfterRecording();
  set({
    kind: "idle",
    notebookId: session.notebookId,
    notice: [
      capped ? "Recording stopped at the 4-hour limit and was added to Sources." : src ? "Added to Sources." : "",
      src
        ? guide
          ? "It's being transcribed — a study guide will appear in Studio when it's done."
          : "It's being transcribed — the list shows how far along it is."
        : "",
      ...result.errors,
    ]
      .filter(Boolean)
      .join(" "),
  });
  announceSourcesChanged(session.notebookId);
  if (src) await idb.setSourceId(session.id, src.id).catch(() => {});
  if (!src) {
    // Not added (the errors say why): kept on disk, offered again from the Sources list.
    processing.delete(session.id);
    return { errors: result.errors };
  }
  void result.pending
    .catch(() => [] as string[])
    .then(async (warnings) => {
      if (warnings.length) console.warn("recorder:", warnings.join("\n"));
      const now = (await listSources(session.notebookId).catch(() => [])).find((x) => x.id === src.id);
      // Stored as a source by now, transcribed (Settings may drop the audio then), or removed: the copy on disk isn't needed.
      if (!now || isMediaValue(now.content) || now.text) await idb.deleteSession(session.id).catch(() => {});
      processing.delete(session.id);
      if (now) for (const fn of readyListeners) fn({ notebookId: session.notebookId, sourceId: src.id, name: session.name, transcribed: !!now.text });
    });
  return { errors: result.errors };
}

export function clearRecorderError(): void {
  if (state.kind === "idle" && (state.error || state.notice)) set({ kind: "idle" });
}

/* -------------------------- unfinished recordings -------------------------- */

export interface Session {
  id: string;
  notebookId: string;
  name: string;
  mime: string;
  startedAt: number;
  /** Set once it became a source. */
  sourceId?: string;
}

export interface Unfinished extends Session {
  /** About how long, in seconds. */
  seconds: number;
}

/**
 * Recordings left on disk by a crash or a closed window, for `notebookId`.
 * Ones that already became a source with their audio stored are cleared.
 */
export async function unfinishedRecordings(notebookId: string): Promise<Unfinished[]> {
  const out: Unfinished[] = [];
  for (const s of await idb.sessions().catch(() => [] as Session[])) {
    if (s.id === live?.id || processing.has(s.id)) continue;
    if (s.sourceId) {
      const src = await sourceTitleContent(s.sourceId).catch(() => null);
      // It became a source whose audio was stored (or dropped after transcribing, per Settings).
      if (src && (isMediaValue(src.content) || src.content === TRANSCRIPT_ONLY)) {
        await idb.deleteSession(s.id).catch(() => {});
        continue;
      }
    }
    if (s.notebookId !== notebookId) continue;
    const n = await idb.chunkCount(s.id).catch(() => 0);
    if (n === 0) {
      await idb.deleteSession(s.id).catch(() => {});
      continue;
    }
    out.push({ ...s, seconds: (n * SLICE_MS) / 1000 });
  }
  return out;
}

export async function recoverRecording(s: Session): Promise<{ errors: string[] }> {
  const blob = await idb.joinChunks(s.id, s.mime);
  return addRecording(s, blob);
}

export async function forgetRecording(id: string): Promise<void> {
  await idb.deleteSession(id);
}

/** Recordings that were cut off and never added to a notebook. */
export async function unsavedRecordings(): Promise<number> {
  return (await idb.sessions()).length;
}

/** Erasing this device: forget every recording kept for recovery. */
export async function forgetAllRecordings(): Promise<void> {
  for (const s of await idb.sessions()) await idb.deleteSession(s.id);
}

/* -------------------------------- IndexedDB -------------------------------- */

const idb = (() => {
  let dbp: Promise<IDBDatabase> | null = null;
  const open = () =>
    (dbp ??= new Promise((resolve, reject) => {
      const req = indexedDB.open("brewlm-recorder", 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore("sessions", { keyPath: "id" });
        // Key [sessionId, n]: a session's slices sort in order.
        db.createObjectStore("chunks");
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        dbp = null;
        reject(req.error);
      };
    }));
  const done = (tx: IDBTransaction) =>
    new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  const range = (id: string) => IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);
  return {
    async putSession(s: Session) {
      const tx = (await open()).transaction("sessions", "readwrite");
      tx.objectStore("sessions").put(s);
      await done(tx);
    },
    async updateName(id: string, name: string) {
      const tx = (await open()).transaction("sessions", "readwrite");
      const store = tx.objectStore("sessions");
      const req = store.get(id);
      req.onsuccess = () => req.result && store.put({ ...req.result, name });
      await done(tx);
    },
    async setSourceId(id: string, sourceId: string) {
      const tx = (await open()).transaction("sessions", "readwrite");
      const store = tx.objectStore("sessions");
      const req = store.get(id);
      req.onsuccess = () => req.result && store.put({ ...req.result, sourceId });
      await done(tx);
    },
    async putChunk(id: string, n: number, blob: Blob) {
      // WebKit stores Blobs in IndexedDB unreliably; bytes always work.
      const bytes = await blob.arrayBuffer();
      const tx = (await open()).transaction("chunks", "readwrite");
      tx.objectStore("chunks").put(bytes, [id, n]);
      await done(tx);
    },
    async joinChunks(id: string, mime: string): Promise<Blob> {
      const tx = (await open()).transaction("chunks", "readonly");
      const req = tx.objectStore("chunks").getAll(range(id));
      await done(tx);
      return new Blob(req.result as ArrayBuffer[], { type: mime.split(";")[0] });
    },
    async chunkCount(id: string): Promise<number> {
      const tx = (await open()).transaction("chunks", "readonly");
      const req = tx.objectStore("chunks").count(range(id));
      await done(tx);
      return req.result;
    },
    async sessions(): Promise<Session[]> {
      const tx = (await open()).transaction("sessions", "readonly");
      const req = tx.objectStore("sessions").getAll();
      await done(tx);
      return req.result as Session[];
    },
    async deleteSession(id: string) {
      const tx = (await open()).transaction(["sessions", "chunks"], "readwrite");
      tx.objectStore("sessions").delete(id);
      tx.objectStore("chunks").delete(range(id));
      await done(tx);
    },
  };
})();
