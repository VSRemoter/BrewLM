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
import { chunksForSource, sourceText } from "./db";
import { contextBudget, ensureServerContext, type ContextBudget } from "./local";
import {
  cachedSourceNotes,
  chunkText,
  ensureIndexed,
  excerptByRelevance,
  inDocumentOrder,
  isRetrievable,
  notebookNotes,
  rankChunks,
  shareNotes,
  type RetrievedChunk,
  wholeNotebookFits,
} from "./rag";
import type { Settings, Source } from "./types";

/**
 * Share of the sources budget the notes may take when the notebook is too big
 * to send whole: half, so a big book's notes can carry real depth while the
 * passages for this output still get the other half.
 */
export const NOTES_SHARE = 0.5;

export interface StudioGroundingOptions {
  /** What this output is about: the passages are picked for it. */
  query: string;
  /** Replaces the chat persona and rules (see buildSystemParts). */
  role?: { persona: string; rules: string };
  onPhase?: (phase: string) => void;
  signal?: AbortSignal;
  /** A smaller budget than the chat model's (Live's instructions have a hard cap). */
  budget?: ContextBudget;
}

/** The system prompt for one Studio output grounded in `sources`. */
export async function studioSystemPrompt(
  sources: Source[],
  settings: Settings,
  opts: StudioGroundingOptions
): Promise<string> {
  const scoped = sources.some((s) => s.scoped);
  // Part of a source (a page or time range): never indexed under the real source's id.
  if (!scoped) await ensureIndexed(sources, settings);
  await ensureServerContext(settings, { load: true });
  const budget = opts.budget ?? contextBudget(settings);
  const textual = sources.filter(isRetrievable);
  if (textual.length === 0 || wholeNotebookFits(textual, budget.sources)) {
    return buildSystemPrompt(sources, [], undefined, { budget, whole: textual.length > 0, role: opts.role });
  }
  if (scoped) {
    // A range too long to send whole: its most relevant passages, found here and now.
    const passages = excerptByRelevance(
      textual.map((s) => ({ label: s.id, text: sourceText(s) })),
      opts.query,
      budget.sources
    ).map((p, i) => passage(textual.find((s) => s.id === p.label)!, p.page, p.text, i));
    return buildSystemPrompt(sources, [], passages, { budget, role: opts.role });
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

/**
 * Grounding that starts at once, with no AI call first (Studio → Live, where
 * the user is waiting to talk): the whole notebook when it fits; otherwise
 * each source gets an even share of the budget, filled with its notes when
 * another tool already wrote them, else with passages spread evenly through
 * it from start to end.
 */
export async function quickSystemPrompt(
  sources: Source[],
  opts: { budget: ContextBudget; role?: { persona: string; rules: string } }
): Promise<string> {
  const { budget, role } = opts;
  const scoped = sources.some((s) => s.scoped);
  const textual = inDocumentOrder(sources.filter(isRetrievable));
  if (textual.length === 0 || wholeNotebookFits(textual, budget.sources)) {
    return buildSystemPrompt(sources, [], undefined, { budget, whole: textual.length > 0, role });
  }
  const shares = shareNotes(
    textual.map((s) => sourceText(s).length + s.title.length + 8),
    budget.sources
  );
  const notes: string[] = [];
  const passages: RetrievedChunk[] = [];
  for (const [i, src] of textual.entries()) {
    const share = shares[i];
    const ready = scoped ? null : await cachedSourceNotes(src);
    if (ready && ready.length + src.title.length + 8 <= share) {
      notes.push(`### ${src.title}\n${ready}`);
      continue;
    }
    const stored = scoped ? [] : await chunksForSource(src.id);
    const chunks = stored.length > 0 ? stored : chunkText(sourceText(src));
    const size = chunks.reduce((n, c) => n + c.text.length + 48, 0);
    // Every k-th passage, so the whole source is represented, not just its start.
    const every = size <= share ? 1 : Math.ceil(size / share);
    let used = 0;
    for (const [k, c] of chunks.entries()) {
      if (k % every !== 0) continue;
      // A passage longer than what's left (many sources, small shares) is cut to fit.
      const room = share - used - 48;
      if (room < 120) break;
      const text = c.text.length <= room ? c.text : c.text.slice(0, room);
      used += text.length + 48;
      passages.push(passage(src, c.page, text, k));
    }
  }
  return buildSystemPrompt(sources, [], passages.length > 0 ? passages : undefined, {
    budget,
    role,
    notes: notes.length > 0 ? notes.join("\n\n") : undefined,
  });
}

function passage(src: Source, page: number | null, text: string, i: number): RetrievedChunk {
  return { id: `${src.id}:${i}`, sourceId: src.id, sourceTitle: src.title, sourceType: src.type, page, text, score: 0 };
}

/**
 * System prompts for a deck written in `batches` parts (studyDeck.ts), one
 * per part, so a 200-card deck covers the whole material rather than its
 * most "relevant" pages 200 times over. The material, in reading order, is
 * cut into `batches` consecutive stretches; each part reads its own stretch
 * (evenly sampled when a stretch is longer than the budget). A notebook that
 * fits whole is read whole by every part.
 */
export async function deckSystemPrompts(
  sources: Source[],
  settings: Settings,
  batches: number,
  opts: { role?: { persona: string; rules: string }; onPhase?: (phase: string) => void } = {}
): Promise<(i: number) => Promise<string>> {
  const scoped = sources.some((s) => s.scoped);
  if (!scoped) await ensureIndexed(sources, settings);
  await ensureServerContext(settings, { load: true });
  const budget = contextBudget(settings);
  const textual = inDocumentOrder(sources.filter(isRetrievable));
  if (textual.length === 0 || wholeNotebookFits(textual, budget.sources)) {
    const whole = buildSystemPrompt(sources, [], undefined, { budget, whole: textual.length > 0, role: opts.role });
    return async () => whole;
  }
  opts.onPhase?.("Dividing the material between batches…");
  const pieces: { src: Source; page: number | null; text: string }[] = [];
  for (const src of textual) {
    const stored = scoped ? [] : await chunksForSource(src.id);
    const chunks = stored.length > 0 ? stored : chunkText(sourceText(src));
    for (const c of chunks) pieces.push({ src, page: c.page, text: c.text });
  }
  const total = pieces.reduce((n, p) => n + p.text.length, 0);
  const share = total / batches;
  const stretches: (typeof pieces)[] = Array.from({ length: batches }, () => []);
  let run = 0;
  for (const p of pieces) {
    stretches[Math.min(batches - 1, Math.floor(run / share))].push(p);
    run += p.text.length;
  }
  return async (i) => {
    const stretch = stretches[Math.min(i, batches - 1)];
    const size = stretch.reduce((n, p) => n + p.text.length + 48, 0);
    // Longer than the budget: every k-th passage, so the whole stretch is represented.
    const keep = size <= budget.sources ? stretch : stretch.filter((_, k) => k % Math.ceil(size / budget.sources) === 0);
    let used = 0;
    const passages: RetrievedChunk[] = [];
    for (const [k, p] of keep.entries()) {
      if (used + p.text.length + 48 > budget.sources) break;
      used += p.text.length + 48;
      passages.push(passage(p.src, p.page, p.text, k));
    }
    return buildSystemPrompt(sources, [], passages, { budget, role: opts.role });
  };
}
