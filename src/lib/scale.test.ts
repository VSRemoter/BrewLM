/**
 * BrewLM at heavy-user scale (fixtures/notebooks.ts): every needle hidden in
 * a med block, a PhD literature review and a bar-prep notebook is found by
 * search, quickly, and long recordings are kept whole.
 */
import { describe, expect, it, vi } from "vitest";
import type { ChunkRow } from "./db";
import { ALL_NOTEBOOKS, type FixtureNotebook } from "./fixtures/notebooks";

vi.mock("../platform", () => ({ platform: {} }));
vi.mock("./db", () => ({ sourceText: (s: { content: string }) => s.content, uid: () => "id" }));
vi.mock("./media", () => ({ ensureMediaText: async () => {} }));
vi.mock("./settings", () => ({ activeKey: () => "", loadSettings: async () => ({}) }));

const { chunkText, retrievalOrder } = await import("./rag");

/** The notebook's search index, as the database would hold it (keyword-only: no embeddings in tests). */
function index(nb: FixtureNotebook): ChunkRow[] {
  return nb.sources.flatMap((s, si) =>
    chunkText(s.text).map((c) => ({
      id: `${si}:${c.seq}`,
      source_id: s.title,
      notebook_id: nb.name,
      seq: c.seq,
      page: c.page,
      text: c.text,
      has_embedding: 0,
    }))
  );
}

describe.each(ALL_NOTEBOOKS.map((make) => [make().name, make] as const))("%s", (_name, make) => {
  const nb = make();
  const rows = index(nb);
  const chars = nb.sources.reduce((n, s) => n + s.text.length, 0);

  it("is the size of a real heavy-user notebook", () => {
    expect(chars).toBeGreaterThan(2_500_000);
    expect(rows.length).toBeGreaterThan(2500);
  });

  it.each(nb.needles.filter((n) => !n.needsVision).map((n) => [n.question, n] as const))("finds the answer to “%s”", (_q, needle) => {
    const started = performance.now();
    const { scored } = retrievalOrder(rows, null, needle.question);
    const ms = performance.now() - started;
    const top = scored.slice(0, 10).map((x) => x.c);
    const hit = top.find((c) => c.text.includes(needle.answer));
    expect(hit, `“${needle.answer}” not in the top 10`).toBeDefined();
    expect(hit!.source_id).toBe(needle.sourceTitle);
    // On the UI thread for every message: must stay well under a second (generous for slow CI machines).
    expect(ms).toBeLessThan(1500);
  });
});

describe("long recordings", () => {
  it("a 5-hour review keeps its final hour in the index", () => {
    const bar = ALL_NOTEBOOKS[2]();
    const day4 = bar.sources.find((s) => s.title.startsWith("Bar review day 4"))!;
    expect(day4.text.length).toBeGreaterThan(200_000); // past the old transcript cap
    const last = chunkText(day4.text).at(-1)!;
    expect(last.text.length).toBeGreaterThan(0);
    expect(day4.text.endsWith(last.text)).toBe(true);
  });
});
