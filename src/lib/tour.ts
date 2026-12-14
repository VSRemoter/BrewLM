/**
 * The setup tour for new users: what it remembers, and where it is.
 *
 * Remembered (the "tour" setting, on this device only): whether it's still to
 * be offered, the sample notebook it made, and whether the homepage's Getting
 * started list was dismissed. Installs that had notebooks before the tour
 * existed are marked "existing" and never see either.
 *
 * Where it is (in memory): the welcome screens, then a stop in the sample
 * notebook (TourGuide.tsx), which NotebookView follows so the panel a stop
 * talks about is on screen.
 */
import { useSyncExternalStore } from "react";
import { getDb, getSetting, setSetting } from "./db";
import { createSample, type TourGoal } from "./tourSamples";
import type { Provider } from "./types";

export interface TourRecord {
  /** new: offer it at launch. started: left part-way. skipped, done: theirs to replay. existing: had BrewLM before the tour. */
  status: "new" | "started" | "skipped" | "done" | "existing";
  goal?: TourGoal;
  /** The sample notebook made for each goal (a replay can pick another). */
  samples: Partial<Record<TourGoal, string>>;
  /** The Getting started list was dismissed. */
  listHidden?: boolean;
}

const KEY = "tour";
const STATUSES: TourRecord["status"][] = ["new", "started", "skipped", "done", "existing"];
const GOALS: TourGoal[] = ["exam", "research", "work"];

export function parseTour(raw: string): TourRecord | null {
  try {
    const v = JSON.parse(raw) as Partial<TourRecord> | null;
    if (!v || !STATUSES.includes(v.status as TourRecord["status"])) return null;
    return {
      status: v.status!,
      goal: GOALS.includes(v.goal as TourGoal) ? v.goal : undefined,
      samples: Object.fromEntries(GOALS.map((g) => [g, v.samples?.[g]]).filter(([, id]) => typeof id === "string")),
      listHidden: v.listHidden === true,
    };
  } catch {
    return null;
  }
}

/* ------------------------------ where it is ------------------------------ */

/** Stops in the sample notebook, in order. */
export const STOPS = ["sources", "cite", "passage", "ask", "studio", "output", "finish"] as const;
export type TourStop = (typeof STOPS)[number];

export type TourView =
  | { at: "off" }
  | { at: "welcome" }
  | { at: "stop"; stop: TourStop; notebookId: string }
  /** After "Create my notebook": one last pointer to the + button there. */
  | { at: "add"; notebookId: string };

interface State {
  record: TourRecord;
  view: TourView;
  /** The "Turn on the AI" dialog, opened outside the tour. */
  aiSetup: boolean;
}

let state: State = { record: { status: "existing", samples: {} }, view: { at: "off" }, aiSetup: false };
const listeners = new Set<() => void>();

function set(next: Partial<State>): void {
  state = { ...state, ...next };
  listeners.forEach((fn) => fn());
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};

export const getTour = (): State => state;
export const useTour = (): State => useSyncExternalStore(subscribe, getTour);

/** The panel the tour needs on screen in this notebook, or null. */
export function panelFor(view: TourView, notebookId: string): "sources" | "chat" | "studio" | null {
  if (view.at === "add") return view.notebookId === notebookId ? "sources" : null;
  if (view.at !== "stop" || view.notebookId !== notebookId) return null;
  switch (view.stop) {
    case "sources":
      return "sources";
    case "studio":
    case "output":
      return "studio";
    default:
      return "chat";
  }
}

/* -------------------------------- changes -------------------------------- */

async function remember(patch: Partial<TourRecord>): Promise<void> {
  const record = { ...state.record, ...patch };
  set({ record });
  await setSetting(KEY, JSON.stringify(record));
}

/**
 * At launch: show the welcome to someone new. `empty` = nothing in the
 * library; `hold` = something else is opening (a shared link, a synced
 * library on its way), so leave the welcome for next time.
 */
export async function startTourAtLaunch({ empty, hold }: { empty: boolean; hold: boolean }): Promise<void> {
  const saved = parseTour(await getSetting(KEY));
  if (saved) {
    set({ record: saved, view: saved.status === "new" && empty && !hold ? { at: "welcome" } : { at: "off" } });
  } else if (!empty) {
    await remember({ status: "existing" });
  } else {
    await remember({ status: "new" });
    if (!hold) set({ view: { at: "welcome" } });
  }
}

/** From Settings or the Getting started list. */
export function replayTour(): void {
  set({ view: { at: "welcome" }, aiSetup: false });
}

/** Leave the tour, wherever it is; finishing it once stays finished. */
export async function skipTour(): Promise<void> {
  set({ view: { at: "off" } });
  if (state.record.status !== "done") await remember({ status: "skipped" });
}

export async function finishTour(view: TourView = { at: "off" }): Promise<void> {
  set({ view });
  await remember({ status: "done" });
}

export async function pickGoal(goal: TourGoal): Promise<void> {
  await remember({ goal, ...(state.record.status === "new" ? { status: "started" as const } : {}) });
}

export function goToStop(stop: TourStop): void {
  const v = state.view;
  if (v.at === "stop") set({ view: { ...v, stop } });
}

export const hideTourList = () => remember({ listHidden: true });
export const openAiSetup = () => set({ aiSetup: true });
/** Someone without AI asked for it: the friendly setup, or Settings for a local server. */
export function askForAi(provider: Provider, openSettings: () => void): void {
  if (provider === "local") openSettings();
  else openAiSetup();
}
export const closeAiSetup = () => set({ aiSetup: false });

/** Is the sample still there, out of the Trash, with what the stops point at? */
async function sampleUsable(id: string): Promise<boolean> {
  const db = await getDb();
  // The stops need an answer that cites, and an output to open.
  const rows = await db.select<{ ok: number }[]>(
    `SELECT (SELECT COUNT(*) FROM sources WHERE notebook_id = $1) > 0
        AND (SELECT COUNT(*) FROM artifacts WHERE notebook_id = $1) > 0
        AND (SELECT COUNT(*) FROM messages WHERE notebook_id = $1 AND role = 'assistant' AND content LIKE '%(Source:%') > 0 AS ok
     FROM notebooks WHERE id = $1 AND trashed_at = 0`,
    [id]
  );
  return rows[0]?.ok === 1;
}

/** The sample notebook for this goal: the one made earlier when it's still whole, else a new one. */
export async function ensureSample(goal: TourGoal, localOnly: boolean): Promise<string> {
  const made = state.record.samples[goal];
  if (made && (await sampleUsable(made))) return made;
  const id = await createSample(goal, localOnly);
  await remember({ samples: { ...state.record.samples, [goal]: id } });
  return id;
}

/** Begin the stops in the sample notebook (already open). */
export function beginStops(notebookId: string): void {
  set({ view: { at: "stop", stop: "sources", notebookId } });
}

/* --------------------------- getting started list --------------------------- */

export interface TourProgress {
  notebook: boolean;
  source: boolean;
  question: boolean;
}

/** What the user has done outside the sample notebooks. */
export async function loadProgress(samples: string[]): Promise<TourProgress> {
  const db = await getDb();
  const marks = samples.map((_, i) => "$" + (i + 1)).join(", ") || "''";
  const mine = `SELECT id FROM notebooks WHERE id NOT IN (${marks}) AND trashed_at = 0 AND COALESCE(share_id, '') = ''`;
  const rows = await db.select<{ n: number; s: number; q: number }[]>(
    `SELECT (SELECT COUNT(*) FROM (${mine})) AS n,
            (SELECT COUNT(*) FROM sources WHERE type != 'context' AND notebook_id IN (${mine})) AS s,
            (SELECT COUNT(*) FROM messages WHERE role = 'user' AND notebook_id IN (${mine})) AS q`,
    samples
  );
  const r = rows[0];
  return { notebook: (r?.n ?? 0) > 0, source: (r?.s ?? 0) > 0, question: (r?.q ?? 0) > 0 };
}
