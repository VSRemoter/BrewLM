/**
 * The select-to-ask bar: highlight text inside an element marked
 * `data-select-ask` (chat replies, Studio outputs, the source viewer) and a
 * small bar floats above it — Ask about this, Explain more, Give an example,
 * Save as note. Mounted once per notebook. Never shows for text in inputs or
 * textareas; goes away on click-away, Escape, scrolling or an empty selection.
 */
import { Check, Lightbulb, MessageSquareQuote, NotebookPen, Sparkles } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { dispatchAsk, type AskMode } from "../lib/selectAsk";

interface Shown {
  text: string;
  /** Layout pixels (the app's page zoom taken out). */
  left: number;
  top: number;
}

const BAR_HEIGHT = 34;
const FIELD = "input, textarea, select, [contenteditable]:not([contenteditable='false'])";

const asElement = (n: Node | null): Element | null => (n instanceof Element ? n : (n?.parentElement ?? null));

export default function SelectionAsk({ onSaveNote }: { onSaveNote?: (text: string) => Promise<unknown> }) {
  const [shown, setShown] = useState<Shown | null>(null);
  const [saved, setSaved] = useState<"saving" | "saved" | "error" | null>(null);
  const barRef = useRef<HTMLDivElement>(null);

  const hide = useCallback(() => {
    setShown(null);
    setSaved(null);
  }, []);

  /** Look at the current selection: show the bar over it, or hide. */
  const check = useCallback(() => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return hide();
    const text = sel.toString().trim();
    if (text.length < 2) return hide();
    const range = sel.getRangeAt(0);
    const root = asElement(range.commonAncestorContainer)?.closest("[data-select-ask]");
    // Both ends inside one marked area, and not in a text field.
    if (!root || !root.contains(sel.anchorNode) || !root.contains(sel.focusNode)) return hide();
    if (asElement(range.commonAncestorContainer)?.closest(FIELD)) return hide();
    if (document.activeElement instanceof HTMLElement && document.activeElement.matches(FIELD)) return hide();
    const r = range.getBoundingClientRect();
    if (!r.width && !r.height) return hide();
    // The app zooms the whole page (Settings → Text size): convert measured
    // pixels by the scale actually seen, as SelectMenu does.
    const box = root.getBoundingClientRect();
    const k = (root as HTMLElement).offsetWidth ? box.width / (root as HTMLElement).offsetWidth : 1;
    const below = r.top / k < BAR_HEIGHT + 16;
    setSaved(null);
    setShown({
      text,
      left: (r.left + r.width / 2) / k,
      top: below ? r.bottom / k + 8 : r.top / k - BAR_HEIGHT - 8,
    });
  }, [hide]);

  useEffect(() => {
    // After the mouse/keys/finger settle, so the selection is final.
    const later = (e: Event) => {
      // Pressing the bar's own buttons isn't a new selection.
      if (!barRef.current?.contains(e.target as Node)) setTimeout(check, 0);
    };
    const onDown = (e: MouseEvent) => {
      if (!barRef.current?.contains(e.target as Node)) hide();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") hide();
      else if (e.shiftKey || e.key === "Shift") later(e);
    };
    const onSelChange = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) hide();
    };
    document.addEventListener("mouseup", later);
    document.addEventListener("touchend", later);
    document.addEventListener("keyup", onKey);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("selectionchange", onSelChange);
    window.addEventListener("scroll", hide, true);
    window.addEventListener("resize", hide);
    return () => {
      document.removeEventListener("mouseup", later);
      document.removeEventListener("touchend", later);
      document.removeEventListener("keyup", onKey);
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("selectionchange", onSelChange);
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("resize", hide);
    };
  }, [check, hide]);

  // Keep the bar inside the window once its width is known (before paint, so it never jumps).
  const [left, setLeft] = useState(0);
  useLayoutEffect(() => {
    if (!shown || !barRef.current) return;
    const w = barRef.current.offsetWidth;
    const vw = document.documentElement.clientWidth;
    setLeft(Math.max(8, Math.min(shown.left - w / 2, vw - w - 8)));
  }, [shown]);

  if (!shown) return null;

  const ask = (mode: AskMode) => {
    dispatchAsk({ mode, text: shown.text });
    window.getSelection()?.removeAllRanges();
    hide();
  };

  const save = async () => {
    if (!onSaveNote || saved) return;
    setSaved("saving");
    try {
      await onSaveNote(shown.text);
      setSaved("saved");
      setTimeout(() => {
        window.getSelection()?.removeAllRanges();
        hide();
      }, 1100);
    } catch {
      setSaved("error");
    }
  };

  const btn =
    "flex h-7 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 text-[11.5px] font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink";

  return createPortal(
    <div
      ref={barRef}
      role="toolbar"
      aria-label="Ask about the selected text"
      // Keep the selection while a button is pressed.
      onMouseDown={(e) => e.preventDefault()}
      className="anim-fade fixed z-[70] flex items-center gap-0.5 rounded-full border border-edge bg-panel p-0.5 shadow-lg"
      style={{ left, top: shown.top }}
    >
      <button className={btn} onClick={() => ask("ask")} title="Quote it in the chat box">
        <MessageSquareQuote size={13} strokeWidth={1.9} className="text-accent" />
        Ask about this
      </button>
      <button className={btn} onClick={() => ask("explain")} title="Ask the chat to explain it">
        <Sparkles size={13} strokeWidth={1.9} />
        Explain more
      </button>
      <button className={btn} onClick={() => ask("example")} title="Ask the chat for an example">
        <Lightbulb size={13} strokeWidth={1.9} />
        Give an example
      </button>
      {onSaveNote && (
        <button
          className={btn}
          onClick={() => void save()}
          title="Save it as a note in Sources"
          disabled={saved === "saving"}
        >
          {saved === "saved" ? (
            <Check size={13} strokeWidth={2.2} className="text-ok" />
          ) : (
            <NotebookPen size={13} strokeWidth={1.9} />
          )}
          {saved === "saved" ? "Saved to Sources" : saved === "error" ? "Couldn't save" : "Save as note"}
        </button>
      )}
    </div>,
    document.body
  );
}
