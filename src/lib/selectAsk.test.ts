import { describe, expect, it } from "vitest";
import { estimateTurnStarts, turnAt } from "./audioTurns";
import { nextSpeed, SPEEDS } from "./playbackSpeed";
import { ASK_QUOTE_MAX, askPrompt, quoteBlock } from "./selectAsk";

describe("select to ask", () => {
  it("quotes every line and squeezes blank runs", () => {
    expect(quoteBlock("  First line\n\n\n\nSecond  \r\nthird ")).toBe("> First line\n>\n> Second\n> third");
  });

  it("cuts long selections", () => {
    const q = quoteBlock("x".repeat(ASK_QUOTE_MAX + 50));
    expect(q.endsWith("…")).toBe(true);
    expect(q.length).toBe(2 + ASK_QUOTE_MAX + 1);
  });

  it("builds the prompts", () => {
    expect(askPrompt("ask", "Mitosis")).toBe("> Mitosis\n\n");
    expect(askPrompt("explain", "Mitosis")).toBe("> Mitosis\n\nExplain this in more depth.");
    expect(askPrompt("example", "Mitosis")).toBe("> Mitosis\n\nGive me a concrete example of this.");
  });
});

describe("playback speed", () => {
  it("cycles back to 1×", () => {
    let s = 1;
    const seen = [s];
    for (let i = 0; i < SPEEDS.length; i++) seen.push((s = nextSpeed(s)));
    expect(seen).toEqual([1, 1.25, 1.5, 1.75, 2, 1]);
    expect(nextSpeed(3)).toBe(1);
  });
});

describe("audio overview turn times", () => {
  const turns = [{ text: "a".repeat(88) }, { text: "b".repeat(188) }, { text: "c".repeat(88) }];

  it("shares the duration out by text length", () => {
    // weights 100, 200, 100 → starts at 0, 1/4, 3/4
    expect(estimateTurnStarts(turns, 40)).toEqual([0, 10, 30]);
    expect(estimateTurnStarts(turns, 0)).toEqual([0, 0, 0]);
  });

  it("finds the turn playing", () => {
    const starts = [0, 10, 30];
    expect(turnAt(starts, 0)).toBe(0);
    expect(turnAt(starts, 9.9)).toBe(0);
    expect(turnAt(starts, 10)).toBe(1);
    expect(turnAt(starts, 99)).toBe(2);
  });
});
