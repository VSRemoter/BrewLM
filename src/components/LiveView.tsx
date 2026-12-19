/**
 * Studio → Live: a spoken, real-time conversation about the notebook
 * (lib/live.ts). Takes over the Studio panel while it runs; nothing is saved,
 * and closing the panel ends the session.
 */
import { ArrowLeft, Mic, MicOff, PhoneOff, RotateCcw, Square } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { liveCost, liveInstructions, LiveSession, liveUnavailable, LIVE_MAX_SECONDS, type LiveState } from "../lib/live";
import { LIVE_MODELS, liveVoiceLabel } from "../lib/liveConfig";
import type { Settings, Source } from "../lib/types";
import { GhostButton, PrimaryButton, Spinner } from "./ui";

function clock(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export default function LiveView({
  sources,
  settings,
  onClose,
  onOpenSettings,
}: {
  sources: Source[];
  settings: Settings;
  onClose: () => void;
  onOpenSettings: () => void;
}) {
  const unavailable = liveUnavailable(settings);
  /** Reading the notebook into the instructions, before the session opens. */
  const [phase, setPhase] = useState<string | null>(null);
  const [state, setState] = useState<LiveState | null>(null);
  const [prepError, setPrepError] = useState<string | null>(null);
  /** Bumped by "Start again". */
  const [run, setRun] = useState(0);
  const sessionRef = useRef<LiveSession | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (unavailable) return;
    const ctrl = new AbortController();
    let session: LiveSession | null = null;
    setState(null);
    setPrepError(null);
    setPhase("Reading your notebook…");
    (async () => {
      let instructions: string;
      try {
        instructions = await liveInstructions(sources);
      } catch (e) {
        if (!ctrl.signal.aborted) setPrepError(e instanceof Error ? e.message : String(e));
        return;
      } finally {
        if (!ctrl.signal.aborted) setPhase(null);
      }
      if (ctrl.signal.aborted) return;
      session = new LiveSession({ settings, instructions, onChange: setState });
      sessionRef.current = session;
      setState(session.snapshot);
      await session.start();
    })();
    return () => {
      ctrl.abort();
      void session?.end();
      sessionRef.current = null;
    };
    // Settings changes mid-call don't restart it; "Start again" does.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run, unavailable]);

  // Follow the transcript as it grows.
  const lineCount = state?.lines.length ?? 0;
  const lastLen = state?.lines[lineCount - 1]?.text.length ?? 0;
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lineCount, lastLen]);

  const s = state;
  const model = LIVE_MODELS.find((m) => m.id === settings.liveModel)?.label ?? settings.liveModel;
  const ended = s?.status === "ended" || !!prepError;
  const status = unavailable
    ? null
    : prepError
      ? "Couldn't get started"
      : phase
        ? phase
        : !s || s.status === "connecting"
          ? "Connecting…"
          : s.status === "ending"
            ? "Ending…"
            : s.status === "ended"
              ? "Conversation ended"
              : s.muted
                ? "Muted"
                : s.speaking
                  ? "Speaking"
                  : "Listening";
  const level = s ? Math.max(s.speaking ? s.aiLevel : 0, s.muted ? 0 : s.micLevel * 0.6) : 0;
  const left = s ? LIVE_MAX_SECONDS - s.seconds : LIVE_MAX_SECONDS;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-edge-soft px-2.5">
        <button
          onClick={onClose}
          className="rounded-md p-1.5 text-ink-3 transition-colors hover:bg-hover hover:text-ink"
          aria-label="Back to Studio"
          title="Back to Studio (ends the conversation)"
        >
          <ArrowLeft size={15} strokeWidth={1.9} />
        </button>
        <span className="text-[12px] font-semibold uppercase tracking-wide text-ink-3">Live</span>
        <span className="ml-auto truncate text-[11px] text-ink-3">
          {model} · {liveVoiceLabel(settings.liveVoice)}
        </span>
      </div>

      {unavailable ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="text-[13px] leading-relaxed text-ink-2">{unavailable}</p>
          <GhostButton onClick={onOpenSettings}>Open Settings</GhostButton>
        </div>
      ) : (
        <>
          {/* The orb: breathes with whoever is talking. */}
          <div className="flex shrink-0 flex-col items-center gap-3 px-4 pb-3 pt-6">
            <div className="relative flex h-28 w-28 items-center justify-center" aria-hidden>
              <div
                className={`absolute inset-0 rounded-full ${s?.speaking ? "bg-accent" : "bg-ink-3"} transition-[transform,opacity] duration-100`}
                style={{ opacity: ended ? 0.08 : 0.12 + level * 0.25, transform: `scale(${0.78 + level * 0.4})` }}
              />
              <div
                className={`relative h-16 w-16 rounded-full ${s?.speaking ? "bg-accent" : "bg-ink"} transition-[transform,opacity] duration-100`}
                style={{ opacity: ended ? 0.25 : 0.9, transform: `scale(${1 + level * 0.18})` }}
              />
              {(phase || !s || s.status === "connecting") && !ended && (
                <span className="absolute">
                  <Spinner size={18} />
                </span>
              )}
            </div>
            <div className="text-center">
              <p className="text-[13px] font-semibold text-ink">{status}</p>
              {s && s.status !== "connecting" && (
                <p className="mt-0.5 text-[11px] tabular-nums text-ink-3">
                  {clock(s.seconds)} {liveCost(settings.liveModel, s.seconds)}
                  {s.status === "live" && left <= 120 && ` · ends in ${clock(Math.max(0, left))}`}
                </p>
              )}
            </div>
          </div>

          {(prepError || s?.error || s?.endNote) && (
            <div className="mx-3 mb-2 space-y-1.5">
              {(prepError || s?.error) && (
                <p className="rounded-lg border border-danger-edge bg-danger-bg px-3 py-2 text-[12px] leading-snug text-danger">
                  {prepError || s?.error}
                </p>
              )}
              {s?.endNote && (
                <p className="rounded-lg border border-edge bg-panel px-3 py-2 text-[12px] leading-snug text-ink-2">{s.endNote}</p>
              )}
            </div>
          )}

          {/* Transcript: shown while you talk, gone when the panel closes. */}
          <div ref={scrollRef} className="min-h-0 flex-1 space-y-2 overflow-y-auto px-3 pb-3">
            {s && s.lines.length === 0 && s.status === "live" && (
              <p className="pt-2 text-center text-[12px] leading-relaxed text-ink-3">
                Say hello, ask about your sources, or ask to be quizzed. You can talk over it at any time.
              </p>
            )}
            {s?.lines.map((l, i) => (
              <div key={i} className={`flex ${l.who === "you" ? "justify-end" : "justify-start"}`}>
                <p
                  className={`max-w-[88%] rounded-2xl px-3 py-1.5 text-[12.5px] leading-snug ${
                    l.who === "you" ? "bg-hover text-ink" : "border border-edge-soft bg-panel text-ink-2"
                  }`}
                >
                  {l.text}
                </p>
              </div>
            ))}
          </div>

          <div className="flex shrink-0 items-center justify-center gap-2 border-t border-edge-soft px-3 py-3">
            {ended ? (
              <>
                <PrimaryButton onClick={() => setRun((n) => n + 1)}>
                  <RotateCcw size={13} strokeWidth={2} /> Start again
                </PrimaryButton>
                <GhostButton onClick={onClose}>Close</GhostButton>
              </>
            ) : (
              <>
                <button
                  onClick={() => sessionRef.current?.setMuted(!s?.muted)}
                  disabled={!s || s.status !== "live"}
                  aria-pressed={!!s?.muted}
                  title={s?.muted ? "Unmute" : "Mute"}
                  className={`inline-flex h-10 w-10 items-center justify-center rounded-full border transition-colors disabled:opacity-40 ${
                    s?.muted ? "border-warn-edge bg-warn-bg text-ink" : "border-edge bg-panel text-ink hover:bg-hover"
                  }`}
                >
                  {s?.muted ? <MicOff size={16} strokeWidth={1.9} /> : <Mic size={16} strokeWidth={1.9} />}
                </button>
                <button
                  onClick={() => sessionRef.current?.stopPlayback()}
                  disabled={!s?.speaking}
                  title="Stop talking"
                  className="inline-flex h-10 w-10 items-center justify-center rounded-full border border-edge bg-panel text-ink transition-colors hover:bg-hover disabled:opacity-40"
                >
                  <Square size={13} strokeWidth={2.2} />
                </button>
                <button
                  onClick={() => void sessionRef.current?.end()}
                  disabled={!s || s.status === "ending"}
                  className="inline-flex h-10 items-center gap-1.5 rounded-full bg-danger px-4 text-[13px] font-medium text-white transition-opacity hover:opacity-85 disabled:opacity-40"
                >
                  <PhoneOff size={14} strokeWidth={2} /> End
                </button>
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}
