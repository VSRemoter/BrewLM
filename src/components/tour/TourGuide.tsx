import { X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { activeKey, PROVIDER_LABELS } from "../../lib/settings";
import { dispatchAsk } from "../../lib/selectAsk";
import { finishTour, goToStop, openAiSetup, skipTour, STOPS, useTour, type TourStop } from "../../lib/tour";
import { TOUR_SAMPLES, type TourGoal } from "../../lib/tourSamples";
import type { Settings } from "../../lib/types";
import { NARROW, useMediaQuery } from "../../lib/usePhone";
import { TITLE_MAX } from "../../lib/textLimits";
import { platform } from "../../platform";
import { inputClass, PrimaryButton } from "../ui";

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** What a stop points at, inside the sample notebook's view. */
interface Spot {
  /** Left bright. */
  hole: string;
  /** The card sits beside this (default: the hole), and it gets the ring. */
  anchor?: string;
  /** The only part that takes clicks; the rest of the app waits. */
  live?: string;
  /** Something else already dims the app (a dialog's backdrop). */
  dimmed?: boolean;
}

const DIALOG = '[role="dialog"]';
const SPOTS: Record<TourStop, (aiOn: boolean, asked: boolean) => Spot | null> = {
  sources: () => ({ hole: '[data-tour="sources"]' }),
  cite: () => ({ hole: '[data-tour="chat"]', anchor: '[data-tour="chat"] a.cite', live: '[data-tour="chat"] a.cite' }),
  passage: () => ({ hole: DIALOG, anchor: `${DIALOG} mark`, live: `${DIALOG} [aria-label="Close"]`, dimmed: true }),
  // With the AI on, the whole chat is theirs to use.
  // Once they've asked, the card moves aside for the answer.
  ask: (aiOn, asked) => ({
    hole: '[data-tour="chat"]',
    anchor: asked ? undefined : '[data-tour="composer"]',
    live: aiOn ? '[data-tour="chat"]' : undefined,
  }),
  studio: () => ({ hole: '[data-tour="studio"]', anchor: '[data-tour="saved"]', live: '[data-tour="saved"]' }),
  output: () => ({ hole: '[data-tour="output"]', live: '[data-tour="output"] [data-select-ask]' }),
  finish: () => null,
};

const GAP = 14;
const CARD_W = 336;
const same = (a: Box | null, b: Box | null) =>
  a === b || (!!a && !!b && Math.abs(a.x - b.x) + Math.abs(a.y - b.y) + Math.abs(a.w - b.w) + Math.abs(a.h - b.h) < 1);

interface Measured {
  view: { w: number; h: number };
  hole: Box | null;
  anchor: Box | null;
  live: Box | null;
}

/**
 * Follows the spot's elements as the layout moves (panels gliding in, a reply
 * growing). Positions are in the overlay's own pixels: the app zooms the whole
 * page (Settings → Text size), so measured ones are divided by the scale
 * actually seen, as SelectMenu does.
 */
function useMeasured(overlay: React.RefObject<HTMLDivElement | null>, notebookId: string, spot: Spot | null): Measured | null {
  const [m, setM] = useState<Measured | null>(null);
  const key = spot ? `${spot.hole}|${spot.anchor}|${spot.live}` : "";
  useLayoutEffect(() => {
    let raf = 0;
    const measure = () => {
      raf = requestAnimationFrame(measure);
      const o = overlay.current;
      if (!o) return;
      const v = o.getBoundingClientRect();
      const k = o.offsetWidth ? v.width / o.offsetWidth : 1;
      const view = { w: v.width / k, h: v.height / k };
      const root = document.querySelector(`[data-notebook="${CSS.escape(notebookId)}"]`);
      const box = (sel?: string): Box | null => {
        const el = sel && root ? root.querySelector(sel) : null;
        // A label split over two lines: its first piece.
        const r = el && (el.matches("a.cite") ? (el.getClientRects()[0] ?? null) : el.getBoundingClientRect());
        if (!r || !r.width || !r.height) return null;
        const x = Math.max(0, (r.left - v.left) / k);
        const y = Math.max(0, (r.top - v.top) / k);
        const right = Math.min(view.w, (r.right - v.left) / k);
        const bottom = Math.min(view.h, (r.bottom - v.top) / k);
        return right > x && bottom > y ? { x, y, w: right - x, h: bottom - y } : null;
      };
      const hole = box(spot?.hole);
      const next: Measured = { view, hole, anchor: box(spot?.anchor) ?? hole, live: box(spot?.live) };
      setM((cur) =>
        cur && cur.view.w === view.w && cur.view.h === view.h && same(cur.hole, next.hole) && same(cur.anchor, next.anchor) && same(cur.live, next.live)
          ? cur
          : next
      );
    };
    measure();
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [notebookId, key]);
  return m;
}

/** Where the card goes: beside the anchor where there's room, never over it when that can be helped, always on screen. */
export function placeCard(view: { w: number; h: number }, anchor: Box | null, card: { w: number; h: number }, narrow: boolean): { left: number; top: number } {
  const clamp = (v: number, max: number) => Math.max(12, Math.min(v, Math.max(12, max - 12)));
  const left = (x: number) => clamp(x, view.w - card.w);
  const top = (y: number) => clamp(y, view.h - card.h);
  if (!anchor) return { left: left((view.w - card.w) / 2), top: top((view.h - card.h) / 2) };
  const right = anchor.x + anchor.w;
  const bottom = anchor.y + anchor.h;
  if (narrow) {
    // Phones: below or above a small target; over the far end of a big one.
    if (view.h - bottom >= card.h + GAP + 12) return { left: left((view.w - card.w) / 2), top: bottom + GAP };
    if (anchor.y >= card.h + GAP + 12) return { left: left((view.w - card.w) / 2), top: anchor.y - GAP - card.h };
    return { left: left((view.w - card.w) / 2), top: top(view.h - card.h) };
  }
  // Small targets: under or over them. Panels: beside them, near the top third.
  if (anchor.h < view.h * 0.4) {
    if (view.h - bottom >= card.h + GAP + 12) return { left: left(anchor.x), top: bottom + GAP };
    if (anchor.y >= card.h + GAP + 12) return { left: left(anchor.x), top: anchor.y - GAP - card.h };
  }
  const y = top(anchor.y + Math.min(anchor.h * 0.2, 140));
  if (view.w - right >= card.w + GAP + 12) return { left: right + GAP, top: y };
  if (anchor.x >= card.w + GAP + 12) return { left: anchor.x - GAP - card.w, top: y };
  // The chat in the middle: the side with more room, over the edge of its neighbour.
  return { left: anchor.x > view.w - right ? 12 : view.w - card.w - 12, top: y };
}

/** Four see-through sheets around `live`, so only it can be clicked (all of the app when null). */
function Blockers({ live }: { live: Box | null }) {
  if (!live) return <div className="pointer-events-auto absolute inset-0" />;
  const s = "pointer-events-auto absolute";
  return (
    <>
      <div className={s} style={{ left: 0, right: 0, top: 0, height: live.y }} />
      <div className={s} style={{ left: 0, right: 0, top: live.y + live.h, bottom: 0 }} />
      <div className={s} style={{ left: 0, width: live.x, top: live.y, height: live.h }} />
      <div className={s} style={{ left: live.x + live.w, right: 0, top: live.y, height: live.h }} />
    </>
  );
}

function Card({
  title,
  step,
  children,
  actions,
  place,
  onSize,
  onSkip,
}: {
  title: string;
  step?: number;
  children: ReactNode;
  actions: ReactNode;
  place: { left: number; top: number } | null;
  onSize: (s: { w: number; h: number }) => void;
  onSkip?: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const report = () => onSize({ w: el.offsetWidth, h: el.offsetHeight });
    report();
    const ro = new ResizeObserver(report);
    ro.observe(el);
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Each stop is a new card (keyed): keyboard and screen readers start on it.
  useEffect(() => ref.current?.focus({ preventScroll: true }), []);
  return (
    <div
      ref={ref}
      tabIndex={-1}
      role="dialog"
      aria-label={title}
      className="pointer-events-auto absolute flex max-w-[calc(100%-24px)] flex-col rounded-2xl border border-edge bg-panel p-4 text-ink shadow-[0_24px_64px_-12px_rgb(0_0_0/0.4)] outline-none"
      style={{ width: CARD_W, left: place?.left ?? 0, top: place?.top ?? 0, visibility: place ? "visible" : "hidden" }}
    >
      <div className="flex items-start justify-between gap-3">
        <h2 className="text-balance text-[15.5px] font-semibold leading-snug tracking-tight">{title}</h2>
        {onSkip && (
          <button onClick={onSkip} aria-label="Close the tour" title="Close the tour" className="-mr-1 -mt-0.5 shrink-0 rounded-md p-1 text-ink-3 hover:bg-hover hover:text-ink">
            <X size={14} strokeWidth={2} />
          </button>
        )}
      </div>
      <div className="mt-1.5 text-[13px] leading-relaxed text-ink-2">{children}</div>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
        <span className="text-[12px] tabular-nums text-ink-3">{step ? `${step} of ${STOPS.length}` : ""}</span>
        <div className="flex items-center gap-2">{actions}</div>
      </div>
    </div>
  );
}

const quiet = "rounded-full px-3 py-2 text-[13px] font-medium text-ink-2 hover:bg-hover hover:text-ink";

/** Where the user's words go when they ask, for the privacy line. */
function privacyLine(settings: Settings): string {
  const here = platform.kind === "desktop" ? "this computer" : "this device";
  if (settings.provider === "local" && activeKey(settings)) return `Your notebooks and your questions stay on ${here}.`;
  const who = activeKey(settings) ? PROVIDER_LABELS[settings.provider] : "the AI service you choose";
  return `Your notebooks are saved on ${here}. When you ask something, the parts needed to answer are sent to ${who}.`;
}

/**
 * The walk through the sample notebook: one card at a time beside what it
 * talks about, the rest dimmed. The hands-on stops move on by themselves when
 * the user does the thing, and each has a button that does it for them.
 */
export default function TourGuide({ settings, onCreate }: { settings: Settings; onCreate: (title: string) => Promise<string> }) {
  const { view, record, aiSetup } = useTour();
  const narrow = useMediaQuery(NARROW);
  const overlay = useRef<HTMLDivElement>(null);
  const [card, setCard] = useState({ w: CARD_W, h: 190 });
  const [asked, setAsked] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const stop = view.at === "stop" ? view.stop : null;
  const notebookId = view.at === "stop" || view.at === "add" ? view.notebookId : "";
  const aiOn = !!activeKey(settings);
  const spot: Spot | null = view.at === "add" ? { hole: '[data-tour="add-source"]' } : stop ? SPOTS[stop](aiOn, asked) : null;
  const m = useMeasured(overlay, notebookId, spot);
  const find = (sel: string) => document.querySelector<HTMLElement>(`[data-notebook="${CSS.escape(notebookId)}"] ${sel}`);

  // Bring what they should click into view: a chat opens at its end, and the
  // saved outputs sit below Studio's tools. Waits for the panels to settle.
  useEffect(() => {
    const target = stop === "cite" ? '[data-tour="chat"] a.cite' : stop === "studio" ? '[data-tour="saved"]' : null;
    if (!target) return;
    const t = setTimeout(() => find(target)?.scrollIntoView({ block: "center" }), 350);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stop, notebookId]);

  // They did it themselves: move on. (The dialog or output is in the page, so look for it.)
  useEffect(() => {
    if (!stop) return;
    /** Seen on this stop: leaving needs it to have been there first. */
    let seen = false;
    const t = setInterval(() => {
      const dialog = !!find(DIALOG);
      const output = !!find('[data-tour="output"]');
      if (stop === "cite" && dialog) goToStop("passage");
      // Their own question counts too, however they sent it.
      else if (stop === "ask" && find('[data-tour="chat"][data-replying]')) setAsked(true);
      else if (stop === "passage") {
        if (dialog) seen = true;
        else if (seen) goToStop("ask");
      } else if (stop === "studio" && output) goToStop("output");
      else if (stop === "output") {
        if (output) seen = true;
        else if (seen) goToStop("finish");
      }
    }, 150);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stop, notebookId]);

  // The last pointer leaves once they press + or add something.
  useEffect(() => {
    if (view.at !== "add") return;
    const onClick = (e: MouseEvent) => {
      if ((e.target as Element | null)?.closest?.('[data-tour="add-source"]')) void finishTour();
    };
    const onDrop = () => void finishTour();
    document.addEventListener("click", onClick, true);
    document.addEventListener("drop", onDrop, true);
    return () => {
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("drop", onDrop, true);
    };
  }, [view.at]);

  // Turning on the AI has the screen to itself.
  if ((!stop && view.at !== "add") || aiSetup) return null;

  const sampleGoal = (Object.keys(TOUR_SAMPLES) as TourGoal[]).find((g) => record.samples[g] === notebookId);
  const sample = TOUR_SAMPLES[sampleGoal ?? record.goal ?? "exam"];
  const opens = sample.outputs[0];
  const press = narrow && matchMedia("(pointer: coarse)").matches ? "Tap" : "Click";
  const place = m ? placeCard(m.view, m.anchor, card, narrow) : null;
  const next = (to: TourStop, label = "Next") => <PrimaryButton onClick={() => goToStop(to)}>{label}</PrimaryButton>;
  const step = stop ? STOPS.indexOf(stop) + 1 : undefined;
  const common = { step, place, onSize: setCard, onSkip: () => void skipTour() };

  const create = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const id = await onCreate(name.trim() || "My first notebook");
      await finishTour({ at: "add", notebookId: id });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  let content: ReactNode;
  if (view.at === "add")
    content = (
      <Card key="add" {...common} title="Add your first source" onSkip={undefined} actions={<PrimaryButton onClick={() => void finishTour()}>Got it</PrimaryButton>}>
        {narrow ? "Press + to add a file, a web link or your notes." : "Press + to add a file, a web link or your notes. You can also drag files straight onto this window."}
      </Card>
    );
  else
    switch (stop) {
      case "sources":
        content = (
          <Card key={stop} {...common} title="Everything starts with your sources" actions={next("cite")}>
            Sources are what you want help with: PDFs, slides, web links, even recordings of a lecture or a meeting. This sample has two
            short ones.
          </Card>
        );
        break;
      case "cite":
        content = (
          <Card
            key={stop}
            {...common}
            title="See where an answer comes from"
            actions={
              <PrimaryButton
                onClick={() => {
                  find('[data-tour="chat"] a.cite')?.click();
                  goToStop("passage");
                }}
              >
                Show me
              </PrimaryButton>
            }
          >
            We asked a question for you. {press} the highlighted label to see the passage behind that sentence.
          </Card>
        );
        break;
      case "passage":
        content = (
          <Card key={stop} {...common} title="Check it for yourself" actions={next("ask", "Got it")}>
            BrewLM opened the source and highlighted the part it used. AI can make mistakes, so check anything that matters.
          </Card>
        );
        break;
      case "ask":
        content = !aiOn ? (
          <Card
            key="ask-off"
            {...common}
            title="Ask in your own words"
            actions={
              <>
                <button onClick={openAiSetup} className={quiet}>
                  Turn on the AI
                </button>
                {next("studio")}
              </>
            }
          >
            Type questions in the box at the bottom, the way you'd ask a friend who has read everything. It needs the AI, which you can
            turn on now or later.
          </Card>
        ) : asked ? (
          <Card key="ask-sent" {...common} title="BrewLM is reading your sources" actions={next("studio")}>
            The answer appears in the chat, with labels you can click to check it. Ask something else, or go on when you're ready.
          </Card>
        ) : (
          <Card key="ask-on" {...common} title="Now ask something yourself" actions={next("studio")}>
            Type in the box at the bottom, or try one of these:
            <span className="mt-2.5 flex flex-col gap-1.5">
              {sample.questions.map((q) => (
                <button
                  key={q}
                  onClick={() => {
                    setAsked(true);
                    dispatchAsk({ mode: "send", text: q });
                  }}
                  className="rounded-lg border border-edge bg-canvas px-3 py-2 text-left text-[12.5px] font-medium leading-snug text-ink hover:border-accent"
                >
                  {q}
                </button>
              ))}
            </span>
          </Card>
        );
        break;
      case "studio":
        content = (
          <Card
            key={stop}
            {...common}
            title="Turn sources into something useful"
            actions={
              <PrimaryButton
                onClick={() => {
                  find('[data-tour="saved"] button')?.click();
                  goToStop("output");
                }}
              >
                Open it for me
              </PrimaryButton>
            }
          >
            Studio makes flashcards, quizzes, reports, podcasts and more. We made a few already: {press.toLowerCase()} “{opens.title}” to open it.
          </Card>
        );
        break;
      case "output":
        content = (
          <Card key={stop} {...common} title={opens.kind === "flashcards" ? `${press} the card to flip it` : "A report in one click"} actions={next("finish")}>
            {opens.kind === "flashcards"
              ? "These cards were made from the two sources. Quizzes, reports and podcasts open here in the same way."
              : "This briefing was made from the two sources. Scroll down to read it. Quizzes, flashcards and podcasts open here in the same way."}
          </Card>
        );
        break;
      case "finish":
        content = (
          <Card
            key={stop}
            {...common}
            title="Now make one of your own"
            actions={
              <>
                <button onClick={() => void finishTour()} className={quiet}>
                  Not yet
                </button>
                <PrimaryButton disabled={busy} onClick={() => void create()}>
                  {busy ? "Creating…" : "Create notebook"}
                </PrimaryButton>
              </>
            }
          >
            Use one notebook for each class, project or topic.
            <input
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && void create()}
              placeholder="Name it, for example “Biology 101”"
              maxLength={TITLE_MAX}
              aria-label="Notebook name"
              className={`${inputClass} mt-3`}
            />
            {error && (
              <span className="mt-2 block text-danger" role="alert">
                {error}
              </span>
            )}
            <span className="mt-3 block text-[12px] text-ink-3">{privacyLine(settings)}</span>
          </Card>
        );
    }

  const ring = view.at === "add" ? m?.hole : spot?.anchor ? m?.anchor : null;
  return (
    <div ref={overlay} className="pointer-events-none fixed inset-0 z-[55] overflow-hidden">
      {view.at === "stop" && (
        <>
          <Blockers live={m?.live ?? null} />
          {/* The dimming: one huge shadow around the bright part. */}
          {!spot?.dimmed && <div
            className="tour-glide absolute rounded-xl"
            style={
              m?.hole
                ? { left: m.hole.x, top: m.hole.y, width: m.hole.w, height: m.hole.h, boxShadow: "0 0 0 9999px rgb(0 0 0 / 0.5)" }
                : { left: "50%", top: "50%", width: 0, height: 0, boxShadow: "0 0 0 9999px rgb(0 0 0 / 0.5)" }
            }
          />}
        </>
      )}
      {ring && (
        <div
          className="tour-ring absolute rounded-lg"
          style={{ left: ring.x - 4, top: ring.y - 4, width: ring.w + 8, height: ring.h + 8 }}
          aria-hidden
        />
      )}
      {content}
    </div>
  );
}
