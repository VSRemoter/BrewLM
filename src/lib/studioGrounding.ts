/**
 * What a Studio output reads of the notebook — one rule for every tool
 * (flashcards, quiz, mind map, report, audio, document, interactive), on the
 * desktop and from the phone:
 *
 * - The whole notebook fits the sources budget: every source's full text.
 * - Too big: notes on EVERY source (rag.notebookNotes — written once per
 *   source and kept), then the passages most relevant to this output in the
 *   rest of the budget, so breadth and exact wording both make it in.
 */
import { buildSystemPrompt } from "../components/ChatPanel";
import { contextBudget, ensureServerContext } from "./local";
import { ensureIndexed, isRetrievable, notebookNotes, rankChunks, wholeNotebookFits } from "./rag";
import type { Settings, Source } from "./types";

/** Share of the sources budget the notes may take when the notebook is too big to send whole. */
export const NOTES_SHARE = 0.4;

export interface StudioGroundingOptions {
  /** What this output is about: the passages are picked for it. */
  query: string;
  /** Replaces the chat persona and rules (see buildSystemParts). */
  role?: { persona: string; rules: string };
  onPhase?: (phase: string) => void;
  signal?: AbortSignal;
}

/** The system prompt for one Studio output grounded in `sources`. */
export async function studioSystemPrompt(
  sources: Source[],
  settings: Settings,
  opts: StudioGroundingOptions
): Promise<string> {
  await ensureIndexed(sources, settings);
  await ensureServerContext(settings, { load: true });
  const budget = contextBudget(settings);
  const textual = sources.filter(isRetrievable);
  if (textual.length === 0 || wholeNotebookFits(textual, budget.sources)) {
    return buildSystemPrompt(sources, [], undefined, { budget, whole: textual.length > 0, role: opts.role });
  }
  const notes = await notebookNotes(
    textual[0].notebook_id,
    textual,
    settings,
    Math.floor(budget.sources * NOTES_SHARE),
    opts.onPhase,
    opts.signal
  );
  const room = Math.max(0, budget.sources - notes.length);
  const passages = room > 0 ? await rankChunks(sources, opts.query, settings, room) : [];
  return buildSystemPrompt(sources, [], passages.length > 0 ? passages : undefined, {
    budget: { ...budget, sources: room },
    role: opts.role,
    notes,
  });
}
