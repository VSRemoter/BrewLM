import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Source } from "./types";

/** What buildSystemPrompt was asked to build. */
let built: { retrieved?: unknown[]; opts: { whole?: boolean; notes?: string; budget: { sources: number } } } | null = null;
let notesTarget = 0;
let passageRoom = 0;

vi.mock("../components/ChatPanel", () => ({
  buildSystemPrompt: (_s: Source[], _m: unknown[], retrieved: unknown[] | undefined, opts: never) => {
    built = { retrieved, opts };
    return "system";
  },
}));
vi.mock("./db", () => ({ chunksForSource: async () => [], sourceText: (s: Source) => s.content }));
vi.mock("./local", () => ({
  contextBudget: () => ({ sources: 10_000 }),
  ensureServerContext: async () => {},
}));
vi.mock("./rag", () => ({
  ensureIndexed: async () => {},
  isRetrievable: (s: Source) => s.content.length > 0,
  wholeNotebookFits: (sources: Source[], max: number) => sources.reduce((n, s) => n + s.content.length, 0) <= max,
  notebookNotes: async (_nb: string, _s: Source[], _settings: unknown, target: number) => {
    notesTarget = target;
    return "n".repeat(3000);
  },
  rankChunks: async (_s: Source[], _q: string, _settings: unknown, room: number) => {
    passageRoom = room;
    return [{ id: "c1" }];
  },
}));

const { studioSystemPrompt, NOTES_SHARE } = await import("./studioGrounding");

const source = (chars: number, i = 1) =>
  ({ id: `s${i}`, notebook_id: "nb", title: `S${i}`, type: "text", content: "x".repeat(chars) }) as Source;
const settings = { provider: "openrouter", model: "m" } as never;

describe("studioSystemPrompt", () => {
  beforeEach(() => {
    built = null;
    notesTarget = passageRoom = 0;
  });

  it("sends every source whole when the notebook fits", async () => {
    await studioSystemPrompt([source(4000), source(4000, 2)], settings, { query: "q" });
    expect(built?.opts.whole).toBe(true);
    expect(built?.opts.notes).toBeUndefined();
  });

  it("sends notes on every source plus passages in the rest of the budget when it doesn't", async () => {
    await studioSystemPrompt([source(8000), source(8000, 2)], settings, { query: "q" });
    expect(notesTarget).toBe(10_000 * NOTES_SHARE);
    expect(built?.opts.notes).toHaveLength(3000);
    expect(passageRoom).toBe(7000);
    expect(built?.opts.budget.sources).toBe(7000);
    expect(built?.retrieved).toHaveLength(1);
  });
});
