import { describe, expect, it, vi } from "vitest";
vi.mock("./local", () => ({ contextBudget: () => ({ sources: 200_000 }) }));
vi.mock("./modelLimits", () => ({ modelLimits: async (_p: string, _k: string, model: string) => (model === "big" ? { context: 1_000_000 } : model === "small" ? { context: 128_000 } : null) }));

import { chatExcerpts, chunkCost, excerptCap, FRESH_CHARS, wholeNotebookLimit } from "./chatExcerpts";
import type { RetrievedChunk } from "./rag";

/** Passages of ~2,000 characters, numbered; a ranking is a list of numbers, best first. */
const chunk = (n: number): RetrievedChunk => ({ id: `c${n}`, sourceId: "s", sourceTitle: "Book", sourceType: "pdf", page: n, text: "x".repeat(1952), score: 0 });
const ranking = (from: number, count: number) => Array.from({ length: count }, (_, i) => chunk(from + i));
const ids = (groups: RetrievedChunk[][]) => groups.flat().map((c) => c.id);
const topOf = (ranked: RetrievedChunk[]) => {
  const out: string[] = [];
  let used = 0;
  for (const c of ranked) {
    if (out.length && used + chunkCost(c) > FRESH_CHARS) break;
    out.push(c.id);
    used += chunkCost(c);
  }
  return out;
};

describe("chatExcerpts", () => {
  it("gives the first message exactly the passages it always got", () => {
    const r = ranking(0, 100);
    const out = chatExcerpts("a", "sig", r, 360_000);
    expect(out.fresh).toBe(true);
    expect(ids(out.groups)).toEqual(r.map((c) => c.id));
  });

  it("keeps earlier groups unchanged and adds only the new top passages after them", () => {
    const first = chatExcerpts("b", "sig", ranking(0, 100), 360_000);
    const next = ranking(80, 100); // overlaps the first message's passages 80–99
    const out = chatExcerpts("b", "sig", next, 360_000);
    expect(out.fresh).toBe(false);
    expect(out.groups[0]).toBe(first.groups[0]); // byte-for-byte the same first part
    // Every one of this message's top passages is in the prompt.
    for (const id of topOf(next)) expect(ids(out.groups)).toContain(id);
    // Only the missing ones were added.
    expect(out.groups[1].map((c) => c.id)).toEqual(topOf(next).filter((id) => Number(id.slice(1)) >= 100));
  });

  it("adds nothing when a follow-up's top passages are all there already", () => {
    chatExcerpts("c", "sig", ranking(0, 100), 360_000);
    const out = chatExcerpts("c", "sig", ranking(10, 40), 360_000);
    expect(out.groups).toHaveLength(1);
  });

  it("starts over with the full ranking when the cap would be passed, or the sources change", () => {
    chatExcerpts("d", "sig", ranking(0, 100), 260_000);
    const over = chatExcerpts("d", "sig", ranking(1000, 100), 260_000);
    expect(over.fresh).toBe(true);
    expect(ids(over.groups)).toEqual(ranking(1000, 100).map((c) => c.id));
    const changed = chatExcerpts("d", "other", ranking(1000, 10), 360_000);
    expect(changed.fresh).toBe(true);
  });
});

describe("limits by model window", () => {
  const s = (model: string) => ({ provider: "openrouter" as const, model, localContext: 0, localBaseUrl: "" });
  it("keeps more excerpts on a big window, never less than the usual budget", async () => {
    expect(await excerptCap(s("big"), "")).toBe(600_000);
    expect(await excerptCap(s("small"), "")).toBe(204_000);
    expect(await excerptCap(s("unknown"), "")).toBe(250_000);
    expect(await excerptCap({ ...s("x"), provider: "local" as never }, "")).toBe(200_000);
  });

  it("sends up to 400,000 characters whole only on a very large window", async () => {
    expect(await wholeNotebookLimit(s("big"), "")).toBe(400_000);
    expect(await wholeNotebookLimit(s("small"), "")).toBe(200_000);
    expect(await wholeNotebookLimit(s("unknown"), "")).toBe(200_000);
  });
});
