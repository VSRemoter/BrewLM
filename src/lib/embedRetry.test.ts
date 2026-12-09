import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Source, SourceChunk } from "./types";

/**
 * A fake embeddings endpoint. Batches are numbered in the order they're
 * asked for; `failNext` makes the next n requests fail with `status`.
 */
const api = vi.hoisted(() => ({
  requests: [] as string[],
  failNext: 0,
  status: 429,
  /** Fail every request with a text containing this (a batch that keeps failing). */
  failFirstText: "" as string,
}));
const stored = vi.hoisted(() => ({ chunks: [] as SourceChunk[] }));

vi.mock("../platform", () => ({
  platform: {
    fetch: async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { input: string[] };
      api.requests.push(body.input[0].slice(0, 12));
      if (api.failNext > 0) {
        api.failNext--;
        return new Response("busy", { status: api.status });
      }
      if (api.failFirstText && body.input.some((t) => t.includes(api.failFirstText))) return new Response("down", { status: 503 });
      return new Response(JSON.stringify({ data: body.input.map(() => ({ embedding: [0.1, 0.2, 0.3] })) }));
    },
  },
}));
vi.mock("./db", () => ({
  chunkEmbeddings: async () => [],
  chunkRowsForNotebook: async () => [],
  chunksForSource: async () => [],
  getSetting: async () => null,
  setSetting: async () => {},
  indexedSourceIds: async () => new Set(),
  sourceIndexed: async () => false,
  unembeddedSourceIds: async () => new Set(),
  sourceText: (s: Source) => s.content,
  uid: () => Math.random().toString(36).slice(2),
  replaceChunks: async (chunks: SourceChunk[]) => {
    stored.chunks = chunks;
  },
}));
vi.mock("./media", () => ({ ensureMediaText: async () => {} }));
vi.mock("./settings", () => ({ activeKey: () => "k", loadSettings: async () => ({ provider: "openai", openaiKey: "sk-test" }) }));
vi.mock("./brewlmAi", () => ({ aiConfigNow: () => ({ roles: { embedding: { model: "" } } }), brewlmSession: () => "", openRouterApi: () => ({}), planHasAi: () => false }));
vi.mock("./retry", async (importOriginal) => {
  const real = await importOriginal<typeof import("./retry")>();
  return { ...real, withRetry: <T,>(fn: (a: number) => Promise<T>, o: object = {}) => real.withRetry(fn, { ...o, wait: async () => {} }) };
});

const { indexSource } = await import("./rag");
const { sourceStatus } = await import("./sourceStatus");

/** A source of about `chunks` index chunks, each opening with its number so batches can be told apart. */
const book = (id: string, chunks: number): Source => ({
  id,
  notebook_id: "nb",
  type: "pdf",
  title: "Textbook",
  content: Array.from({ length: chunks }, (_, i) => `chunk${String(i).padStart(4, "0")} ${"word ".repeat(220)}`).join("\n\n"),
  mime: null,
  text: "",
  pinned: 0,
  created_at: 1,
});

beforeEach(() => {
  api.requests = [];
  api.failNext = 0;
  api.status = 429;
  api.failFirstText = "";
  stored.chunks = [];
});

describe("indexing a big source for search", () => {
  it("rides out a rate limit and stores every embedding", async () => {
    api.failNext = 2;
    await indexSource(book("b1", 200));
    expect(stored.chunks.length).toBeGreaterThan(150);
    expect(stored.chunks.every((c) => c.embedding !== "")).toBe(true);
    expect(sourceStatus("b1")).toBeUndefined();
  });

  it("falls back to keyword search on a lasting failure, says so, and resumes from the batches already done", async () => {
    const src = book("b2", 200);
    // A batch past the first two keeps failing.
    api.failFirstText = "chunk0150";
    await indexSource(src);
    expect(stored.chunks.length).toBeGreaterThan(150);
    expect(stored.chunks.every((c) => c.embedding === "")).toBe(true);
    const st = sourceStatus("b2");
    expect(st?.kind).toBe("note");
    expect(st && "retry" in st && st.retry).toBe("index");

    // The service is back: only the batches not done before are sent.
    api.failFirstText = "";
    api.requests = [];
    await indexSource(src);
    // The first two batches (about 128 chunks) aren't asked for again.
    expect(api.requests.length).toBeGreaterThan(0);
    expect(api.requests.every((r) => r >= "chunk0100")).toBe(true);
    expect(stored.chunks.every((c) => c.embedding !== "")).toBe(true);
    expect(sourceStatus("b2")).toBeUndefined();
  });

  it("doesn't hammer a bad key", async () => {
    api.failNext = 99;
    api.status = 401;
    await indexSource(book("b3", 10));
    expect(api.requests).toHaveLength(1);
    api.failNext = 0;
  });
});
