/**
 * The line between two panels, dragged to resize them. The strip that takes
 * the pointer is much wider than the line: it reaches a little over the panel
 * before it and further over the one after, whose near edge has no scrollbar.
 */
import { useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";

/** Arrow-key step, in pixels. */
const KEY_STEP = 24;

export default function PanelDivider({
  dir,
  label,
  onStart,
  onReset,
  className = "",
  style,
}: {
  /** "col": a vertical line between side-by-side panels; "row": a horizontal one between stacked panels. */
  dir: "col" | "row";
  label: string;
  /** A drag begins: returns what to do as it moves, given the distance from its start in layout pixels. */
  onStart: () => ((delta: number) => void) | null;
  /** Double-click: back to the usual size. */
  onReset?: () => void;
  className?: string;
  style?: CSSProperties;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  const col = dir === "col";

  const start = (e: PointerEvent<HTMLDivElement>) => {
    const el = ref.current;
    if (e.button !== 0 || !el) return;
    const move = onStart();
    if (!move) return;
    e.preventDefault();
    const { pointerId } = e;
    const from = col ? e.clientX : e.clientY;
    // The app zooms the whole page (Settings → Text size): convert pointer
    // pixels to layout ones, so the line stays under the pointer.
    const box = el.getBoundingClientRect();
    const k = (col ? box.height / el.offsetHeight : box.width / el.offsetWidth) || 1;
    // Captured: web pages and PDFs inside the panels can't take the pointer mid-drag.
    const grip = e.currentTarget;
    grip.setPointerCapture(pointerId);
    document.body.classList.add("select-none");
    setDragging(true);
    const onMove = (ev: globalThis.PointerEvent) => {
      if (ev.pointerId === pointerId) move(((col ? ev.clientX : ev.clientY) - from) / k);
    };
    const end = () => {
      grip.removeEventListener("pointermove", onMove);
      grip.removeEventListener("lostpointercapture", end);
      document.body.classList.remove("select-none");
      setDragging(false);
    };
    grip.addEventListener("pointermove", onMove);
    // Fires on release, on cancel, and if the divider goes away.
    grip.addEventListener("lostpointercapture", end);
  };

  const onKey = (e: KeyboardEvent) => {
    const back = col ? "ArrowLeft" : "ArrowUp";
    const on = col ? "ArrowRight" : "ArrowDown";
    if (e.key !== back && e.key !== on) return;
    e.preventDefault();
    onStart()?.(e.key === on ? KEY_STEP : -KEY_STEP);
  };

  return (
    <div
      ref={ref}
      className={`group/divider z-[4] shrink-0 ${/\babsolute\b/.test(className) ? "" : "relative"} ${className}`}
      style={style}
    >
      <div
        className={`pointer-events-none absolute transition-colors duration-100 ${
          col ? "inset-y-0 left-1/2 w-[3px] -translate-x-1/2" : "inset-x-0 top-1/2 h-[3px] -translate-y-1/2"
        } ${dragging ? "bg-accent" : "group-hover/divider:bg-accent/50 group-focus-within/divider:bg-accent/50"}`}
      />
      <div
        role="separator"
        aria-orientation={col ? "vertical" : "horizontal"}
        aria-label={label}
        tabIndex={0}
        title={onReset ? "Drag to resize, double-click to reset" : "Drag to resize"}
        onPointerDown={start}
        onDoubleClick={onReset}
        onKeyDown={onKey}
        className={`absolute touch-none outline-none ${
          col ? "inset-y-0 -left-1 -right-2.5 cursor-col-resize" : "inset-x-0 -bottom-1.5 -top-1 cursor-row-resize"
        }`}
      />
    </div>
  );
}
