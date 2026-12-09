import { describe, expect, it } from "vitest";
import {
  DEFAULT_PAGE_CHARS,
  expectedPageChars,
  pageStage,
  pageStatus,
  storyboardStatus,
  timeLeft,
  wordCount,
} from "./interactiveProgress";

const page = (chars: number) => ({ kind: "interactive" as const, data: JSON.stringify({ html: "x".repeat(chars), storyboard: "" }) });

describe("expectedPageChars", () => {
  it("falls back to a typical page when the notebook has none", () => {
    expect(expectedPageChars([])).toBe(DEFAULT_PAGE_CHARS);
    expect(expectedPageChars([{ kind: "quiz", data: "[]" }])).toBe(DEFAULT_PAGE_CHARS);
  });

  it("takes the median of the notebook's pages, skipping malformed ones", () => {
    expect(expectedPageChars([page(20_000), page(40_000), page(30_000)])).toBe(30_000);
    expect(expectedPageChars([page(20_000), { kind: "interactive", data: "{oops" }, page(40_000)])).toBe(30_000);
  });

  it("looks at the latest ten pages only", () => {
    const pages = [...Array(10)].map(() => page(20_000)).concat([page(90_000), page(90_000), page(90_000)]);
    expect(expectedPageChars(pages)).toBe(20_000);
  });

  it("keeps the estimate within sane bounds", () => {
    expect(expectedPageChars([page(500)])).toBe(8_000);
  });
});

describe("pageStage", () => {
  it("follows the page's parts as they arrive", () => {
    expect(pageStage("<!DOCTYPE html><html><head><title>")).toBe("Starting the page");
    expect(pageStage("<head><style>:root{")).toBe("Writing the styles");
    expect(pageStage("<head><style>a{}</style></head><body><main>")).toBe("Writing the layout");
    expect(pageStage("<body><main></main><SCRIPT>(function(){")).toBe("Writing the script");
    expect(pageStage("<body><script>1</script><footer>")).toBe("Writing the layout");
  });
});

describe("timeLeft", () => {
  it("waits until there is enough to judge", () => {
    expect(timeLeft(500, 10_000, 30_000)).toBeNull();
    expect(timeLeft(5_000, 1_000, 30_000)).toBeNull();
  });

  it("estimates from the writing speed so far", () => {
    // 100 chars/s, 4,000 to go → 40 s.
    expect(timeLeft(6_000, 60_000, 10_000)).toBe("~40s left");
    // 100 chars/s, 18,000 to go → 3 min.
    expect(timeLeft(12_000, 120_000, 30_000)).toBe("~3 min left");
  });

  it("says almost done near or past the expected size", () => {
    expect(timeLeft(29_000, 60_000, 30_000)).toBe("almost done");
    expect(timeLeft(45_000, 60_000, 30_000)).toBe("almost done");
  });
});

describe("status lines", () => {
  it("counts words", () => {
    expect(wordCount("")).toBe("0 words");
    expect(wordCount("one")).toBe("1 word");
    expect(wordCount(" one two  three ")).toBe("3 words");
    expect(wordCount("w ".repeat(1240))).toBe("1.2k words");
  });

  it("shows thinking before any of the page is written", () => {
    expect(pageStatus({ text: "", thinking: "", writingMs: 0 }, 30_000)).toBe("Building the page…");
    expect(pageStatus({ text: "", thinking: "a b c", writingMs: 0 }, 30_000)).toBe("Building the page · thinking… 3 words");
    expect(pageStatus({ text: "", thinking: "a", writingMs: 0 }, 30_000, "Fixing the page")).toBe("Fixing the page · thinking… 1 word");
  });

  it("shows the stage and time left once the page is coming in", () => {
    const text = "<style>a{}</style><body>" + "x".repeat(5_976);
    expect(pageStatus({ text, thinking: "", writingMs: 1_000 }, 10_000)).toBe("Writing the layout");
    expect(pageStatus({ text, thinking: "", writingMs: 60_000 }, 10_000)).toBe("Writing the layout · ~40s left");
  });

  it("describes the storyboard pass", () => {
    expect(storyboardStatus({ text: "", thinking: "", writingMs: 0 })).toBe("Planning the storyboard…");
    expect(storyboardStatus({ text: "", thinking: "hmm ok", writingMs: 0 })).toBe("Planning the storyboard · thinking… 2 words");
    expect(storyboardStatus({ text: "# Title\nA plan", writingMs: 500, thinking: "x" })).toBe("Planning the storyboard… 4 words");
  });
});
