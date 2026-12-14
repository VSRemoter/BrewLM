import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Source, SourceChunk } from "./types";

/** A fake local embeddings server with a limit on texts per request, text length, or both. */
const server = vi.hoisted(() => ({ batch: Infinity, chars: Infinity, down: false, sizes: [] as number[] }));
const stored = vi.hoisted(() => ({ chunks: [] as SourceChunk[] }));

vi.mock("../platform", () => ({
  platform: {
    fetch: async (_url: string, init?: RequestInit) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] };
      server.sizes.push(input.length);
      if (server.down) return new Response('{"error":"model not found"}', { status: 404 });
      if (input.length > server.batch)
        return new Response(JSON.stringify({ error: `batch size ${input.length} > maximum allowed batch size ${server.batch}` }), { status: 422 });
      if (input.some((t) => t.length > server.chars))
        return new Response(JSON.stringify({ error: { message: "the input length exceeds the context length" } }), { status: 400 });
      return new Response(JSON.stringify({ data: input.map(() => ({ embedding: [0.1, 0.2] })) }));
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
vi.mock("./settings", () => ({ activeKey: () => "", loadSettings: async () => ({}) }));
vi.mock("./brewlmAi", () => ({ aiConfigNow: () => ({ roles: { embedding: { model: "" } } }), brewlmSession: () => "", openRouterApi: () => ({}), planHasAi: () => false }));

const { indexSource } = await import("./rag");

const settings = (port: number) =>
  ({ provider: "local", localBaseUrl: `http://localhost:${port}/v1`, localKey: "", localEmbedModel: "bge-small", localEmbedBaseUrl: "", localEmbedKey: "" }) as never;
const book = (id: string): Source =>
  ({ id, notebook_id: "nb", type: "pdf", title: "Book", content: Array.from({ length: 150 }, (_, i) => `part ${i} ${"word ".repeat(220)}`).join("\n\n"), mime: null, text: "", pinned: 0, created_at: 1 }) as Source;

beforeEach(() => {
  Object.assign(server, { batch: Infinity, chars: Infinity, down: false, sizes: [] });
  stored.chunks = [];
});

describe("local embedding servers with limits", () => {
  it("sends smaller batches to a server that allows 32 texts, and stops asking for more", async () => {
    server.batch = 32;
    await indexSource(book("a"), settings(1));
    expect(stored.chunks.length).toBeGreaterThan(100);
    expect(stored.chunks.every((c) => c.embedding !== "")).toBe(true);
    expect(server.sizes.filter((n) => n > 32)).toHaveLength(1);
  });

  it("embeds the opening of passages a 512-token model can't hold whole", async () => {
    server.chars = 700;
    await indexSource(book("b"), settings(2));
    expect(stored.chunks.every((c) => c.embedding !== "")).toBe(true);
  });

  it("doesn't pick a failing server apart", async () => {
    server.down = true;
    await indexSource(book("c"), settings(3));
    expect(stored.chunks.every((c) => c.embedding === "")).toBe(true);
    expect(server.sizes.length).toBeLessThan(5);
  });
});
