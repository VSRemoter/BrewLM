import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  FilePlus2,
  GraduationCap,
  Layers,
  ListRestart,
  Loader2,
  Maximize2,
  Minimize2,
  Play,
  RotateCw,
  Wrench,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { isMediaValue, mediaBytes, mediaExt, mediaSrc } from "../lib/blobs";
import { addArtifact, addSource } from "../lib/db";
import { renderMarkdown } from "../lib/markdown";
import { onAsk } from "../lib/selectAsk";
import { getZoom, subscribeZoom } from "../lib/zoom";
import { artifactText, exportName } from "../lib/mentions";
import { countWords, linkCitations } from "../lib/researchPlan";
import { hydrateMermaid } from "../lib/mermaid";
import {
  INTERACTIVE_ERROR_MESSAGE,
  parseInteractive,
  SANDBOX_PAGE,
  SANDBOX_READY,
  SANDBOX_VIEW,
  sandboxDoc,
  STARTUP_ERROR_MS,
  takeFreshPage,
} from "../lib/interactive";
import type { Artifact, Flashcard, QuizQuestion } from "../lib/types";
import { DOC_FORMAT_INFO, documentFile, documentSummary, parseDocument, sheetDisplay, type DocumentData } from "../lib/document";
import { docHtml, sheetHtml, slideHtml, tabColor } from "../lib/docfile/preview";
import { DocIcon } from "./docIcons";
import { SPEAKER_LABEL } from "../lib/tts";
import { fmtItemStorage, useItemStorage } from "../lib/storage";
import { fmtUsageLine, parseOutputUsage } from "../lib/usage";
import { PlayerControls, usePlayer, type ScriptTurn } from "./AudioPlayer";
import MindmapView from "./MindmapView";
import { platform } from "../platform";
import { ankiText } from "../lib/anki";
import { estimateTurnStarts, turnAt } from "../lib/audioTurns";
import { GhostButton, IconButton } from "./ui";

/** Filesystem-safe name for downloads. */

/**
 * An opened Studio output. It takes over the Studio panel (not a popup), so
 * the chat stays usable alongside it; Minimize returns to the Studio tools.
 */
export default function ArtifactView({
  artifact,
  onClose,
  onSourcesChanged,
  onArtifactChanged,
  running = 0,
  dark = false,
  showDetails = false,
  onFixInteractive,
  onOpenArtifact,
}: {
  artifact: Artifact;
  /** Minimize: back to the Studio tools and saved outputs. */
  onClose: () => void;
  onSourcesChanged?: () => void;
  /** The output was edited in place (mind map edits). */
  onArtifactChanged?: () => void;
  /** Studio generations still in progress (shown so they aren't forgotten). */
  running?: number;
  /** The app theme is dark — interactive pages are told so they match. */
  dark?: boolean;
  /** Response details setting: show what the output cost to make. */
  showDetails?: boolean;
  /** Repair an interactive page that failed at runtime; resolves to an error message, or null. */
  onFixInteractive?: (problem: string) => Promise<string | null>;
  /** Open another Studio output in this panel (flashcards just made from a quiz). */
  onOpenArtifact?: (artifact: Artifact) => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [added, setAdded] = useState(false);
  const [copied, setCopied] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  /** Shown over the whole window instead of in the panel. */
  const [expanded, setExpanded] = useState(false);
  // Interactive pages fill the window with the page alone (InteractiveView), and mind maps have their own button.
  const full = expanded && artifact.kind !== "interactive" && artifact.kind !== "mindmap";
  useEffect(() => {
    if (!full) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) setExpanded(false);
    };
    window.addEventListener("keydown", onKey);
    // Asking about a highlight: step aside so the chat's answer is in view.
    const off = onAsk(() => setExpanded(false));
    return () => {
      window.removeEventListener("keydown", onKey);
      off();
    };
  }, [full]);
  const usage = useMemo(() => {
    const u = showDetails ? parseOutputUsage(artifact.usage) : null;
    // No call reported tokens (some local servers): nothing to count.
    return u && u.calls !== 0 ? u : null;
  }, [showDetails, artifact.usage]);
  const storage = useItemStorage("artifact", artifact.id, showDetails, artifact.data);
  const storageLine = storage ? fmtItemStorage(storage) : "";

  /** Copy the output as plain text / markdown. */
  const copy = async () => {
    setExportError(null);
    const text = artifactText(artifact);
    if (!text) {
      setExportError("This output has no text to copy.");
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      setExportError("Couldn't copy to the clipboard.");
    }
  };

  useEffect(() => {
    void hydrateMermaid(rootRef.current);
  }, [artifact.data]);

  /** Push the output into the notebook's Sources panel as readable markdown. */
  const addToSources = async () => {
    setExportError(null);
    const text = artifactText(artifact);
    if (!text) {
      setExportError("This output has no readable text to add as a source.");
      return;
    }
    try {
      await addSource(artifact.notebook_id, "text", artifact.title, text);
      onSourcesChanged?.();
      setAdded(true);
    } catch (e) {
      setExportError(`Couldn't add to sources: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  /** The quiz's missed questions as a new Studio flashcards item (question → right answer), then open it. */
  const missedToCards = async (missed: QuizQuestion[]) => {
    const cards: Flashcard[] = missed.map((q) => {
      const answer = q.options[q.answerIndex] ?? "";
      const card: Flashcard = { front: q.question, back: q.explanation ? `${answer} — ${q.explanation}` : answer };
      if (q.source) card.source = q.source;
      return card;
    });
    const made = await addArtifact(artifact.notebook_id, "flashcards", `Missed: ${artifact.title}`, JSON.stringify(cards));
    onArtifactChanged?.();
    onOpenArtifact?.(made);
  };

  /** Flashcards or a quiz as an Anki import file (anki.ts): File → Import in Anki. */
  const exportAnki = async () => {
    setExportError(null);
    try {
      const items = JSON.parse(artifact.data);
      if (!Array.isArray(items) || items.length === 0) throw new Error("it has no cards");
      await platform.saveFile({
        defaultName: exportName(`${artifact.title} (Anki)`, "txt"),
        filters: [{ name: "Anki import (text)", extensions: ["txt"] }],
        data: ankiText(artifact.kind as "flashcards" | "quiz", items, artifact.title),
      });
    } catch (e) {
      setExportError(`Couldn't export to Anki: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  /** Save the output to disk — audio in its own format (m4a/mp3/wav), documents as their file, everything else as markdown. */
  const download = async () => {
    setExportError(null);
    try {
      if (artifact.kind === "document") {
        const d = parseDocument(artifact.data);
        if (!d) throw new Error("this document's data looks malformed");
        const file = await documentFile(d, artifact.title);
        await platform.saveFile({
          defaultName: exportName(artifact.title, file.ext),
          filters: [{ name: file.filterName, extensions: [file.ext] }],
          data: file.data,
        });
        return;
      }
      if (artifact.kind === "interactive") {
        const page = parseInteractive(artifact.data);
        if (page) {
          await platform.saveFile({
            defaultName: exportName(artifact.title, "html"),
            filters: [{ name: "Web page", extensions: ["html"] }],
            data: page.html,
          });
          return;
        }
      }
      if (artifact.kind === "audio") {
        const parsed = parseAudio(artifact.data);
        if (parsed?.audio) {
          const ext = mediaExt(parsed.audio);
          await platform.saveFile({
            defaultName: exportName(artifact.title, ext),
            filters: [{ name: "Audio", extensions: [ext] }],
            data: await mediaBytes(parsed.audio),
          });
          return;
        }
      }
      const text = artifactText(artifact);
      if (!text) {
        setExportError("Nothing to download — this output has no readable content.");
        return;
      }
      await platform.saveFile({
        defaultName: exportName(artifact.title, "md"),
        filters: [{ name: "Markdown", extensions: ["md"] }],
        data: text,
      });
    } catch (e) {
      setExportError(`Couldn't save: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  return (
    <div
      className={full ? "anim-fade safe-top fixed inset-0 z-50 flex flex-col bg-canvas text-ink" : "anim-fade flex h-full min-h-0 flex-col"}
      role={full ? "dialog" : "region"}
      aria-label={artifact.title}
    >
      <div className={`flex h-11 shrink-0 items-center gap-1 border-b border-edge-soft px-2 ${full ? "bg-panel" : ""}`}>
        {!full && (
          <IconButton onClick={onClose} label="Minimize — back to Studio">
            <Minimize2 size={15} strokeWidth={1.8} />
          </IconButton>
        )}
        <span className="min-w-0 flex-1 truncate px-1 text-[13px] font-semibold tracking-tight" title={artifact.title}>
          {artifact.title}
        </span>
        {running > 0 && (
          <span
            className="flex shrink-0 items-center gap-1 rounded-full bg-hover-soft px-2 py-0.5 text-[10.5px] text-ink-3"
            title={`${running} Studio ${running === 1 ? "tool is" : "tools are"} still generating`}
          >
            <Loader2 size={10} className="animate-spin text-accent" />
            {running}
          </span>
        )}
        {artifact.kind !== "mindmap" && !full && (
          <IconButton onClick={() => setExpanded(true)} label="Full screen">
            <Maximize2 size={15} strokeWidth={1.8} />
          </IconButton>
        )}
        <IconButton onClick={copy} label={copied ? "Copied" : "Copy"}>
          {copied ? <Check size={15} strokeWidth={2.2} className="text-ok" /> : <Copy size={15} strokeWidth={1.8} />}
        </IconButton>
        <IconButton onClick={addToSources} label={added ? "Added to sources" : "Add to sources"}>
          {added ? (
            <Check size={15} strokeWidth={2.2} className="text-ok" />
          ) : (
            <FilePlus2 size={15} strokeWidth={1.8} />
          )}
        </IconButton>
        {(artifact.kind === "flashcards" || artifact.kind === "quiz") && (
          <IconButton onClick={exportAnki} label="Export to Anki…">
            <GraduationCap size={15} strokeWidth={1.8} />
          </IconButton>
        )}
        <IconButton onClick={download} label={artifact.kind === "document" ? "Download file…" : "Download…"}>
          <Download size={15} strokeWidth={1.8} />
        </IconButton>
        {full && (
          <IconButton onClick={() => setExpanded(false)} label="Exit full screen (Esc)">
            <X size={16} strokeWidth={1.8} />
          </IconButton>
        )}
      </div>
      {exportError && (
        <p className="mx-3 mt-3 rounded-lg border border-danger-edge bg-danger-bg px-3 py-2 text-[12px] leading-snug text-danger">
          {exportError}
        </p>
      )}
      {artifact.kind === "mindmap" ? (
        <div className="min-h-0 flex-1">
          <MindmapView
            artifactId={artifact.id}
            title={artifact.title}
            data={artifact.data}
            onSaved={onArtifactChanged}
          />
        </div>
      ) : artifact.kind === "interactive" ? (
        <InteractiveView
          title={artifact.title}
          data={artifact.data}
          dark={dark}
          expanded={expanded}
          onExpandedChange={setExpanded}
          onFix={onFixInteractive}
        />
      ) : (
        <div ref={rootRef} data-select-ask className={`min-h-0 flex-1 overflow-y-auto ${full ? "px-5 py-8 md:px-10" : "px-4 py-4"}`}>
          <div className={full ? `mx-auto w-full ${fullWidth(artifact)}` : "contents"}>
          {artifact.kind === "flashcards" && <FlashcardView data={artifact.data} />}
          {artifact.kind === "quiz" && <QuizView data={artifact.data} onMissedCards={missedToCards} />}
          {artifact.kind === "notes" && (
            <pre className="whitespace-pre-wrap text-[13px] leading-relaxed">{artifact.data}</pre>
          )}
          {artifact.kind === "report" && (
            <div
              className="md text-[13.5px] leading-relaxed"
              dangerouslySetInnerHTML={{ __html: renderMarkdown(artifact.data) }}
            />
          )}
          {artifact.kind === "research" && <ResearchView data={artifact.data} title={artifact.title} />}
          {artifact.kind === "audio" && <AudioView id={artifact.id} title={artifact.title} data={artifact.data} />}
          {artifact.kind === "document" && <DocumentView data={artifact.data} title={artifact.title} onDownload={download} full={full} />}
          </div>
        </div>
      )}
      {(usage || storageLine) && (
        <div className="shrink-0 border-t border-edge-soft px-3 py-1.5 text-[10.5px] text-ink-3">
          {usage && <span title="Tokens and cost to generate this output, revisions included">{fmtUsageLine({ ...usage, servedBy: undefined, ...(usage.plan ? { costUsd: undefined } : {}) })}</span>}
          {usage && storageLine && " · "}
          {storageLine && (
            <span title="Space this output takes, files included; Sync storage is what counts toward your Sync limit">
              {storageLine}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

/** Full screen: how wide the content may get, so lines of text stay readable while slides and sheets use the room. */
function fullWidth(a: Artifact): string {
  if (a.kind !== "document") return "max-w-[780px]";
  const format = parseDocument(a.data)?.format;
  return format === "xlsx" ? "max-w-none" : format === "pptx" ? "max-w-[1100px]" : format === "pdf" ? "max-w-[960px]" : "max-w-[860px]";
}

/* ------------------------------ Interactive ------------------------------ */

/** Numbers each new version of an interactive page (keys the web frame). */
let docCount = 0;

/**
 * An AI-built page in a sandboxed iframe: scripts run, but with an opaque
 * origin (no access to the app, its storage or keys) and no network (the
 * frame's own CSP, and sandboxDoc's). Full screen reuses the same iframe —
 * it's restyled as an overlay, not remounted — so the page keeps its state.
 */
function InteractiveView({
  title,
  data,
  dark,
  expanded,
  onExpandedChange,
  onFix,
}: {
  title: string;
  data: string;
  dark: boolean;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  onFix?: (problem: string) => Promise<string | null>;
}) {
  const page = useMemo(() => parseInteractive(data), [data]);
  /** The app's Text size: the frame cancels it (see sandboxDoc) and the page applies it itself. */
  const zoom = useSyncExternalStore(subscribeZoom, getZoom);
  /** Theme and Text size at the moment the page (re)loads; later changes are posted to it (SANDBOX_VIEW). */
  const view = useRef({ dark, zoom });
  view.current = { dark, zoom };
  /** The page is posted to the frame (platform.sandboxUrl) when it's ready; a new page reloads the frame. */
  const html = page?.html ?? "";
  const docId = useMemo(() => ++docCount, [html]);
  const htmlRef = useRef(html);
  htmlRef.current = html;
  const frameRef = useRef<HTMLIFrameElement>(null);
  /** Bumped to restart the page from scratch. */
  const [run, setRun] = useState(0);
  /** First runtime error the page reported (later ones are usually knock-on effects). */
  const [problem, setProblem] = useState<string | null>(null);
  const [fixing, setFixing] = useState(false);
  const [fixError, setFixError] = useState<string | null>(null);
  /** When the current page was handed to the frame, and whether it was fresh (takeFreshPage). */
  const loaded = useRef({ at: 0, fresh: false });

  // A new version of the page (fixed or revised) or a restart starts clean.
  useEffect(() => setProblem(null), [html, run]);

  // A theme or Text size change restyles the running page instead of reloading it.
  useEffect(() => {
    frameRef.current?.contentWindow?.postMessage({ type: SANDBOX_VIEW, dark, zoom }, "*");
  }, [dark, zoom]);

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.source !== frameRef.current?.contentWindow) return;
      const msg = e.data as { type?: unknown; message?: unknown } | null;
      if (msg?.type === SANDBOX_READY) {
        loaded.current = { at: Date.now(), fresh: takeFreshPage(htmlRef.current) };
        (e.source as Window).postMessage(
          { type: SANDBOX_PAGE, html: sandboxDoc(htmlRef.current, view.current.dark, view.current.zoom) },
          "*"
        );
      } else if (msg?.type === INTERACTIVE_ERROR_MESSAGE && typeof msg.message === "string") {
        const message = msg.message;
        setProblem((cur) => cur ?? message);
        // A page just built that fails as it starts: fix it once, without waiting for a click.
        const l = loaded.current;
        if (l.fresh && Date.now() - l.at < STARTUP_ERROR_MS) {
          l.fresh = false;
          autoFix.current(message);
        }
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  useEffect(() => {
    if (!expanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onExpandedChange(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [expanded, onExpandedChange]);

  const runFix = async (problem: string) => {
    if (!onFix) return;
    setFixing(true);
    setFixError(null);
    const err = await onFix(problem);
    setFixing(false);
    setFixError(err);
  };
  const autoFix = useRef(runFix);
  autoFix.current = runFix;

  if (!page) return <ParseError />;

  const fix = () => (problem ? runFix(problem) : Promise.resolve());

  return (
    <div
      className={
        expanded
          ? "anim-fade fixed inset-0 z-50 flex flex-col bg-canvas"
          : "flex min-h-0 flex-1 flex-col"
      }
      role={expanded ? "dialog" : undefined}
      aria-label={expanded ? title : undefined}
    >
      {expanded && (
        <div className="flex h-11 shrink-0 items-center gap-1 border-b border-edge-soft bg-panel px-3">
          <span className="min-w-0 flex-1 truncate text-[13px] font-semibold tracking-tight">{title}</span>
          <IconButton onClick={() => setRun((n) => n + 1)} label="Restart">
            <RotateCw size={14} strokeWidth={1.8} />
          </IconButton>
          <IconButton onClick={() => onExpandedChange(false)} label="Exit full screen (Esc)">
            <X size={16} strokeWidth={1.8} />
          </IconButton>
        </div>
      )}
      {problem && (
        <div className="mx-3 mt-3 flex items-start gap-2 rounded-lg border border-danger-edge bg-danger-bg px-3 py-2 text-[12px] leading-snug text-danger">
          <span className="min-w-0 flex-1">
            This page hit an error: <span className="font-mono text-[11px]">{problem}</span>
            {fixError && <span className="mt-1 block">{fixError}</span>}
          </span>
          {onFix && (
            <button
              onClick={() => void fix()}
              disabled={fixing}
              className="flex shrink-0 items-center gap-1 rounded-md border border-danger-edge px-2 py-0.5 font-medium transition-colors hover:bg-panel disabled:opacity-60"
            >
              {fixing ? <Loader2 size={11} className="animate-spin" /> : <Wrench size={11} />}
              {fixing ? "Fixing…" : "Fix with AI"}
            </button>
          )}
        </div>
      )}
      <iframe
        key={`${run}:${docId}`}
        ref={frameRef}
        title={title}
        src={platform.sandboxUrl()}
        sandbox="allow-scripts"
        style={{ zoom: 1 / zoom }}
        className="min-h-0 w-full flex-1 border-0 bg-canvas"
      />
      {!expanded && (
        <p className="shrink-0 border-t border-edge-soft px-3 py-1.5 text-[11px] text-ink-3">
          Tip: open it full screen for the best view.{" "}
          <button onClick={() => setRun((n) => n + 1)} className="underline hover:text-ink">
            Restart
          </button>
        </p>
      )}
    </div>
  );
}

/* ------------------------------ Flashcards ------------------------------ */

function FlashcardView({ data }: { data: string }) {
  const cards: Flashcard[] = useMemo(() => {
    try {
      const parsed = JSON.parse(data);
      return Array.isArray(parsed) ? parsed.filter((c) => c?.front && c?.back) : [];
    } catch {
      return [];
    }
  }, [data]);

  const [index, setIndex] = useState(0);
  const [flipped, setFlipped] = useState(false);

  if (cards.length === 0) return <ParseError />;

  const card = cards[Math.min(index, cards.length - 1)];
  const go = (dir: number) => {
    setFlipped(false);
    setIndex((i) => Math.max(0, Math.min(cards.length - 1, i + dir)));
  };

  return (
    <div className="flex flex-col items-center gap-4">
      <button
        onClick={() => setFlipped((f) => !f)}
        className="flex min-h-44 w-full cursor-pointer items-center justify-center rounded-2xl border border-edge bg-canvas p-8 text-center transition-colors hover:border-ink-3"
      >
        <div>
          <p className="mb-2 text-[10.5px] font-semibold uppercase tracking-widest text-ink-3">
            {flipped ? "Answer" : "Card"}
          </p>
          <p className="mx-auto max-w-md text-[15px] leading-relaxed">
            {flipped ? card.back : card.front}
          </p>
          {flipped && card.source && <p className="mx-auto mt-3 max-w-md text-[11.5px] text-ink-3">Source: {card.source}</p>}
        </div>
      </button>
      <div className="flex items-center gap-3">
        <IconButton onClick={() => go(-1)} label="Previous card">
          <ChevronLeft size={15} />
        </IconButton>
        <span className="min-w-14 text-center text-[12px] tabular-nums text-ink-3">
          {Math.min(index, cards.length - 1) + 1} / {cards.length}
        </span>
        <IconButton onClick={() => go(1)} label="Next card">
          <ChevronRight size={15} />
        </IconButton>
        <IconButton onClick={() => setFlipped((f) => !f)} label="Flip card">
          <RotateCw size={13} />
        </IconButton>
      </div>
      <p className="text-[11.5px] text-ink-3">Click the card to flip it.</p>
    </div>
  );
}

/* --------------------------------- Quiz --------------------------------- */

function QuizView({ data, onMissedCards }: { data: string; onMissedCards?: (missed: QuizQuestion[]) => Promise<void> }) {
  const all: QuizQuestion[] = useMemo(() => {
    try {
      const parsed = JSON.parse(data);
      return Array.isArray(parsed)
        ? parsed.filter((q) => q?.question && Array.isArray(q?.options))
        : [];
    } catch {
      return [];
    }
  }, [data]);

  /** This round's questions: the whole quiz, or the ones missed last time ("Retry missed"). */
  const [round, setRound] = useState<QuizQuestion[] | null>(null);
  const questions = round ?? all;
  const [index, setIndex] = useState(0);
  const [picked, setPicked] = useState<number | null>(null);
  const [score, setScore] = useState(0);
  const [missed, setMissed] = useState<QuizQuestion[]>([]);
  const [done, setDone] = useState(false);
  const [cards, setCards] = useState<"making" | "error" | null>(null);

  if (questions.length === 0) return <ParseError />;

  const q = questions[Math.min(index, questions.length - 1)];
  const clampedIdx = Math.min(index, questions.length - 1);
  const correct = q.answerIndex;

  const choose = (i: number) => {
    if (picked !== null) return;
    setPicked(i);
    if (i === correct) setScore((s) => s + 1);
    else setMissed((m) => [...m, q]);
  };

  const next = () => {
    if (clampedIdx + 1 >= questions.length) {
      setDone(true);
      return;
    }
    setIndex(clampedIdx + 1);
    setPicked(null);
  };

  const restart = (only: QuizQuestion[] | null = null) => {
    setRound(only);
    setIndex(0);
    setPicked(null);
    setScore(0);
    setMissed([]);
    setDone(false);
    setCards(null);
  };

  const makeCards = async () => {
    if (!onMissedCards) return;
    setCards("making");
    try {
      await onMissedCards(missed);
    } catch {
      setCards("error");
    }
  };

  if (done) {
    const pct = Math.round((score / questions.length) * 100);
    return (
      <div className="flex flex-col items-center gap-3 py-6 text-center">
        <div className="flex h-14 w-14 items-center justify-center rounded-full bg-accent">
          <Check size={22} strokeWidth={2.2} className="text-accent-ink" />
        </div>
        <p className="text-[18px] font-semibold tracking-tight">
          {score} / {questions.length} correct
        </p>
        <p className="text-[13px] text-ink-3">
          {round && "Just the ones you missed · "}
          {pct >= 80 ? "Excellent — you know this material well." : pct >= 50 ? "Solid. Review the weak spots and retake." : "Worth another pass through your sources."}
        </p>
        <GhostButton onClick={() => restart()}>Retake quiz</GhostButton>
        {missed.length > 0 && (
          <div className="flex flex-wrap justify-center gap-2">
            <button
              onClick={() => restart(missed)}
              className="flex items-center gap-1.5 rounded-full border border-edge px-3 py-1.5 text-[12px] font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink"
            >
              <ListRestart size={12.5} strokeWidth={1.9} /> Retry missed ({missed.length})
            </button>
            {onMissedCards && (
              <button
                onClick={() => void makeCards()}
                disabled={cards === "making"}
                className="flex items-center gap-1.5 rounded-full border border-edge px-3 py-1.5 text-[12px] font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink disabled:opacity-50"
              >
                {cards === "making" ? <Loader2 size={12.5} className="animate-spin" /> : <Layers size={12.5} strokeWidth={1.9} />}
                Make flashcards from missed
              </button>
            )}
          </div>
        )}
        {cards === "error" && <p className="text-[12px] text-danger">Couldn't save the flashcards — try again.</p>}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between text-[11.5px] text-ink-3">
        <span className="tabular-nums">
          Question {clampedIdx + 1} of {questions.length}
        </span>
        <span className="tabular-nums">Score: {score}</span>
      </div>
      <div className="h-1 overflow-hidden rounded-full bg-hover">
        <div
          className="h-full rounded-full bg-accent transition-all"
          style={{ width: `${((clampedIdx + (picked !== null ? 1 : 0)) / questions.length) * 100}%` }}
        />
      </div>
      <p className="text-[14.5px] font-medium leading-relaxed">{q.question}</p>
      <div className="flex flex-col gap-2">
        {q.options.map((opt, i) => {
          const isCorrect = i === correct;
          const isPicked = i === picked;
          let cls = "border-edge bg-panel hover:border-ink-3";
          if (picked !== null) {
            if (isCorrect) cls = "border-ok-edge bg-ok-bg";
            else if (isPicked) cls = "border-danger-edge bg-danger-bg";
            else cls = "border-edge-soft bg-panel opacity-60";
          }
          return (
            <button
              key={i}
              onClick={() => choose(i)}
              disabled={picked !== null}
              className={`flex items-center gap-3 rounded-xl border px-3.5 py-2.5 text-left text-[13px] transition-colors ${cls}`}
            >
              <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-edge text-[11px] font-medium text-ink-3">
                {String.fromCharCode(65 + i)}
              </span>
              {opt}
            </button>
          );
        })}
      </div>
      {picked !== null && (
        <div className="anim-fade-up">
          {(q.explanation || q.source) && (
            <p className="mb-3 rounded-lg bg-canvas px-3.5 py-2.5 text-[12.5px] leading-relaxed text-ink-2">
              {q.explanation}
              {q.source && <span className="mt-1 block text-[11.5px] text-ink-3">Source: {q.source}</span>}
            </p>
          )}
          <div className="flex justify-end">
            <GhostButton onClick={next}>
              {clampedIdx + 1 >= questions.length ? "See results" : "Next question"}
            </GhostButton>
          </div>
        </div>
      )}
    </div>
  );
}

function ParseError() {
  return (
    <p className="py-6 text-center text-[13px] text-ink-3">
      This artifact couldn't be displayed — its data looks malformed.
    </p>
  );
}

/* ----------------------------- Research view ------------------------------ */

interface ResearchData {
  md: string;
  /** Pages read. */
  sources: { title: string; url: string }[];
  /** The numbered sources; url "" is one of the notebook's. Older reports number the pages read. */
  cited: { title: string; url: string }[];
  words: number;
}

/** Headings before a contents list is worth showing. */
const CONTENTS_MIN = 5;

function ResearchView({ data, title }: { data: string; title: string }) {
  const [saving, setSaving] = useState<"docx" | "pdf" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const body = useRef<HTMLDivElement>(null);
  const parsed = useMemo((): ResearchData | null => {
    try {
      const d = JSON.parse(data);
      if (typeof d?.md !== "string") return null;
      const web = (v: unknown, own = false) =>
        Array.isArray(v)
          ? v.filter(
              (s: unknown): s is { title: string; url: string } =>
                !!s &&
                typeof (s as { url?: unknown }).url === "string" &&
                (/^https?:\/\//.test((s as { url: string }).url) || (own && (s as { url: string }).url === ""))
            )
          : [];
      const sources = web(d.sources);
      return { md: d.md, sources, cited: Array.isArray(d.cited) ? web(d.cited, true) : sources, words: Number(d.words) || countWords(d.md) };
    } catch {
      return null;
    }
  }, [data]);
  // A citation opens the page it names.
  const html = useMemo(() => (parsed ? linkCitations(renderMarkdown(parsed.md), parsed.cited) : ""), [parsed]);
  const contents = useMemo(
    () => (parsed ? [...parsed.md.replace(/```[\s\S]*?```/g, "").matchAll(/^##\s+(.+)$/gm)].map((m) => m[1].replace(/[*_`]/g, "").trim()) : []),
    [parsed]
  );

  if (!parsed) return <ParseError />;

  const save = async (format: "docx" | "pdf") => {
    setSaving(format);
    setError(null);
    try {
      const markdown = /^#\s/m.test(parsed.md) ? parsed.md : `# ${title}\n\n${parsed.md}`;
      const file = await documentFile({ format, prompt: "", markdown, style: { pageNumbers: true } }, title);
      await platform.saveFile({
        defaultName: exportName(title, file.ext),
        filters: [{ name: file.filterName, extensions: [file.ext] }],
        data: file.data,
      });
    } catch (e) {
      setError(`Couldn't save: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSaving(null);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-edge-soft bg-canvas px-3 py-2.5">
        <span className="min-w-0 grow basis-44 text-[12px] text-ink-3">
          {parsed.words.toLocaleString()} words · {parsed.sources.length} {parsed.sources.length === 1 ? "page" : "pages"} read
        </span>
        {(["pdf", "docx"] as const).map((f) => (
          <GhostButton key={f} onClick={() => void save(f)} disabled={saving !== null}>
            {saving === f ? <Loader2 size={12} className="mr-1.5 inline animate-spin" /> : <Download size={12} className="mr-1.5 inline" />}
            {f === "pdf" ? "PDF" : "Word"}
          </GhostButton>
        ))}
      </div>
      {error && <p className="rounded-lg border border-danger-edge bg-danger-bg px-3 py-2 text-[12px] leading-snug text-danger">{error}</p>}
      {contents.length >= CONTENTS_MIN && (
        <details className="rounded-xl bg-hover-soft px-3.5 py-2.5 text-[12.5px]">
          <summary className="cursor-pointer select-none font-medium text-ink-2">Contents</summary>
          <ol className="mt-2 flex list-decimal flex-col gap-1 pl-5 text-ink-2">
            {contents.map((h, i) => (
              <li key={i}>
                <button
                  type="button"
                  onClick={() => body.current?.querySelectorAll("h2")[i]?.scrollIntoView({ behavior: "smooth", block: "start" })}
                  className="text-left hover:text-ink hover:underline"
                >
                  {h}
                </button>
              </li>
            ))}
          </ol>
        </details>
      )}
      <div ref={body} className="md text-[13.5px] leading-relaxed" dangerouslySetInnerHTML={{ __html: html }} />
      {parsed.sources.length > 0 && (
        <div className="rounded-xl border border-edge-soft bg-canvas p-3.5">
          <p className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-ink-3">
            Pages read · {parsed.sources.length}
          </p>
          <ol className="list-decimal pl-4 text-[12px] leading-relaxed">
            {parsed.sources.map((s, i) => (
              <li key={i} className="truncate">
                <a href={s.url} target="_blank" rel="noreferrer" title={s.url}>
                  {s.title}
                </a>
              </li>
            ))}
          </ol>
        </div>
      )}
    </div>
  );
}

/* ------------------------------ Audio view ------------------------------ */

interface AudioData {
  audio: string | null;
  script: ScriptTurn[];
  note?: string;
}

function parseAudio(data: string): AudioData | null {
  try {
    const d = JSON.parse(data);
    if (!Array.isArray(d?.script) || d.script.length === 0) return null;
    const script: ScriptTurn[] = d.script
      .filter(
        (t: unknown) =>
          t && typeof t === "object" && "text" in (t as object) && typeof (t as { text: unknown }).text === "string" && (t as { text: string }).text.trim()
      )
      .map((t: { speaker?: unknown; text: string }) => ({
        speaker: String(t.speaker).toLowerCase() === "sam" ? ("Sam" as const) : ("Alex" as const),
        text: t.text.trim(),
      }));
    if (script.length === 0) return null;
    return {
      audio: isMediaValue(d.audio) ? d.audio : null,
      script,
      note: typeof d.note === "string" ? d.note : undefined,
    };
  } catch {
    return null;
  }
}

const SPEECH_OK = typeof window !== "undefined" && "speechSynthesis" in window;

/**
 * The overview's player + script. Playback lives in the app-wide player, so it
 * outlives this modal. Click a turn to play from it; the turn playing is
 * highlighted. Audio files keep no per-turn timings, so turn starts are
 * estimated from text length (audioTurns.ts).
 */
function AudioView({ id, title, data }: { id: string; title: string; data: string }) {
  const parsed = useMemo(() => parseAudio(data), [data]);
  const player = usePlayer();
  const { setOpenId } = player;

  // While this modal is open the mini player steps aside for this track.
  useEffect(() => {
    setOpenId(id);
    return () => setOpenId(null);
  }, [id, setOpenId]);

  const loaded = player.track?.id === id;
  const audio = parsed?.audio ?? null;
  const script = parsed?.script;
  const length = loaded && audio ? player.length : 0;
  const starts = useMemo(() => (script && length > 0 ? estimateTurnStarts(script, length) : null), [script, length]);
  const current = !loaded ? null : audio ? (starts ? turnAt(starts, player.position) : null) : player.line;

  /** A turn clicked before the audio's length was known: jump there once it is. */
  const pendingRef = useRef<number | null>(null);
  useEffect(() => {
    const turn = pendingRef.current;
    if (turn == null || !starts) return;
    pendingRef.current = null;
    player.seek(starts[turn]);
  }, [starts, player]);

  // Keep the turn playing in view, gently: only when it changes, only if it's
  // out of sight, and not while the user is scrolling the transcript themselves.
  const turnRefs = useRef<(HTMLParagraphElement | null)[]>([]);
  const userScrollAt = useRef(0);
  useEffect(() => {
    const mark = () => (userScrollAt.current = Date.now());
    window.addEventListener("wheel", mark, { passive: true });
    window.addEventListener("touchmove", mark, { passive: true });
    return () => {
      window.removeEventListener("wheel", mark);
      window.removeEventListener("touchmove", mark);
    };
  }, []);
  useEffect(() => {
    if (current == null || !player.playing || Date.now() - userScrollAt.current < 4000) return;
    turnRefs.current[current]?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current]);

  if (!parsed || !script) return <ParseError />;
  const { note } = parsed;
  const track = { id, title, src: audio ? mediaSrc(audio) : null, script };
  const start = () => player.play(track);
  const canPlay = !!audio || SPEECH_OK;

  const playTurn = (i: number) => {
    // A drag that selected text isn't a click on the turn.
    if (window.getSelection()?.toString()) return;
    if (!audio) return player.play(track, i);
    if (!loaded || !starts) {
      pendingRef.current = i;
      if (!loaded) player.play(track);
      return;
    }
    player.seek(starts[i]);
    if (!player.playing) player.toggle();
  };

  return (
    <div className="flex flex-col gap-3">
      {loaded ? (
        <div>
          <PlayerControls />
          <p className="mt-1.5 text-[11px] text-ink-3">
            {audio ? "Keeps playing if you minimize or close this — the player stays on screen." : `Read with your device's voices${note ? ` · ${note}` : ""} — keeps playing if you minimize this.`}
            {" "}Click a line to play from there.
          </p>
        </div>
      ) : canPlay ? (
        <div className="flex items-center gap-3">
          <GhostButton onClick={start}>
            <Play size={11} className="mr-1.5 inline" /> {audio ? "Play" : "Play with system voices"}
          </GhostButton>
          <span className="text-[11px] text-ink-3">
            {audio ? "Synthesized audio overview" : `Played locally with your device's voices${note ? ` · ${note}` : ""}`}
          </span>
        </div>
      ) : (
        <p className="text-[11px] text-ink-3">
          Read-only script — speech playback isn't available here.
        </p>
      )}

      <div className="rounded-xl border border-edge-soft bg-canvas p-2">
        {script.map((t, i) => (
          <p
            key={i}
            ref={(el) => {
              turnRefs.current[i] = el;
            }}
            onClick={canPlay ? () => playTurn(i) : undefined}
            onKeyDown={canPlay ? (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), playTurn(i)) : undefined}
            role={canPlay ? "button" : undefined}
            tabIndex={canPlay ? 0 : undefined}
            title={canPlay ? "Play from here" : undefined}
            aria-current={current === i ? "true" : undefined}
            className={`rounded-md px-1.5 py-0.5 text-[12.5px] leading-relaxed transition-colors duration-300 ${
              current === i ? "bg-hover-soft" : ""
            } ${canPlay ? "cursor-pointer hover:bg-hover-soft/60" : ""}`}
          >
            <span className={`font-semibold ${t.speaker === "Alex" ? "text-accent" : "text-ink"}`}>
              {SPEAKER_LABEL[t.speaker]}:
            </span>{" "}
            <span className="text-ink-2">{t.text}</span>
          </p>
        ))}
      </div>
    </div>
  );
}

/* ------------------------------ Document view ----------------------------- */

/**
 * A document's preview, drawn by the same code and in the same look as its
 * file (docfile/preview.ts): Word on its page in its fonts and colors,
 * slides in the deck's theme with their speaker notes, sheets with their
 * styles and formulas worked out. PDFs show their real pages, typeset.
 * Markdown files show as formatted text. Download saves the real file.
 */
function DocumentView({
  data,
  title,
  onDownload,
  full = false,
}: {
  data: string;
  title: string;
  onDownload: () => Promise<void>;
  /** Shown over the whole window: PDF pages are drawn larger. */
  full?: boolean;
}) {
  const doc = useMemo(() => parseDocument(data), [data]);
  const [saving, setSaving] = useState(false);
  if (!doc) return <ParseError />;
  const info = DOC_FORMAT_INFO[doc.format];
  const save = async () => {
    setSaving(true);
    try {
      await onDownload();
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-3 rounded-xl border border-edge-soft bg-canvas px-3 py-2.5">
        <DocIcon format={doc.format} size={22} className="shrink-0" />
        <span className="min-w-0 flex-1">
          <span className="block text-[12.5px] font-semibold">{info.long}</span>
          <span className="block truncate text-[11px] text-ink-3">
            .{info.ext} · {documentSummary(doc)}
          </span>
        </span>
        <GhostButton onClick={() => void save()} disabled={saving}>
          {saving ? <Loader2 size={12} className="mr-1.5 inline animate-spin" /> : <Download size={12} className="mr-1.5 inline" />}
          Download .{info.ext}
        </GhostButton>
      </div>
      {doc.prompt && (
        <details className="rounded-lg bg-hover-soft px-3 py-2 text-[12px] text-ink-3">
          <summary className="cursor-pointer select-none">What it was asked to do</summary>
          <p className="mt-1.5 whitespace-pre-wrap leading-relaxed text-ink-2">{doc.prompt}</p>
        </details>
      )}
      {doc.format === "pptx" ? (
        <SlidesPreview doc={doc} />
      ) : doc.format === "xlsx" ? (
        <SheetsPreview doc={doc} />
      ) : doc.format === "docx" ? (
        <div className="text-[13.5px] text-black" dangerouslySetInnerHTML={{ __html: docHtml(doc.markdown ?? "", doc.style) }} />
      ) : doc.format === "pdf" ? (
        <PdfPreview doc={doc} title={title} width={full ? 960 : 720} />
      ) : (
        <div className="md text-[13.5px] leading-relaxed" dangerouslySetInnerHTML={{ __html: renderMarkdown(doc.markdown ?? "") }} />
      )}
    </div>
  );
}

/** A PDF's pages as the file draws them: typeset here, then drawn by pdf.js. */
function PdfPreview({ doc, title, width }: { doc: DocumentData; title: string; width: number }) {
  const [pages, setPages] = useState<string[]>([]);
  const [count, setCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let stop = false;
    const urls: string[] = [];
    setPages([]);
    setCount(0);
    setError(null);
    // A short wait, so a document that's still changing isn't typeset at every step.
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const file = await documentFile(doc, title);
          if (stop || typeof file.data === "string") return;
          const { renderPdfPages } = await import("../lib/docfile/pdf/render");
          await renderPdfPages(
            file.data,
            width,
            (url, _i, n) => {
              urls.push(url);
              setCount(n);
              setPages(urls.slice());
            },
            () => stop
          );
        } catch (e) {
          if (!stop) setError(e instanceof Error ? e.message : String(e));
        }
      })();
    }, 250);
    return () => {
      stop = true;
      clearTimeout(timer);
      urls.forEach((u) => URL.revokeObjectURL(u));
    };
  }, [doc, title, width]);
  if (error)
    return (
      <div className="flex flex-col gap-3">
        <p className="rounded-lg bg-hover-soft px-3 py-2 text-[12px] text-ink-3">Couldn't draw the pages here ({error}). The text is below; Download still makes the PDF.</p>
        <div className="md text-[13.5px] leading-relaxed" dangerouslySetInnerHTML={{ __html: renderMarkdown(doc.markdown ?? "") }} />
      </div>
    );
  return (
    <div className="flex flex-col items-center gap-4">
      {pages.map((url, i) => (
        <img key={url} src={url} alt={`Page ${i + 1} of ${count}`} style={{ maxWidth: width }} className="w-full rounded-sm bg-white shadow-[0_1px_4px_rgba(0,0,0,0.18)]" />
      ))}
      {(!count || pages.length < count) && (
        <span className="flex items-center gap-2 py-6 text-[12px] text-ink-3">
          <Loader2 size={13} className="animate-spin" />
          {count ? `Drawing page ${pages.length + 1} of ${count}…` : "Typesetting…"}
        </span>
      )}
    </div>
  );
}

function SlidesPreview({ doc }: { doc: DocumentData }) {
  const slides = doc.slides ?? [];
  const html = useMemo(() => slides.map((s, i) => slideHtml(s, i + 1, doc.theme)), [slides, doc.theme]);
  return (
    <div className="flex flex-col gap-4">
      {slides.map((s, i) => (
        <div key={i} className="flex flex-col gap-1.5">
          <span className="text-[10.5px] font-semibold uppercase tracking-wide text-ink-3">Slide {i + 1}</span>
          <div className="overflow-hidden rounded-lg border border-edge-soft shadow-sm" dangerouslySetInnerHTML={{ __html: html[i] }} />
          {s.notes && (
            <details className="text-[12px] text-ink-3">
              <summary className="cursor-pointer select-none">Speaker notes</summary>
              <p className="mt-1 whitespace-pre-wrap leading-relaxed text-ink-2">{s.notes}</p>
            </details>
          )}
        </div>
      ))}
    </div>
  );
}

function SheetsPreview({ doc }: { doc: DocumentData }) {
  const sheets = doc.sheets ?? [];
  const shown = useMemo(() => sheetDisplay(sheets), [sheets]);
  const [tab, setTab] = useState(0);
  const i = Math.min(tab, sheets.length - 1);
  const sheet = sheets[i];
  const html = useMemo(() => (sheet ? sheetHtml(sheet, shown[i], doc.sheetStyle) : ""), [sheet, shown, i, doc.sheetStyle]);
  if (!sheet) return <ParseError />;
  return (
    <div className="flex flex-col gap-2">
      {sheets.length > 1 && (
        <div className="flex flex-wrap gap-1" role="tablist">
          {sheets.map((sh, k) => {
            const color = tabColor(sh, doc.sheetStyle);
            return (
              <button
                key={k}
                role="tab"
                aria-selected={k === i}
                onClick={() => setTab(k)}
                style={color ? { boxShadow: `inset 0 -2px 0 #${color}` } : undefined}
                className={`rounded-md px-2.5 py-1 text-[12px] font-medium transition-colors ${
                  k === i ? "bg-accent text-accent-ink" : "bg-hover-soft text-ink-3 hover:text-ink"
                }`}
              >
                {sh.name}
              </button>
            );
          })}
        </div>
      )}
      <div className="brew-sheet-wrap overflow-auto rounded-lg border border-edge-soft bg-white" dangerouslySetInnerHTML={{ __html: html }} />
      <p className="text-[11px] text-ink-3">Hover a calculated cell to see its formula. Excel and Numbers keep them live.</p>
    </div>
  );
}
