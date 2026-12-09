import { describe, expect, it, vi } from "vitest";
import type { Source, SourceChunk } from "./types";

/** Source ids with chunks stored. */
const indexed = new Set<string>();
/** Each chunk write, by source id. */
const writes: string[] = [];
let writing = 0;
let mostAtOnce = 0;
/** Holds every chunk write until released. */
let gate: Promise<void> = Promise.resolve();
let open: () => void = () => {};
const hold = () => {
  gate = new Promise((r) => (open = r));
};

vi.mock("../platform", () => ({ platform: {} }));
vi.mock("./db", () => ({
  chunkEmbeddings: async () => [],
  chunkRowsForNotebook: async () => [],
  chunksForSource: async () => [],
  getSetting: async () => null,
  setSetting: async () => {},
  indexedSourceIds: async () => new Set(indexed),
  sourceIndexed: async (id: string) => indexed.has(id),
  unembeddedSourceIds: async () => new Set(),
  sourceText: (s: Source) => s.content,
  uid: () => Math.random().toString(36).slice(2),
  replaceChunks: async (chunks: SourceChunk[]) => {
    writing++;
    mostAtOnce = Math.max(mostAtOnce, writing);
    await gate;
    writes.push(chunks[0].source_id);
    indexed.add(chunks[0].source_id);
    writing--;
  },
}));
vi.mock("./media", () => ({ ensureMediaText: async () => {} }));
// Local with no embedding model: keyword chunks only, no network.
vi.mock("./settings", () => ({ activeKey: () => "", loadSettings: async () => ({ provider: "local", localBaseUrl: "", localEmbedModel: "" }) }));
vi.mock("./local", () => ({
  contextBudget: () => ({ condenseGroup: 20_000, sources: 28_000 }),
  localHeaders: () => ({}),
  normalizeBaseUrl: (u: string) => u.trim().replace(/\/+$/, ""),
}));

const { ensureIndexed, indexInBackground } = await import("./rag");

let n = 0;
const sources = (count: number): Source[] => {
  n++;
  return Array.from({ length: count }, (_, k) => ({
    id: `q${n}-${k}`,
    notebook_id: `nb${n}`,
    type: "text",
    title: `S${k}`,
    content: `Text of source ${k}. `.repeat(50),
    mime: null,
    text: "",
    pinned: 0,
    created_at: k,
  })) as Source[];
};
const settle = () => new Promise((r) => setTimeout(r, 20));

describe("indexing new sources", () => {
  it("indexes dropped files one at a time, all of them", async () => {
    writes.length = 0;
    mostAtOnce = 0;
    const added = sources(5);
    indexInBackground(added);
    for (let i = 0; i < 20 && writes.length < 5; i++) await settle();
    expect(writes).toEqual(added.map((s) => s.id));
    expect(mostAtOnce).toBe(1);
  });

  it("a prompt waits for the source being indexed and indexes the rest itself; the queue then skips those", async () => {
    writes.length = 0;
    hold();
    const added = sources(3);
    indexInBackground(added);
    await settle(); // the first source is mid-write
    const prompt = ensureIndexed(added, { provider: "local", localBaseUrl: "", localEmbedModel: "" } as never);
    let ready = false;
    void prompt.then(() => (ready = true));
    await settle();
    expect(ready).toBe(false); // not answered on a half-built index
    open();
    gate = Promise.resolve();
    await prompt;
    for (let i = 0; i < 10; i++) await settle();
    // Each source written exactly once.
    expect([...writes].sort()).toEqual(added.map((s) => s.id).sort());
  });
});
