/**
 * The lecture recorder's controls (lectureRecorder.ts): a Record button in
 * the Sources header, the live bar under it while recording, the offer to add
 * back an unfinished recording, and a small chip elsewhere in the app while a
 * recording runs in another notebook.
 */
import { Loader2, Mic, Pause, Play, Square, Trash2, TriangleAlert, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  clearRecorderError,
  discardRecording,
  elapsedMs,
  forgetRecording,
  MAX_RECORDING_MS,
  pauseRecording,
  RECORDING_WARN_MS,
  recorderLevel,
  recoverRecording,
  renameRecording,
  resumeRecording,
  setKeepRaw,
  setStudyGuideAfterRecording,
  startRecording,
  studyGuideAfterRecording,
  stopRecording,
  unfinishedRecordings,
  useRecorder,
  type RecorderState,
  type Unfinished,
} from "../lib/lectureRecorder";
import { confirmAction } from "./ConfirmDialog";
import { loadSettings } from "../lib/settings";
import { TITLE_MAX } from "../lib/textLimits";

/** "1:02:09" / "12:09" */
function clock(ms: number): string {
  const t = Math.floor(ms / 1000);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = String(t % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** Re-render every half second while a recording runs (the timer). */
function useTick(on: boolean) {
  const [, setT] = useState(0);
  useEffect(() => {
    if (!on) return;
    const id = window.setInterval(() => setT((t) => t + 1), 500);
    return () => window.clearInterval(id);
  }, [on]);
}

/** Five bars that move with the microphone's level. */
function LevelMeter() {
  const bars = useRef<(HTMLSpanElement | null)[]>([]);
  useEffect(() => {
    let raf = 0;
    const loop = () => {
      const v = recorderLevel();
      bars.current.forEach((b, i) => {
        if (!b) return;
        const need = (i + 1) / 6;
        b.style.opacity = v >= need * 0.8 ? "1" : "0.25";
      });
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, []);
  return (
    <span className="flex h-3 items-end gap-[2px]" aria-hidden>
      {[4, 6, 8, 10, 12].map((h, i) => (
        <span
          key={h}
          ref={(el) => {
            bars.current[i] = el;
          }}
          className="w-[3px] rounded-sm bg-danger transition-opacity duration-75"
          style={{ height: h, opacity: 0.25 }}
        />
      ))}
    </span>
  );
}

const live = (s: RecorderState, notebookId?: string) =>
  (s.kind === "recording" || s.kind === "paused") && (!notebookId || s.notebookId === notebookId);

/** The Record button in the Sources header: one click starts recording into this notebook. */
export function RecordButton({ notebookId }: { notebookId: string }) {
  const s = useRecorder();
  const elsewhere = s.kind !== "idle" && "notebookId" in s && s.notebookId !== notebookId;
  if (live(s, notebookId) || (s.kind === "saving" && s.notebookId === notebookId)) return null;
  return (
    <button
      onClick={() => void startRecording(notebookId)}
      disabled={s.kind === "starting" || elsewhere}
      title={elsewhere ? "Already recording in another notebook" : "Record audio — it's transcribed into a source when you stop"}
      aria-label="Record audio"
      className="flex items-center gap-1.5 rounded-full border border-edge px-2.5 py-1 text-[11.5px] font-medium text-ink-2 transition-colors hover:border-danger-edge hover:bg-danger-bg hover:text-danger disabled:opacity-50 disabled:hover:border-edge disabled:hover:bg-transparent disabled:hover:text-ink-2"
    >
      {s.kind === "starting" && s.notebookId === notebookId ? (
        <Loader2 size={12} className="animate-spin" />
      ) : (
        <span className="h-2 w-2 rounded-full bg-danger" />
      )}
      Record
    </button>
  );
}

/** Under the Sources header: the live recording, its errors, and unfinished recordings to add back. */
export function RecorderPanel({ notebookId, onAdded }: { notebookId: string; onAdded: () => void }) {
  const s = useRecorder();
  // Settings → Keep audio & video recordings off: say so before the audio is gone.
  const [keepsAudio, setKeepsAudio] = useState(true);
  useEffect(() => {
    if (s.kind !== "recording" && s.kind !== "starting") return;
    void loadSettings().then((st) => setKeepsAudio(st.keepRecordings)).catch(() => {});
  }, [s.kind]);
  const mine = live(s, notebookId);
  useTick(mine && s.kind === "recording");
  const [guide, setGuide] = useState(studyGuideAfterRecording);
  const [unfinished, setUnfinished] = useState<Unfinished[]>([]);
  const [recovering, setRecovering] = useState<string | null>(null);

  // Recordings a crash or a closed window left behind (checked when idle).
  useEffect(() => {
    if (s.kind !== "idle") return;
    let on = true;
    void unfinishedRecordings(notebookId).then((u) => on && setUnfinished(u));
    return () => {
      on = false;
    };
  }, [notebookId, s.kind]);

  const stop = async () => {
    await stopRecording();
    onAdded();
  };
  const left = mine ? MAX_RECORDING_MS - elapsedMs(s) : 0;

  const discard = async () => {
    const ok = await confirmAction({
      title: "Discard recording?",
      message: `The ${clock(elapsedMs())} recorded so far will be deleted. This can't be undone.`,
      confirmLabel: "Discard",
    });
    if (ok) await discardRecording();
  };

  return (
    <>
      {mine && (s.kind === "recording" || s.kind === "paused") && (
        <div className="shrink-0 border-b border-edge-soft bg-danger-bg/40 px-3 py-2.5">
          <div className="flex items-center gap-2">
            <span
              className={`h-2.5 w-2.5 shrink-0 rounded-full bg-danger ${s.kind === "recording" ? "animate-pulse" : "opacity-40"}`}
            />
            <span className="font-mono text-[13px] font-semibold tabular-nums text-ink">{clock(elapsedMs(s))}</span>
            {s.kind === "recording" ? <LevelMeter /> : <span className="text-[11px] text-ink-3">Paused</span>}
            <span className="ml-auto flex items-center gap-1">
              <button
                onClick={s.kind === "recording" ? pauseRecording : resumeRecording}
                className="rounded-md p-1.5 text-ink-2 hover:bg-hover hover:text-ink"
                title={s.kind === "recording" ? "Pause" : "Resume"}
                aria-label={s.kind === "recording" ? "Pause recording" : "Resume recording"}
              >
                {s.kind === "recording" ? <Pause size={14} /> : <Play size={14} />}
              </button>
              <button
                onClick={() => void discard()}
                className="rounded-md p-1.5 text-ink-3 hover:bg-danger-bg hover:text-danger"
                title="Discard recording"
                aria-label="Discard recording"
              >
                <Trash2 size={13} />
              </button>
              <button
                onClick={() => void stop()}
                className="flex items-center gap-1.5 rounded-full bg-danger px-3 py-1 text-[11.5px] font-medium text-white transition-opacity hover:opacity-85"
                title="Stop and add it to Sources"
              >
                <Square size={10} fill="currentColor" /> Stop
              </button>
            </span>
          </div>
          {MAX_RECORDING_MS - left >= RECORDING_WARN_MS && (
            <p className="mt-1.5 text-[11.5px] text-warn">
              Recordings stop at 4 hours: this one stops and is added in {Math.max(1, Math.ceil(left / 60_000))} min.
            </p>
          )}
          <input
            value={s.name}
            maxLength={TITLE_MAX}
            onChange={(e) => renameRecording(e.target.value)}
            className="mt-2 w-full rounded-md border border-edge bg-panel px-2 py-1 text-[12px] outline-none focus:border-ink-3"
            aria-label="Recording name"
          />
          {!keepsAudio && !s.keepRaw && (
            <p className="mt-1.5 text-[11.5px] leading-snug text-warn">
              Only the transcript will be kept: the audio is deleted once it's transcribed. To keep it, tick Save the raw audio file,
              or turn on Keep audio &amp; video recordings in Settings → Data &amp; Storage, before you stop.
            </p>
          )}
          <label className="mt-1.5 flex cursor-pointer items-center gap-1.5 text-[11.5px] text-ink-2">
            <input
              type="checkbox"
              checked={guide}
              onChange={(e) => {
                setGuide(e.target.checked);
                setStudyGuideAfterRecording(e.target.checked);
              }}
              className="accent-[var(--color-accent)]"
            />
            Make a study guide when it's transcribed
          </label>
          <label className="mt-1 flex cursor-pointer items-center gap-1.5 text-[11.5px] text-ink-2">
            <input
              type="checkbox"
              checked={s.keepRaw}
              onChange={(e) => setKeepRaw(e.target.checked)}
              className="accent-[var(--color-accent)]"
            />
            Save the raw audio file
            <span
              className="inline-flex text-warn"
              title="Raw audio takes a lot of storage: about 58 MB per hour, nearly 3× the normal copy. It stays on this device and isn't synced. Use it only for recordings you need to keep or share."
              aria-label="Raw audio takes a lot of storage"
            >
              <TriangleAlert size={12} />
            </span>
          </label>
          {s.keepRaw && (
            <p className="ml-[18px] mt-0.5 text-[11px] leading-snug text-warn">
              Uses a lot of storage (~58 MB per hour), on this device only. Best kept for recordings you need to share.
            </p>
          )}
        </div>
      )}

      {s.kind === "saving" && s.notebookId === notebookId && (
        <div className="flex shrink-0 items-center gap-2 border-b border-edge-soft px-3.5 py-2 text-[12px] text-ink-2">
          <Loader2 size={13} className="animate-spin" /> Adding “{s.name}”…
        </div>
      )}

      {s.kind === "idle" && s.error && (
        <div className="flex shrink-0 items-start gap-2 border-b border-edge-soft px-3.5 py-2 text-[11.5px] leading-snug text-danger">
          <span className="flex-1">{s.error}</span>
          <button onClick={clearRecorderError} className="shrink-0 rounded p-0.5 hover:bg-hover" aria-label="Dismiss">
            <X size={12} />
          </button>
        </div>
      )}

      {s.kind === "idle" && s.notice && !s.error && s.notebookId === notebookId && (
        <div className="flex shrink-0 items-start gap-2 border-b border-edge-soft px-3.5 py-2 text-[11.5px] leading-snug text-ink-2">
          <Mic size={12} className="mt-0.5 shrink-0" />
          <span className="flex-1 whitespace-pre-line">{s.notice}</span>
          <button onClick={clearRecorderError} className="shrink-0 rounded p-0.5 hover:bg-hover" aria-label="Dismiss">
            <X size={12} />
          </button>
        </div>
      )}

      {s.kind === "idle" &&
        unfinished.map((u) => (
          <div key={u.id} className="shrink-0 border-b border-edge-soft px-3.5 py-2 text-[11.5px] leading-snug text-ink-2">
            <p>
              An unfinished recording was saved: <span className="font-medium text-ink">{u.name}</span> (about {clock(u.seconds * 1000)}).
            </p>
            <div className="mt-1 flex gap-3">
              <button
                disabled={recovering !== null}
                onClick={async () => {
                  setRecovering(u.id);
                  try {
                    await recoverRecording(u);
                  } finally {
                    setRecovering(null);
                    setUnfinished((cur) => cur.filter((x) => x.id !== u.id));
                    onAdded();
                  }
                }}
                className="font-medium text-accent hover:underline disabled:opacity-50"
              >
                {recovering === u.id ? "Adding…" : "Add to Sources"}
              </button>
              <button
                disabled={recovering !== null}
                onClick={async () => {
                  const ok = await confirmAction({
                    title: "Delete this recording?",
                    message: `“${u.name}” will be deleted. This can't be undone.`,
                    confirmLabel: "Delete",
                  });
                  if (!ok) return;
                  await forgetRecording(u.id);
                  setUnfinished((cur) => cur.filter((x) => x.id !== u.id));
                }}
                className="text-ink-3 hover:text-ink"
              >
                Delete
              </button>
            </div>
          </div>
        ))}
    </>
  );
}

/**
 * Floating chip while a recording runs and its notebook isn't on screen
 * (Home, another notebook): the timer, Pause and Stop, and a way back.
 */
export function RecorderChip({ activeNotebookId, onOpen }: { activeNotebookId: string | null; onOpen: (id: string) => void }) {
  const s = useRecorder();
  const show = live(s) && "notebookId" in s && s.notebookId !== activeNotebookId;
  useTick(show && s.kind === "recording");
  if (!show || (s.kind !== "recording" && s.kind !== "paused")) return null;
  return (
    <div className="anim-fade-up fixed bottom-4 left-4 z-50 flex items-center gap-2 rounded-full border border-edge bg-panel py-1.5 pl-3 pr-1.5 shadow-lg">
      <span className={`h-2.5 w-2.5 rounded-full bg-danger ${s.kind === "recording" ? "animate-pulse" : "opacity-40"}`} />
      <button onClick={() => onOpen(s.notebookId)} className="max-w-[220px] truncate text-left text-[12px] font-medium text-ink hover:underline" title="Open its notebook">
        {s.name}
      </button>
      <span className="font-mono text-[12px] tabular-nums text-ink-2">{clock(elapsedMs(s))}</span>
      <button
        onClick={s.kind === "recording" ? pauseRecording : resumeRecording}
        className="rounded-full p-1.5 text-ink-2 hover:bg-hover hover:text-ink"
        aria-label={s.kind === "recording" ? "Pause recording" : "Resume recording"}
        title={s.kind === "recording" ? "Pause" : "Resume"}
      >
        {s.kind === "recording" ? <Pause size={13} /> : <Play size={13} />}
      </button>
      <button
        onClick={() => void stopRecording()}
        className="flex items-center gap-1 rounded-full bg-danger px-2.5 py-1 text-[11.5px] font-medium text-white hover:opacity-85"
        title="Stop and add it to Sources"
      >
        <Square size={9} fill="currentColor" /> Stop
      </button>
    </div>
  );
}
