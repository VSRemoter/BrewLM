import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Source } from "./types";

/** The image reader: answers per page, or fails pages listed in `failing`. */
const reader = vi.hoisted(() => ({
  failing: new Set<number>(),
  calls: [] as number[],
  answer: (page: number) => (page === 2 ? "NONE" : `figure on ${page}`),
}));
const store = vi.hoisted(() => ({ content: "", title: "Book.pdf", indexed: 0 }));

vi.mock("./source", () => ({
  openPdf: async () => ({ pages: 10, render: async (n: number) => `page:${n}`, close: async () => {} }),
}));
vi.mock("./media", () => ({
  mediaProviders: () => ["openai"],
  describeImage: async (img: string | Blob) => {
    const page = typeof img === "string" ? Number(img.split(":")[1]) : 0;
    reader.calls.push(page);
    if (reader.failing.has(page)) return { text: "", warning: "HTTP 503" };
    return { text: reader.answer(page) };
  },
}));
vi.mock("./settings", () => ({ loadSettings: async () => ({}) }));
vi.mock("./db", () => ({
  sourceTitleContent: async () => ({ title: store.title, content: store.content }),
  updateSource: async (_id: string, title: string, content: string) => {
    store.title = title;
    store.content = content;
  },
}));
vi.mock("./rag", () => ({ indexInBackground: () => void store.indexed++ }));

import { mergeVisuals, queueVisuals, retryVisuals } from "./visualRead";
import { sourceStatus } from "./sourceStatus";

const src = (id: string): Source => ({
  id,
  notebook_id: "nb",
  type: "pdf",
  title: "Book.pdf",
  content: "",
  mime: null,
  text: "",
  pinned: 0,
  created_at: 1,
});

beforeEach(() => {
  reader.failing.clear();
  reader.calls = [];
  store.content = "[Page 1]\nIntro\n\n[Page 2]\nText\n\n[Page 3]";
  store.title = "Book.pdf";
  store.indexed = 0;
});

describe("mergeVisuals", () => {
  it("puts each reading under its page, and adds missing sections in order", () => {
    const out = mergeVisuals("[Slide 1]\nTitle\n\n[Slide 3]\nEnd", [
      { marker: "Slide", n: 1, kind: "image", text: "A bar chart" },
      { marker: "Slide", n: 2, kind: "image", text: "A diagram" },
    ]);
    expect(out).toBe(
      "[Slide 1]\nTitle\n[Picture on slide 1, described by AI]\nA bar chart\n\n[Slide 2]\n[Picture on slide 2, described by AI]\nA diagram\n\n[Slide 3]\nEnd"
    );
  });

  it("puts a Word picture's description at its marker, and removes a decorative one's marker", () => {
    const out = mergeVisuals("Intro\n[Picture 1]\nMiddle\n[Picture 2]\nEnd", [
      { marker: "Picture", n: 1, kind: "docImage", text: "A nephron diagram" },
      { marker: "Picture", n: 2, kind: "docImage", text: "" },
    ]);
    expect(out).toBe("Intro\n[Picture 1, described by AI]\nA nephron diagram\nMiddle\n\nEnd");
  });

  it("marks a scanned page's text as read by AI", () => {
    expect(mergeVisuals("[Page 3]", [{ marker: "Page", n: 3, kind: "scan", text: "Holding: affirmed." }])).toBe(
      "[Page 3]\n(Scanned page, read by AI)\nHolding: affirmed."
    );
  });
});

describe("reading pages in the background", () => {
  it("writes what it read into the source, skips pages with nothing to add, and re-indexes", async () => {
    const warnings = await queueVisuals(src("v1"), [
      { kind: "figure", page: 1 },
      { kind: "figure", page: 2 },
      { kind: "scan", page: 3 },
    ], new Blob([]));
    expect(warnings).toEqual([]);
    expect(store.content).toContain("[Page 1]\nIntro\n[Figures on page 1, described by AI]\nfigure on 1");
    expect(store.content).not.toContain("NONE");
    expect(store.content).toContain("[Page 3]\n(Scanned page, read by AI)\nfigure on 3");
    expect(store.indexed).toBe(1);
    expect(sourceStatus("v1")).toBeUndefined();
  });

  it("keeps what it read before a failure, and Retry reads only the rest", async () => {
    reader.failing.add(3);
    const warnings = await queueVisuals(src("v2"), [
      { kind: "figure", page: 1 },
      { kind: "scan", page: 3 },
    ], new Blob([]));
    expect(warnings[0]).toMatch(/1 of 2 pages/);
    expect(store.content).toContain("figure on 1");
    const st = sourceStatus("v2");
    expect(st?.kind).toBe("failed");
    expect(st && st.kind !== "working" && st.retry).toBe("visuals");

    reader.failing.clear();
    reader.calls = [];
    await retryVisuals(src("v2"));
    expect(reader.calls).toEqual([3]);
    expect(store.content.match(/figure on 1/g)).toHaveLength(1);
    expect(store.content).toContain("figure on 3");
    expect(sourceStatus("v2")).toBeUndefined();
  });

  it("waits to be asked when there are very many pages, with an estimate", async () => {
    const tasks = Array.from({ length: 400 }, (_, i) => ({ kind: "scan" as const, page: i + 1 }));
    await queueVisuals(src("v3"), tasks, new Blob([]));
    expect(reader.calls).toEqual([]);
    const st = sourceStatus("v3");
    expect(st?.kind).toBe("note");
    expect(st && st.kind !== "working" && st.actionLabel).toBe("Read them");
    expect(st && st.kind !== "working" && st.message).toMatch(/400 pages scanned.*about \d+ min/);
  });
});
