import { describe, expect, it } from "vitest";
import {
  addQuote,
  cleanQuote,
  DEFAULT_QUOTES,
  editQuote,
  parseQuoteArg,
  parseQuotes,
  pickQuote,
  QUOTE_AUTHOR_MAX,
  QUOTE_LIMIT,
  QUOTE_TEXT_MAX,
  serializeQuotes,
  type ChatQuote,
} from "./quotes";

const many = (n: number): ChatQuote[] => Array.from({ length: n }, (_, i) => ({ text: `Quote ${i}`, author: "" }));

describe("stored quotes", () => {
  it("reads an unset setting as the built-in list, and stores that list as unset", () => {
    expect(parseQuotes("")).toEqual(DEFAULT_QUOTES);
    expect(serializeQuotes(parseQuotes(""))).toBe("");
  });

  it("keeps an emptied list empty", () => {
    expect(serializeQuotes([])).toBe("[]");
    expect(parseQuotes("[]")).toEqual([]);
  });

  it("falls back to the built-in list on garbage", () => {
    expect(parseQuotes("{nope")).toEqual(DEFAULT_QUOTES);
    expect(parseQuotes('{"a":1}')).toEqual(DEFAULT_QUOTES);
  });

  it("cleans what a synced or hand-edited value holds", () => {
    const raw = JSON.stringify([
      { text: "  “Stay   curious.”  ", author: " — Anonymous " },
      { text: "stay curious." },
      { text: "", author: "Nobody" },
      42,
      { text: "x".repeat(500), author: "y".repeat(500) },
    ]);
    const list = parseQuotes(raw);
    expect(list).toHaveLength(2);
    expect(list[0]).toEqual({ text: "Stay curious.", author: "Anonymous" });
    expect(list[1].text).toHaveLength(QUOTE_TEXT_MAX);
    expect(list[1].author).toHaveLength(QUOTE_AUTHOR_MAX);
  });

  it("holds at most the limit", () => {
    expect(parseQuotes(JSON.stringify(many(QUOTE_LIMIT + 10)))).toHaveLength(QUOTE_LIMIT);
  });
});

describe("adding and editing", () => {
  it("adds to the end", () => {
    const r = addQuote([{ text: "A", author: "" }], { text: "B", author: "Me" });
    expect(r.ok && r.list).toEqual([
      { text: "A", author: "" },
      { text: "B", author: "Me" },
    ]);
  });

  it("refuses empty, duplicate and over-the-limit quotes", () => {
    expect(addQuote([], { text: "  ", author: "x" }).ok).toBe(false);
    expect(addQuote([{ text: "Stay curious.", author: "" }], { text: '"stay  curious."', author: "" }).ok).toBe(false);
    const full = addQuote(many(QUOTE_LIMIT), { text: "One more", author: "" });
    expect(full.ok).toBe(false);
    expect(!full.ok && full.error).toContain(String(QUOTE_LIMIT));
  });

  it("edits in place, and lets a quote keep its own text", () => {
    const list = [
      { text: "A", author: "" },
      { text: "B", author: "" },
    ];
    const r = editQuote(list, 0, { text: "A", author: "Someone" });
    expect(r.ok && r.list[0]).toEqual({ text: "A", author: "Someone" });
    expect(editQuote(list, 0, { text: "b", author: "" }).ok).toBe(false);
    expect(editQuote(list, 0, { text: "", author: "" }).ok).toBe(false);
  });

  it("drops a leading dash from the author", () => {
    expect(cleanQuote({ text: "Hi", author: "- Ada" })).toEqual({ text: "Hi", author: "Ada" });
  });
});

describe("/quote add", () => {
  it("splits quote and author", () => {
    expect(parseQuoteArg('"Stay curious." — Anonymous')).toEqual({ text: "Stay curious.", author: "Anonymous" });
    expect(parseQuoteArg("“Stay curious.” - Anonymous")).toEqual({ text: "Stay curious.", author: "Anonymous" });
    expect(parseQuoteArg("Do or do not - there is no try — Yoda")).toEqual({ text: "Do or do not - there is no try", author: "Yoda" });
    expect(parseQuoteArg('"Well-known - and dashed"')).toEqual({ text: "Well-known - and dashed", author: "" });
    expect(parseQuoteArg("Just a thought")).toEqual({ text: "Just a thought", author: "" });
  });
});

describe("picking", () => {
  it("returns nothing for an empty list and avoids repeating the last one", () => {
    expect(pickQuote([])).toBeNull();
    const two = many(2);
    for (let i = 0; i < 20; i++) expect(pickQuote(two, two[0])).toBe(two[1]);
  });
});
