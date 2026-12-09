/**
 * The "i" beside a Studio output (Response details on): hover or click it for
 * the model, prompt, time and cost behind the output. Long prompts sit in a
 * short scrolling box that can be opened up or copied, so the card never
 * grows past the window.
 */
import { Check, Copy, Info } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  detailsCost,
  detailsDuration,
  detailsFootnote,
  detailsModels,
  detailsTokens,
  UNKNOWN,
  type DetailValue,
} from "../lib/outputDetails";
import { TTS_PROVIDER_LABELS } from "../lib/settings";
import { hasOutputDetails, parseOutputUsage, type OutputPrompt, type OutputUsage } from "../lib/usage";
import type { Artifact } from "../lib/types";

const CARD_WIDTH = 340;
/** Time to move from the icon onto the card before it closes. */
const CLOSE_DELAY = 180;
const OPEN_DELAY = 120;

export default function OutputInfo({ artifact }: { artifact: Artifact }) {
  const [open, setOpen] = useState(false);
  /** Opened by a click: stays until a click elsewhere or Escape. */
  const [pinned, setPinned] = useState(false);
  const [pos, setPos] = useState<{ left: number; top?: number; bottom?: number; maxHeight: number } | null>(null);
  const iconRef = useRef<HTMLButtonElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const timer = useRef<number | undefined>(undefined);

  const clearTimer = () => window.clearTimeout(timer.current);
  const show = (delay = OPEN_DELAY) => {
    clearTimer();
    timer.current = window.setTimeout(() => setOpen(true), delay);
  };
  const hide = useCallback(() => {
    clearTimer();
    timer.current = window.setTimeout(() => {
      setOpen(false);
      setPinned(false);
    }, CLOSE_DELAY);
  }, []);
  const close = useCallback(() => {
    clearTimer();
    setOpen(false);
    setPinned(false);
  }, []);

  useEffect(() => clearTimer, []);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const b = iconRef.current;
    if (!b) return;
    const r = b.getBoundingClientRect();
    // The app zooms the whole page (Settings → Text size): convert measured
    // pixels by the scale actually seen, as SelectMenu does.
    const k = b.offsetWidth ? r.width / b.offsetWidth : 1;
    const vw = window.innerWidth / k;
    const vh = window.innerHeight / k;
    const width = Math.min(CARD_WIDTH, vw - 16);
    // Right edge lined up with the icon, kept inside the window.
    const left = Math.max(8, Math.min(r.right / k - width, vw - width - 8));
    const below = vh - r.bottom / k - 12;
    const above = r.top / k - 12;
    setPos(
      below >= 320 || below >= above
        ? { left, top: r.bottom / k + 4, maxHeight: Math.max(160, below) }
        : { left, bottom: vh - r.top / k + 4, maxHeight: Math.max(160, above) }
    );
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!cardRef.current?.contains(t) && !iconRef.current?.contains(t)) close();
    };
    // Scrolling the list would leave the card behind; scrolling inside it is fine.
    const onScroll = (e: Event) => {
      if (!cardRef.current?.contains(e.target as Node)) close();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onDown);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", close);
    };
  }, [open, close]);

  return (
    <>
      <button
        ref={iconRef}
        type="button"
        onMouseEnter={() => show()}
        onMouseLeave={() => !pinned && hide()}
        onFocus={() => show(0)}
        onBlur={(e) => {
          if (!pinned && !cardRef.current?.contains(e.relatedTarget as Node)) hide();
        }}
        onClick={() => {
          clearTimer();
          if (pinned) close();
          else {
            setOpen(true);
            setPinned(true);
          }
        }}
        aria-label={`Details for ${artifact.title}`}
        aria-expanded={open}
        className={`shrink-0 rounded p-1 transition-all hover:text-ink ${
          open ? "text-ink opacity-100" : "text-ink-3 opacity-0 focus-visible:opacity-100 group-hover:opacity-100"
        }`}
      >
        <Info size={12.5} />
      </button>
      {open &&
        pos &&
        createPortal(
          <div
            ref={cardRef}
            role="dialog"
            aria-label={`Details for ${artifact.title}`}
            onMouseEnter={clearTimer}
            onMouseLeave={() => !pinned && hide()}
            className="anim-menu fixed z-[61] overflow-y-auto rounded-xl border border-edge bg-panel p-3 text-[12px] shadow-lg"
            style={{ left: pos.left, top: pos.top, bottom: pos.bottom, width: Math.min(CARD_WIDTH, window.innerWidth - 16), maxHeight: pos.maxHeight }}
          >
            <OutputDetailsBody artifact={artifact} />
          </div>,
          document.body
        )}
    </>
  );
}

function OutputDetailsBody({ artifact }: { artifact: Artifact }) {
  const u = parseOutputUsage(artifact.usage);
  const made = new Date(artifact.created_at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  if (!u)
    return (
      <>
        <div className="mb-1 font-medium text-ink">{artifact.title}</div>
        <p className="leading-relaxed text-ink-3">
          No details were recorded for this output: it was made before BrewLM kept them, or no model reported anything.
        </p>
        <Row label="Made" value={{ text: made }} />
      </>
    );
  return (
    <>
      <div className="mb-2 truncate font-medium text-ink" title={artifact.title}>
        {artifact.title}
      </div>
      <Row label={(u.models?.length ?? 0) > 1 ? "Models" : "Model"} value={detailsModels(u)} />
      {u.voice && (
        <Row
          label="Voices"
          value={{
            text: [TTS_PROVIDER_LABELS[u.voice.provider] ?? u.voice.provider, u.voice.model].filter(Boolean).join(" · "),
          }}
        />
      )}
      <Row label="Time" value={detailsDuration(u)} />
      <Row label="Tokens" value={detailsTokens(u)} />
      <Row label="Cost" value={detailsCost(u)} />
      <Row label="Made" value={{ text: made }} />
      <Prompts u={u} />
      <p className="mt-2.5 border-t border-edge-soft pt-2 text-[10.5px] leading-snug text-ink-3">{detailsFootnote(u)}</p>
    </>
  );
}

function Row({ label, value }: { label: string; value: DetailValue }) {
  return (
    <div className="flex gap-3 py-[3px]">
      <span className="w-[52px] shrink-0 text-ink-3">{label}</span>
      <span className="min-w-0 flex-1">
        <span
          className={`block whitespace-pre-line break-words ${value.unknown ? "font-mono text-ink-3" : "text-ink"}`}
          title={value.unknown ? "Unknown: BrewLM shows nothing rather than a guess" : undefined}
        >
          {value.text}
        </span>
        {value.note && <span className="block text-[10.5px] leading-snug text-ink-3">{value.note}</span>}
      </span>
    </div>
  );
}

function Prompts({ u }: { u: OutputUsage }) {
  if (!hasOutputDetails(u))
    return <Row label="Prompt" value={{ text: UNKNOWN, unknown: true, note: "Not recorded for this output." }} />;
  if (!u.prompts)
    return <Row label="Prompt" value={{ text: "Not shared", note: "Prompts stay with the notebook's owner." }} />;
  if (!u.prompts.length)
    return <Row label="Prompt" value={{ text: UNKNOWN, unknown: true, note: "No prompt was recorded." }} />;
  // "Script prompt 2 of 4" when one label repeats.
  const totals = new Map<string, number>();
  for (const p of u.prompts) totals.set(p.label, (totals.get(p.label) ?? 0) + 1);
  const seen = new Map<string, number>();
  return (
    <div className="mt-1.5 flex flex-col gap-2">
      {u.prompts.map((p, i) => {
        const n = (seen.get(p.label) ?? 0) + 1;
        seen.set(p.label, n);
        const total = totals.get(p.label) ?? 1;
        return <PromptBox key={i} prompt={p} label={total > 1 ? `${p.label} ${n} of ${total}` : p.label} />;
      })}
      {u.partial && (
        <p className="text-[10.5px] leading-snug text-ink-3">Prompts from before details were recorded aren't listed.</p>
      )}
      {!!u.promptsOmitted && (
        <p className="text-[10.5px] leading-snug text-ink-3">
          {u.promptsOmitted} more prompt{u.promptsOmitted > 1 ? "s" : ""} not kept.
        </p>
      )}
    </div>
  );
}

function PromptBox({ prompt, label }: { prompt: OutputPrompt; label: string }) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const boxRef = useRef<HTMLPreElement>(null);
  const chars = prompt.fullLength ?? prompt.text.length;

  useLayoutEffect(() => {
    const el = boxRef.current;
    if (el) setOverflows(el.scrollHeight > el.clientHeight + 1);
  }, [prompt.text]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(prompt.text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      /* clipboard refused: nothing to do */
    }
  };

  return (
    <div className="rounded-lg border border-edge-soft bg-canvas/50">
      <div className="flex items-center gap-2 px-2 pt-1.5 text-[10.5px] text-ink-3">
        <span className="font-medium text-ink-2">{label}</span>
        <span>{chars.toLocaleString("en-US")} characters</span>
        <span className="flex-1" />
        {(overflows || expanded) && (
          <button type="button" onClick={() => setExpanded((v) => !v)} className="rounded px-1 hover:text-ink">
            {expanded ? "Less" : "More"}
          </button>
        )}
        <button
          type="button"
          onClick={() => void copy()}
          className="rounded p-0.5 hover:text-ink"
          title={prompt.fullLength ? "Copy the part kept" : "Copy prompt"}
          aria-label={`Copy ${label}`}
        >
          {copied ? <Check size={11} strokeWidth={2.2} /> : <Copy size={11} />}
        </button>
      </div>
      <pre
        ref={boxRef}
        className={`overflow-y-auto whitespace-pre-wrap break-words px-2 pb-1.5 pt-1 font-sans text-[11.5px] leading-snug text-ink-2 ${
          expanded ? "max-h-[45vh]" : "max-h-[5.6rem]"
        }`}
      >
        {prompt.text}
      </pre>
      {prompt.fullLength && (
        <div className="border-t border-edge-soft px-2 py-1 text-[10.5px] text-ink-3">
          Only the first {prompt.text.length.toLocaleString("en-US")} of {prompt.fullLength.toLocaleString("en-US")} characters
          were kept.
        </div>
      )}
    </div>
  );
}
