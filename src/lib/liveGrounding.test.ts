/**
 * Studio → Live reads a big notebook without waiting on an AI call
 * (studioGrounding.ts quickSystemPrompt): passages spread through every
 * source, within budget,
 */
import { describe, expect, it, vi } from "vitest";
import type { RetrievedChunk } from "./rag";
import type { Source } from "./types";
import { medBlock } from "./fixtures/notebooks";

const built: { retrieved?: RetrievedChunk[]; notes?: string }[] = [];
const kept = new Map<string, string>();
vi.mock("../platform", () => ({ platform: {} }));
vi.mock("../components/ChatPanel", () => ({
  buildSystemPrompt: (_s: Source[], _m: unknown[], retrieved: RetrievedChunk[] | undefined, opts: { notes?: string }) => {
    built.push({ retrieved, notes: opts.notes });
    return "system";
  },
}));
vi.mock("./db", () => ({
  chunksForSource: async () => [],
  sourceText: (s: Source) => s.content,
  uid: () => "id",
  getSetting: async (k: string) => kept.get(k) ?? "",
  setSetting: async () => {},
}));
vi.mock("./media", () => ({ ensureMediaText: async () => {} }));
vi.mock("./settings", () => ({ activeKey: () => "", loadSettings: async () => ({}) }));
vi.mock("./local", () => ({
  contextBudget: () => ({ sources: 200_000, condenseGroup: 20_000 }),
  ensureServerContext: async () => {},
  localHeaders: () => ({}),
  normalizeBaseUrl: (u: string) => u,
}));
const llm = vi.fn();
vi.mock("./llm", async (orig) => ({ ...(await orig<object>()), complete: llm, stream: llm }));

const { quickSystemPrompt } = await import("./studioGrounding");
const BUDGET = { sources: 32_000, perSource: 16_000, constitution: 4_000, mentions: 0, history: 0, condenseGroup: 32_000, maxOutput: 1024 };

const asSources = () =>
  medBlock().sources.map(
    (s, i) => ({ id: `s${i}`, notebook_id: "nb", type: "text", title: s.title, content: s.text, mime: null, text: "", pinned: 0, created_at: i }) as Source
  );

describe("Live grounding on a med block", () => {
  it("starts with no AI call, spreads passages through every source and stays in budget", async () => {
    built.length = 0;
    const sources = asSources();
    await quickSystemPrompt(sources, { budget: BUDGET });
    expect(llm).not.toHaveBeenCalled();
    const passages = built[0].retrieved ?? [];
    expect(passages.reduce((n, p) => n + p.text.length + 48, 0)).toBeLessThanOrEqual(BUDGET.sources);
    expect(new Set(passages.map((p) => p.sourceTitle)).size).toBe(sources.length);
  });

  it("reads one big book from start to end, not just its opening", async () => {
    built.length = 0;
    const book = asSources().filter((s) => s.title === "Pathology Review (800 pages).pdf");
    await quickSystemPrompt(book, { budget: BUDGET });
    const pages = (built[0].retrieved ?? []).map((p) => p.page ?? 0);
    expect(pages.length).toBeGreaterThan(5);
    expect(Math.min(...pages)).toBe(1);
    expect(Math.max(...pages)).toBeGreaterThan(600);
  });
});
