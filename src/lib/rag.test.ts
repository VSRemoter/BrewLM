import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChunkRow } from "./db";
import type { Source } from "./types";

/** Every note call the model got, with the signal it was sent. */
const calls: AbortSignal[] = [];
/** The prompt of every note call. */
const prompts: string[] = [];
/** The model of every note call. */
const models: string[] = [];
/** Answer note calls at once (true) or hold them until release() (false). */
let instant = false;
/** The settings table, for the notes cache. */
const store = new Map<string, string>();
/** Resolves every model call still waiting. */
let release: () => void = () => {};

vi.mock("../platform", () => ({ platform: {} }));
vi.mock("./db", () => ({
  chunksForSource: async () => [],
  getSetting: async (k: string) => store.get(k) ?? null,
  setSetting: async (k: string, v: string) => void store.set(k, v),
  sourceText: (s: Source) => s.content,
  uid: () => "id",
}));
vi.mock("./media", () => ({ ensureMediaText: async () => {} }));
vi.mock("./settings", () => ({ activeKey: () => "key", loadSettings: async () => ({}) }));
vi.mock("./local", () => ({
  contextBudget: () => ({ condenseGroup: 20_000, sources: 28_000 }),
  loadLocalServer: async () => null,
  localHeaders: () => ({}),
  normalizeBaseUrl: (u: string) => u.trim().replace(/\/+$/, ""),
}));
vi.mock("./usage", () => ({
  addUsage: () => {},
  newUsageAccumulator: () => ({}),
  recordAccumulated: async () => {},
}));
vi.mock("./llm", () => ({
  complete: (opts: { signal?: AbortSignal; model: string; messages: { content: string }[] }) => {
    const signal = opts.signal!;
    calls.push(signal);
    models.push(opts.model);
    prompts.push(opts.messages[0].content);
    if (instant) return Promise.resolve("notes");
    return new Promise<string>((resolve, reject) => {
      if (signal.aborted) return reject(new DOMException("Aborted", "AbortError"));
      signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      const prev = release;
      release = () => {
        prev();
        resolve("notes");
      };
    });
  },
}));

const { embedTargets, excerptByRelevance, notebookNotes, retrievalOrder, shareNotes, sourceNoteTarget } = await import("./rag");
const { aiConfigNow } = await import("./brewlmAi");

let n = 0;
/** `count` sources of `chars` each (20k: over a source's note target, so the model is called). */
const notebook = (count = 3, chars = 20_000): Source[] => {
  n++;
  return Array.from({ length: count }, (_, k) => ({
    id: `s${n}-${k + 1}`,
    notebook_id: `nb${n}`,
    type: "text",
    title: `Source ${k + 1}`,
    content: `${k + 1}`.padEnd(chars, "x"),
    mime: null,
    text: "",
    pinned: 0,
    created_at: k,
  })) as Source[];
};
const TARGET = 28_000;
const notesFor = (sources: Source[], signal?: AbortSignal) =>
  notebookNotes(sources[0].notebook_id, sources, settings, TARGET, undefined, signal);
const settings = { provider: "openrouter", model: "m" } as never;
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("notebookNotes cancel", () => {
  beforeEach(() => {
    calls.length = 0;
    prompts.length = 0;
    instant = false;
    store.clear();
    release = () => {};
  });

  it("stops the model calls when its only caller cancels", async () => {
    const sources = notebook();
    const ctrl = new AbortController();
    const run = notesFor(sources, ctrl.signal);
    await tick();
    expect(calls.length).toBeGreaterThan(0);
    ctrl.abort();
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    expect(calls.every((s) => s.aborted)).toBe(true);
  });

  it("keeps going for a second job when the first one cancels", async () => {
    const sources = notebook();
    const a = new AbortController();
    const b = new AbortController();
    const first = notesFor(sources, a.signal);
    const second = notesFor(sources, b.signal);
    await tick();
    a.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    expect(calls.some((s) => s.aborted)).toBe(false);
    instant = true; // calls that start later (the third source) answer at once
    release();
    await expect(second).resolves.toContain("notes");
  });

  it("starts a fresh pass after every caller cancelled", async () => {
    const sources = notebook();
    const a = new AbortController();
    const first = notesFor(sources, a.signal);
    await tick();
    a.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    const again = notesFor(sources);
    await tick();
    instant = true;
    release();
    await expect(again).resolves.toContain("notes");
  });
});

describe("notebookNotes coverage", () => {
  beforeEach(() => {
    calls.length = 0;
    prompts.length = 0;
    models.length = 0;
    instant = true;
    store.clear();
  });

  it("writes notes on the user's own model with their own key", async () => {
    await notesFor(notebook(2));
    expect(models).toEqual(["m", "m"]);
  });

  it("writes notes on BrewLM AI's cheap background model, whatever tier chat uses", async () => {
    const sources = notebook(2);
    await notebookNotes(sources[0].notebook_id, sources, { provider: "brewlm", model: "openai/gpt-6.1-sol" } as never, TARGET);
    expect(models).toHaveLength(2);
    expect(models.every((m) => m === aiConfigNow().roles.background)).toBe(true);
    expect(aiConfigNow().roles.background).not.toBe("openai/gpt-6.1-sol");
  });

  it("makes no calls when each source's share is too small for notes worth writing", async () => {
    // A small local window over a big notebook: ~100 characters each.
    const sources = notebook(36);
    const target = sources.reduce((n, s) => n + `### ${s.title}\n`.length + 2, 0) + 36 * 100;
    const notes = await notebookNotes(sources[0].notebook_id, sources, settings, target);
    expect(calls).toHaveLength(0);
    for (const s of sources) expect(notes).toContain(`### ${s.title}\n${s.content.slice(0, 100)}`);
    expect(notes.length).toBeLessThanOrEqual(target);
  });

  it("still writes notes for the sources whose share is worth it", async () => {
    // One long source among short ones: the short ones keep their text, the long one gets notes.
    const [big] = notebook(1, 40_000);
    const small = notebook(5, 300).map((s) => ({ ...s, notebook_id: big.notebook_id }));
    const all = [big, ...small];
    const notes = await notebookNotes(big.notebook_id, all, settings, 5000);
    expect(calls.length).toBeGreaterThan(0);
    for (const s of small) expect(notes).toContain(s.content);
  });

  it("covers every source, not just the first 12", async () => {
    const sources = notebook(29);
    const notes = await notesFor(sources);
    for (const s of sources) expect(notes).toContain(`### ${s.title}\n`);
    expect(calls).toHaveLength(29);
  });

  it("keeps a short source as it is, with no model call", async () => {
    const sources = notebook(3, 1000);
    const notes = await notesFor(sources);
    expect(calls).toHaveLength(0);
    expect(notes).toContain(sources[2].content);
  });

  it("writes a source's notes once and reuses them while its text is the same", async () => {
    const sources = notebook(2);
    await notesFor(sources);
    expect(calls).toHaveLength(2);
    // A new source: only it is read; the cached notes cover the others.
    const more = [...sources, { ...sources[0], id: `${sources[0].id}-new`, title: "New", created_at: 9 }];
    const notes = await notesFor(more);
    expect(calls).toHaveLength(3);
    expect(notes).toContain("### New\n");
  });

  it("reads all of a long source with no index, not just its start", async () => {
    const [book] = notebook(1, 70_000);
    await notesFor([book]);
    // 70k characters in 20k pieces: four notes, the last one from the very end.
    expect(prompts.length).toBeGreaterThanOrEqual(4);
  });
});

describe("shareNotes", () => {
  it("lets short notes keep everything and splits the rest", () => {
    expect(shareNotes([100, 5000, 5000], 4100)).toEqual([100, 2000, 2000]);
  });
  it("gives everything when it all fits", () => {
    expect(shareNotes([100, 200], 1000)).toEqual([100, 200]);
  });
});

describe("sourceNoteTarget", () => {
  it("stays within bounds", () => {
    expect(sourceNoteTarget(1000)).toBe(3000);
    expect(sourceNoteTarget(40_000)).toBe(6000);
    expect(sourceNoteTarget(2_000_000)).toBe(40_000);
  });
});

describe("local embeddings", () => {
  const local = (over: object) =>
    ({ provider: "local", localBaseUrl: "http://127.0.0.1:8080/v1", localKey: "chat-key", localEmbedModel: "nomic-embed-text", localEmbedBaseUrl: "", localEmbedKey: "", ...over }) as never;

  it("embed on the chat server by default", () => {
    expect(embedTargets(local({}))).toEqual([
      { url: "http://127.0.0.1:8080/v1/embeddings", key: "chat-key", model: "nomic-embed-text", local: true },
    ]);
  });

  it("embed on their own server when one is set (a chat engine without embeddings)", () => {
    expect(embedTargets(local({ localEmbedBaseUrl: "http://localhost:11434/v1", localEmbedKey: "" }))).toEqual([
      { url: "http://localhost:11434/v1/embeddings", key: "", model: "nomic-embed-text", local: true },
    ]);
  });

  it("use keyword search with no embedding model, and never a cloud key", () => {
    expect(embedTargets(local({ localEmbedModel: "", openrouterKey: "or-key" }))).toEqual([]);
  });
});

describe("excerptByRelevance", () => {
  const filler = (word: string, n: number) => Array.from({ length: n }, (_, i) => `${word} sentence number ${i}.`).join(" ");
  const doc = `Intro to the review. ${filler("alpha", 60)} The binomial distribution counts successes in n trials. ${filler("gamma", 60)}`;
  it("keeps the opening and the matching part, in reading order, within the cap", () => {
    const got = excerptByRelevance([{ label: "Review", text: doc }], "binomial distribution", 3000);
    const text = got.map((c) => c.text).join(" ");
    expect(text.startsWith("Intro to the review.")).toBe(true);
    expect(text).toContain("binomial distribution");
    expect(got.reduce((n, c) => n + c.text.length + 8, 0)).toBeLessThanOrEqual(3000);
    expect(got.map((c) => c.seq)).toEqual([...got.map((c) => c.seq)].sort((a, b) => a - b));
  });
  it("with no matching words, reads from the start", () => {
    const got = excerptByRelevance([{ label: "Review", text: doc }], "zzz", 1500);
    expect(got[0].seq).toBe(0);
  });
});

describe("retrievalOrder", () => {
  const row = (id: string, source: string, seq: number, text: string): ChunkRow => ({
    id,
    source_id: source,
    notebook_id: "nb",
    seq,
    page: null,
    text,
    has_embedding: 1,
  });
  // Rows arrive ordered by source id, as the database returns them.
  const live = [
    row("a0", "aaa", 0, "Preface to the unrelated workbook."),
    row("a1", "aaa", 1, "Workbook exercises on algebra."),
    row("a2", "aaa", 2, "Workbook answers."),
    row("b0", "bbb", 0, "Lab safety rules for the course."),
    row("b1", "bbb", 1, "Lab equipment list."),
    row("z0", "zzz", 0, "Chapter one of the textbook: membranes."),
    row("z1", "zzz", 1, "Chapter twelve: synaptic transmission."),
    row("z2", "zzz", 2, "Final chapter: the conclusion of the textbook."),
  ];

  it("takes a positional question's boundary chunks from the best-matching source, not the first by id", () => {
    // The textbook (zzz) is what the embeddings find; aaa and bbb sort first by id.
    const vectors = [0.1, 0.1, 0.1, 0.2, 0.2, 0.7, 0.8, 0.9];
    const { boundary } = retrievalOrder(live, vectors, "What is the conclusion at the very end of the textbook?");
    expect(boundary.map((c) => c.id)).toContain("z2");
    expect(boundary.every((c) => c.source_id !== "aaa")).toBe(true);
  });

  it("ranks an exact rare term that embeddings blur, alongside the semantic matches", () => {
    const rows = [
      row("c0", "ccc", 0, "Calcium channels open when the membrane depolarizes."),
      row("c1", "ccc", 1, "Voltage-gated channels in general."),
      row("c2", "ccc", 2, "Ziconotide is a blocker used for severe chronic pain."),
      row("c3", "ccc", 3, "History of pharmacology."),
    ];
    // Embeddings put the ziconotide chunk last.
    const { scored } = retrievalOrder(rows, [0.9, 0.8, 0.1, 0.2], "ziconotide");
    expect(scored[0].c.id).toBe("c2");
    expect(scored.map((x) => x.c.id)).toContain("c0");
  });

  it("falls back to keywords alone when most chunks have no comparable vector", () => {
    const { scored } = retrievalOrder(live, [null, null, null, null, null, null, null, 0.9], "lab equipment");
    expect(scored[0].c.id).toBe("b1");
    expect(scored.every((x) => x.score > 0)).toBe(true);
  });

  it("uses the biggest source for a positional question with no signal at all", () => {
    const { boundary, scored } = retrievalOrder(live, null, "how does it end?");
    expect(scored).toHaveLength(0);
    expect(boundary.map((c) => c.id)).toEqual(["a1", "a2"]);
  });
});
