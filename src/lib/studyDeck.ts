/**
 * Flashcard decks and quizzes at exam scale. A deck of any size up to
 * MAX_FLASHCARDS / MAX_QUIZ_QUESTIONS is written in batches; each batch reads
 * its own stretch of the material (studioGrounding.ts deckSystemPrompts), is
 * told what's already written so nothing repeats, and is checked against the
 * sources before it's kept: a wrong answer is corrected, a card the sources
 * don't support is dropped.
 *
 * Shared by the Studio panel and phone jobs (jobRunner.ts); they pass in how
 * to ground and how to call the model, so cost metering stays theirs.
 */
import { extractJson } from "./llm";
import type { Flashcard, QuizQuestion } from "./types";

export type DeckKind = "flashcards" | "quiz";

export type { Flashcard, QuizQuestion };

export type DeckItem = Flashcard | QuizQuestion;

/** Items per batch: a reply this long stays well inside any model's output limit, and its check stays sharp. */
export const BATCH_SIZE: Record<DeckKind, number> = { flashcards: 25, quiz: 15 };

/** "Create exactly N flashcards" / "N multiple-choice questions" in a Studio prompt (studio.ts). */
const COUNT_RE = /Create exactly (\d+) (flashcards|multiple-choice questions)/;

/** How many items a deck prompt asks for (null when it names no number: a free-form prompt). */
export function deckCount(prompt: string): number | null {
  const m = COUNT_RE.exec(prompt);
  return m ? Number(m[1]) : null;
}

const norm = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const keyOf = (kind: DeckKind, it: DeckItem) => norm(kind === "flashcards" ? (it as Flashcard).front : (it as QuizQuestion).question);

/** Only well-formed items: a card needs both sides, a question 2+ options and a valid answer. */
export function cleanItems(kind: DeckKind, raw: unknown): DeckItem[] {
  if (!Array.isArray(raw)) return [];
  const out: DeckItem[] = [];
  for (const r of raw) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    const source = typeof o.source === "string" && o.source.trim() ? o.source.trim() : undefined;
    if (kind === "flashcards") {
      if (typeof o.front === "string" && typeof o.back === "string" && o.front.trim() && o.back.trim())
        out.push({ front: o.front.trim(), back: o.back.trim(), ...(source ? { source } : {}) });
    } else {
      const options = Array.isArray(o.options) ? o.options.filter((x): x is string => typeof x === "string" && !!x.trim()) : [];
      const answerIndex = Number(o.answerIndex);
      if (typeof o.question === "string" && o.question.trim() && options.length >= 2 && Number.isInteger(answerIndex) && answerIndex >= 0 && answerIndex < options.length)
        out.push({
          question: o.question.trim(),
          options,
          answerIndex,
          ...(typeof o.explanation === "string" && o.explanation.trim() ? { explanation: o.explanation.trim() } : {}),
          ...(source ? { source } : {}),
        });
    }
  }
  return out;
}

/** The batch's prompt: the deck prompt for `n` items, told what earlier batches wrote. */
export function batchPrompt(prompt: string, kind: DeckKind, n: number, written: DeckItem[], part: { i: number; of: number }): string {
  let p = prompt.replace(COUNT_RE, (_m, _c, what) => `Create exactly ${n} ${what}`);
  if (part.of > 1)
    p += `\n\nThis is part ${part.i + 1} of ${part.of} of a larger set. Draw from the material in front of you now, covering it as widely as you can.`;
  if (written.length > 0) {
    // The most recent ones in full; enough to steer clear of repeats without crowding the prompt.
    const list = written
      .slice(-150)
      .map((it) => `- ${(kind === "flashcards" ? (it as Flashcard).front : (it as QuizQuestion).question).slice(0, 140)}`)
      .join("\n");
    p += `\n\nAlready written (don't repeat these or test the same fact again):\n${list}`;
  }
  return p;
}

/** The check: every item against the sources; returns verdicts by index. */
export function checkPrompt(kind: DeckKind, items: DeckItem[]): string {
  const what = kind === "flashcards" ? "flashcards" : "multiple-choice questions";
  const fix =
    kind === "flashcards"
      ? `"back": "the corrected answer"`
      : `"answerIndex": the correct option's index, "explanation": "the corrected explanation"`;
  return `Below are ${items.length} ${what} written from the sources above, numbered from 0. A student will memorise them for an exam, so check each one against the sources:
- "ok": the sources support it as written.
- "fix": its answer is wrong, incomplete or misleading according to the sources — give the correction.
- "drop": the sources don't cover it, or it can't be answered from them.
Return ONLY a JSON array with one entry per item, in order, shaped like:
[{"i": 0, "verdict": "ok"}, {"i": 1, "verdict": "fix", ${fix}}, {"i": 2, "verdict": "drop"}]

${JSON.stringify(items.map((it, i) => ({ i, ...it })))}`;
}

/** Apply the check's verdicts: corrections in, unsupported items out. Unreadable verdicts keep the item. */
export function applyCheck(kind: DeckKind, items: DeckItem[], raw: unknown): { items: DeckItem[]; fixed: number; dropped: number } {
  if (!Array.isArray(raw)) return { items, fixed: 0, dropped: 0 };
  const verdicts = new Map<number, Record<string, unknown>>();
  for (const v of raw) if (v && typeof v === "object" && Number.isInteger((v as { i?: unknown }).i)) verdicts.set((v as { i: number }).i, v as Record<string, unknown>);
  let fixed = 0;
  let dropped = 0;
  const out: DeckItem[] = [];
  items.forEach((it, i) => {
    const v = verdicts.get(i);
    if (v?.verdict === "drop") {
      dropped++;
      return;
    }
    if (v?.verdict === "fix") {
      if (kind === "flashcards" && typeof v.back === "string" && v.back.trim()) {
        out.push({ ...(it as Flashcard), back: v.back.trim() });
        fixed++;
        return;
      }
      const q = it as QuizQuestion;
      const idx = Number(v.answerIndex);
      if (kind === "quiz" && Number.isInteger(idx) && idx >= 0 && idx < q.options.length) {
        out.push({ ...q, answerIndex: idx, ...(typeof v.explanation === "string" && v.explanation.trim() ? { explanation: v.explanation.trim() } : {}) });
        fixed++;
        return;
      }
    }
    out.push(it);
  });
  return { items: out, fixed, dropped };
}

export interface DeckRun {
  kind: DeckKind;
  /** The deck prompt (studio.ts buildFlashcardsPrompt / buildQuizPrompt, plus any variety note). */
  prompt: string;
  /** System prompt for batch i of `batches`. */
  system: (i: number, batches: number) => Promise<string>;
  /** One model call: system + user prompt → reply. */
  ask: (system: string, prompt: string) => Promise<string>;
  onPhase?: (phase: string) => void;
  signal?: AbortSignal;
}

export interface DeckResult {
  items: DeckItem[];
  /** Answers corrected and items dropped by the check. */
  fixed: number;
  dropped: number;
}

/**
 * Write the deck: in one go when it's small, else in batches; every batch
 * checked against the sources it was written from. A batch that comes back
 * unreadable is tried once more; a check that comes back unreadable leaves
 * its batch as written.
 */
export async function writeDeck(run: DeckRun): Promise<DeckResult> {
  const want = deckCount(run.prompt);
  const size = BATCH_SIZE[run.kind];
  const batches = want ? Math.max(1, Math.ceil(want / size)) : 1;
  const items: DeckItem[] = [];
  const seen = new Set<string>();
  let fixed = 0;
  let dropped = 0;
  const noun = run.kind === "flashcards" ? "cards" : "questions";
  // Up to two extra batches make up for repeats and dropped items, from the stretches again.
  const attempts = want ? batches + 2 : 1;
  for (let i = 0; i < attempts; i++) {
    if (run.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const n = want ? Math.min(size, want - items.length) : 0;
    if (want && n <= 0) break;
    const part = i % batches;
    const where = batches > 1 ? ` (part ${Math.min(i + 1, batches)} of ${batches})` : "";
    run.onPhase?.(`Writing ${noun}${where}…`);
    const system = await run.system(part, batches);
    const prompt = want ? batchPrompt(run.prompt, run.kind, n, items, { i: part, of: batches }) : run.prompt;
    let batch: DeckItem[] = [];
    for (let attempt = 0; attempt < 2 && batch.length === 0; attempt++) {
      try {
        batch = cleanItems(run.kind, JSON.parse(extractJson(await run.ask(system, prompt))));
      } catch (e) {
        if (e instanceof DOMException && e.name === "AbortError") throw e;
        batch = [];
      }
    }
    batch = batch.filter((it) => {
      const k = keyOf(run.kind, it);
      if (!k || seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    if (batch.length === 0) continue;
    run.onPhase?.(`Checking answers against the sources${where}…`);
    try {
      const checked = applyCheck(run.kind, batch, JSON.parse(extractJson(await run.ask(system, checkPrompt(run.kind, batch)))));
      batch = checked.items;
      fixed += checked.fixed;
      dropped += checked.dropped;
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") throw e;
      /* the check couldn't be read: keep the batch as written */
    }
    items.push(...batch);
  }
  if (items.length === 0) throw new Error("The model returned an unexpected format. Try again.");
  return { items: want ? items.slice(0, want) : items, fixed, dropped };
}

/** " The answer check corrected 3 and dropped 1." — for the saved message; "" when it changed nothing. */
export function deckCheckNote(fixed: number, dropped: number): string {
  if (!fixed && !dropped) return "";
  const parts = [fixed ? `corrected ${fixed}` : "", dropped ? `dropped ${dropped} the sources don't support` : ""].filter(Boolean);
  return ` The answer check ${parts.join(" and ")}.`;
}
