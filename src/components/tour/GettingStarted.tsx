import { Check, ChevronRight, X } from "lucide-react";
import { useEffect, useState } from "react";
import { hideTourList, loadProgress, openAiSetup, replayTour, useTour, type TourProgress } from "../../lib/tour";
import type { Notebook } from "../../lib/types";

/**
 * The homepage's "Getting started" list for new users: what's left to do, each
 * a click away. It ticks itself off from what's in the library, and leaves
 * when everything is done or it's dismissed.
 */
export default function GettingStarted({
  aiOn,
  notebooks,
  visible,
  onNewNotebook,
  onOpen,
}: {
  aiOn: boolean;
  notebooks: Notebook[];
  /** The homepage is on screen: look again at what's been done. */
  visible: boolean;
  onNewNotebook: () => void;
  onOpen: (id: string) => void;
}) {
  const { record, view } = useTour();
  const [done, setDone] = useState<TourProgress | null>(null);
  const offered = record.status !== "existing" && !record.listHidden;
  useEffect(() => {
    if (!offered || !visible) return;
    let live = true;
    void loadProgress(Object.values(record.samples))
      .then((p) => live && setDone(p))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [offered, visible, record.samples, notebooks, view.at]);

  if (!offered || !done) return null;
  // Their newest own notebook, to add to and ask in.
  const mine = notebooks.find((n) => !Object.values(record.samples).includes(n.id) && !n.share_id);
  const inMine = () => (mine ? onOpen(mine.id) : onNewNotebook());
  const steps = [
    { label: "Take the tour", done: record.status === "done", act: replayTour },
    { label: "Turn on the AI", done: aiOn, act: openAiSetup },
    { label: "Create a notebook", done: done.notebook, act: onNewNotebook },
    { label: "Add something to read", done: done.source, act: inMine },
    { label: "Ask your first question", done: done.question, act: inMine },
  ];
  const left = steps.filter((s) => !s.done).length;
  if (left === 0) return null;

  return (
    <section aria-label="Getting started" className="anim-fade-up mb-6 rounded-xl border border-edge bg-panel px-4 py-3.5 md:px-5">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-[14px] font-semibold tracking-tight">
          Getting started
          <span className="ml-2 font-normal tabular-nums text-ink-3">
            {steps.length - left} of {steps.length} done
          </span>
        </h2>
        <button
          onClick={() => void hideTourList()}
          aria-label="Hide Getting started"
          title="Hide"
          className="-mr-1 rounded-md p-1 text-ink-3 hover:bg-hover hover:text-ink"
        >
          <X size={14} strokeWidth={2} />
        </button>
      </div>
      <ul className="mt-2.5 flex flex-col gap-1 md:flex-row md:flex-wrap md:gap-2">
        {steps.map((s) => (
          <li key={s.label}>
            {s.done ? (
              <span className="flex items-center gap-2 rounded-full px-2.5 py-1.5 text-[12.5px] text-ink-3">
                <Check size={13} strokeWidth={2.6} className="text-ok" aria-label="Done:" /> {s.label}
              </span>
            ) : (
              <button
                onClick={s.act}
                className="flex items-center gap-1.5 rounded-full border border-edge bg-canvas py-1.5 pl-3 pr-2 text-[12.5px] font-medium text-ink hover:border-accent"
              >
                {s.label} <ChevronRight size={13} className="text-ink-3" />
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
