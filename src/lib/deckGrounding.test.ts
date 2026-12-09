/**
 * A big deck's batches each read their own stretch of the material, and
 * together they cover all of it (studioGrounding.ts deckSystemPrompts), on
 * the heavy med-block notebook.
 */
import { describe, expect, it, vi } from "vitest";
import type { RetrievedChunk } from "./rag";
import type { Source } from "./types";
import { medBlock } from "./fixtures/notebooks";

const built: RetrievedChunk[][] = [];
vi.mock("../platform", () => ({ platform: {} }));
vi.mock("../components/ChatPanel", () => ({
  buildSystemPrompt: (_s: Source[], _m: unknown[], retrieved: RetrievedChunk[]) => {
    built.push(retrieved);
    return "system";
  },
}));
vi.mock("./db", () => ({ chunksForSource: async () => [], sourceText: (s: Source) => s.content, uid: () => "id" }));
vi.mock("./media", () => ({ ensureMediaText: async () => {} }));
vi.mock("./settings", () => ({ activeKey: () => "", loadSettings: async () => ({}) }));
vi.mock("./local", () => ({
  contextBudget: () => ({ sources: 200_000, condenseGroup: 20_000 }),
  ensureServerContext: async () => {},
  localHeaders: () => ({}),
  normalizeBaseUrl: (u: string) => u,
}));

const { deckSystemPrompts } = await import("./studioGrounding");

describe("deck batches on a med block", () => {
  it("give each batch its own stretch, within budget, covering the book and every lecture", async () => {
    const nb = medBlock();
    // Scoped copies: read in memory, as a page range would be (no index needed for the test).
    const sources = nb.sources.map(
      (s, i) => ({ id: `s${i}`, notebook_id: "nb", type: "text", title: s.title, content: s.text, mime: null, text: "", pinned: 0, created_at: i, scoped: true }) as Source
    );
    const system = await deckSystemPrompts(sources, {} as never, 8);
    for (let i = 0; i < 8; i++) await system(i);
    expect(built).toHaveLength(8);
    for (const passages of built) {
      expect(passages.reduce((n, p) => n + p.text.length + 48, 0)).toBeLessThanOrEqual(200_000);
    }
    // In order: batch 1 opens the book, the last batch reaches the last lecture.
    expect(built[0][0].sourceTitle).toBe("Pathology Review (800 pages).pdf");
    expect(built[0][0].page).toBe(1);
    expect(built[7].some((p) => p.sourceTitle === "Lecture 60 recording.m4a")).toBe(true);
    // Every source turns up in some batch.
    const seen = new Set(built.flat().map((p) => p.sourceTitle));
    expect(seen.size).toBe(sources.length);
  });
});
