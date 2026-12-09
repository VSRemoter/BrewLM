import { describe, expect, it, vi } from "vitest";
vi.mock("./db", () => ({ sourceText: (s: { type: string; content: string; text: string }) => (s.type === "audio" ? s.text : s.content) }));
import { parseRange, scopeSources, sliceByRange } from "./sourceRange";
import type { Source } from "./types";

describe("parseRange", () => {
  it("reads pages, slides and times the way people type them", () => {
    expect(parseRange("400-460")).toMatchObject({ unit: "page", from: 400, to: 460, label: "pages 400–460" });
    expect(parseRange("p. 12")).toMatchObject({ unit: "page", from: 12, to: 12 });
    expect(parseRange("pages 3 to 9")).toMatchObject({ unit: "page", from: 3, to: 9 });
    expect(parseRange("Slides 5–12")).toMatchObject({ unit: "slide", from: 5, to: 12 });
    expect(parseRange("0:30-1:15")).toMatchObject({ unit: "time", from: 1800, to: 4500 });
    expect(parseRange("10:00-25:00")).toMatchObject({ unit: "time", from: 600, to: 1500 });
    expect(parseRange("1:05:00-1:40:00")).toMatchObject({ unit: "time", from: 3900, to: 6000 });
    expect(parseRange("30-75 min")).toMatchObject({ unit: "time", from: 1800, to: 4500 });
  });

  it("refuses what isn't a range", () => {
    expect(parseRange("chapter twelve")).toBeNull();
    expect(parseRange("60-40")).toBeNull();
    expect(parseRange("")).toBeNull();
  });
});

describe("sliceByRange", () => {
  const book = "[Page 1]\none\n\n[Page 2]\ntwo\n\n[Page 3]\nthree";
  it("keeps the pages in range", () => {
    expect(sliceByRange(book, parseRange("2-3")!)).toBe("[Page 2]\ntwo\n\n[Page 3]\nthree");
  });
  it("reads a page range on a deck as slides", () => {
    expect(sliceByRange("[Slide 1]\na\n\n[Slide 2]\nb", parseRange("2")!)).toBe("[Slide 2]\nb");
  });
  it("keeps every timestamped block that overlaps a time range", () => {
    const t = "[Transcript]\n\n[0:00]\nstart\n\n[20:00]\nmiddle\n\n[40:00]\nlate\n\n[1:00:00]\nend";
    expect(sliceByRange(t, parseRange("0:30-0:45")!)).toBe("[20:00]\nmiddle\n\n[40:00]\nlate");
  });
});

describe("scopeSources", () => {
  const src = (id: string, type: Source["type"], content: string, text = ""): Source =>
    ({ id, notebook_id: "nb", type, title: id, content, mime: null, text, pinned: 0, created_at: 1 });

  it("makes marked copies of the part, titled with it, leaving out sources without it", () => {
    const out = scopeSources([src("book", "pdf", "[Page 1]\na\n\n[Page 2]\nb"), src("notes", "text", "no pages here")], "2");
    expect(Array.isArray(out) && out.map((s) => [s.title, s.content, s.scoped])).toEqual([["book (page 2)", "[Page 2]\nb", true]]);
  });

  it("scopes a recording by its transcript", () => {
    const out = scopeSources([src("lecture", "audio", "blob:x", "[0:00]\nhi\n\n[20:00]\nbye")], "10:00-15:00");
    expect(Array.isArray(out) && out[0].text).toBe("[0:00]\nhi");
    expect(Array.isArray(out) && out[0].content).toBe("blob:x");
  });

  it("says why when nothing matches", () => {
    expect(scopeSources([src("notes", "text", "plain")], "400-460")).toMatch(/None of the chosen sources has pages 400–460/);
    expect(scopeSources([src("notes", "text", "plain")], "chapter 3")).toMatch(/isn't a range/);
  });
});
