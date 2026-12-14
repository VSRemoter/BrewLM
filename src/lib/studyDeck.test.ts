import { describe, expect, it, vi } from "vitest";
vi.mock("../platform", () => ({ platform: {} }));
import { buildFlashcardsPrompt, buildQuizPrompt } from "./studio";
import { applyCheck, batchPrompt, cleanItems, deckCount, readItems, writeDeck } from "./studyDeck";

const cards = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ front: `Term ${from + i}?`, back: `Def ${from + i}`, source: "Book p. 1" }));

describe("deck prompts", () => {
  it("asks for an exact number, and says it in a form batches can rewrite", () => {
    const p = buildFlashcardsPrompt({ amount: "default", count: 200, difficulty: "hard", sourceIds: [], description: "" });
    expect(deckCount(p)).toBe(200);
    expect(deckCount(buildQuizPrompt({ amount: "more", difficulty: "easy", sourceIds: [], description: "" }))).toBe(15);
    const b = batchPrompt(p, "flashcards", 25, cards(1, 2), { i: 1, of: 8 });
    expect(b).toContain("Create exactly 25 flashcards");
    expect(b).toContain("part 2 of 8");
    expect(b).toContain("- Term 1?");
  });

  it("caps an exact number at the most a run makes", () => {
    expect(deckCount(buildFlashcardsPrompt({ amount: "default", count: 9999, difficulty: "hard", sourceIds: [], description: "" }))).toBe(500);
  });
});

describe("cleanItems", () => {
  it("keeps only well-formed cards and questions", () => {
    expect(cleanItems("flashcards", [{ front: "a", back: "b" }, { front: "", back: "x" }, "junk"])).toEqual([{ front: "a", back: "b" }]);
    expect(
      cleanItems("quiz", [
        { question: "q", options: ["a", "b"], answerIndex: 1, explanation: "e", source: "S" },
        { question: "q2", options: ["a", "b"], answerIndex: 5 },
      ])
    ).toEqual([{ question: "q", options: ["a", "b"], answerIndex: 1, explanation: "e", source: "S" }]);
  });
});

describe("readItems", () => {
  const A = '{"front": "a {1}", "back": "say \\"b\\""}';
  const B = '{"front": "c", "back": "d"}';
  const both = [{ front: "a {1}", back: 'say "b"' }, { front: "c", back: "d" }];

  it("reads a clean reply, fenced or under a name", () => {
    expect(readItems(`[${A}, ${B}]`)).toEqual(both);
    expect(readItems("```json\n" + `[${A}, ${B}]` + "\n```")).toEqual(both);
    expect(readItems(`{"flashcards": [${A}, ${B}]}`)).toEqual(both);
  });

  it("rescues the cards when the brackets are wrong (as a 0.6B model wrote them)", () => {
    expect(readItems(`[${A}]  \n[${B}]`)).toEqual(both);
    expect(readItems(`[${A}],\n[${B}]`)).toEqual(both);
    expect(readItems(`[${A}, ${B}]]`)).toEqual(both);
    expect(readItems(`[{"front": "x", "back": "y", "source": "(N)"), ${A}, ${B}]`)).toEqual(both);
  });

  it("keeps the finished cards of a reply that was cut off", () => {
    expect(readItems(`[${A}, ${B}, {"front": "e", "ba`)).toEqual(both);
  });

  it("finds nothing in plain words", () => {
    expect(readItems("I can't do that.")).toEqual([]);
  });

  it("doesn't take the example's own options for a question", () => {
    const q = (options: string[]) => cleanItems("quiz", [{ question: "q", options, answerIndex: 0 }]);
    expect(q(["A", "B", "C", "D"])).toEqual([]);
    expect(q(["...", "...", "...", "..."])).toEqual([]);
    expect(q(["first answer", "second answer", "third answer", "fourth answer"])).toEqual([]);
    expect(q(["A", "B", "AB", "O"])).toHaveLength(1);
  });
});

describe("quiz answer keys", () => {
  const key = (o: object) => (cleanItems("quiz", [{ question: "q", options: ["Nucleus", "Golgi", "Lysosome"], ...o }])[0] as { answerIndex: number })?.answerIndex;

  it("trust the answer the model wrote over a miscounted index", () => {
    expect(key({ answer: "golgi ", answerIndex: 2 })).toBe(1);
    expect(key({ answer: "Golgi" })).toBe(1);
    expect(key({ answer: "B", answerIndex: 2 })).toBe(1);
    expect(key({ options: ["a) 70S", "b) 80S"], answer: "b)" })).toBe(1);
    expect(key({ options: ["a) 70S", "b) 80S"], answer: "80S." })).toBe(1);
    expect(key({ answerIndex: 2, explanation: "The answer is B, as it packages proteins." })).toBe(1);
  });

  it("keep the index when nothing contradicts it", () => {
    expect(key({ answerIndex: 2, explanation: "The answer is A lysosome." })).toBe(2);
    expect(key({ answer: "something else", answerIndex: 2 })).toBe(2);
    expect(key({ answer: "Z", answerIndex: 9 })).toBeUndefined();
  });

  it("doesn't save the extra field", () => {
    expect(cleanItems("quiz", [{ question: "q", options: ["a1", "b1"], answer: "b1", answerIndex: 0 }])).toEqual([{ question: "q", options: ["a1", "b1"], answerIndex: 1 }]);
  });
});

describe("applyCheck", () => {
  it("fixes wrong answers, drops unsupported items, keeps the rest", () => {
    const out = applyCheck("flashcards", cards(1, 3), [
      { i: 0, verdict: "ok" },
      { i: 1, verdict: "fix", back: "Correct def" },
      { i: 2, verdict: "drop" },
    ]);
    expect(out.fixed).toBe(1);
    expect(out.dropped).toBe(1);
    expect(out.items.map((c) => (c as { back: string }).back)).toEqual(["Def 1", "Correct def"]);
  });

  it("corrects a quiz answer index only to a real option", () => {
    const q = [{ question: "q", options: ["a", "b"], answerIndex: 0 }];
    expect(applyCheck("quiz", q, [{ i: 0, verdict: "fix", answerIndex: 1 }]).items[0]).toMatchObject({ answerIndex: 1 });
    expect(applyCheck("quiz", q, [{ i: 0, verdict: "fix", answerIndex: 7 }]).items[0]).toMatchObject({ answerIndex: 0 });
  });

  it("keeps everything when the check can't be read", () => {
    expect(applyCheck("flashcards", cards(1, 2), "nonsense").items).toHaveLength(2);
  });
});

describe("writeDeck", () => {
  it("writes a big deck in batches over separate stretches, without repeats, checking each batch", async () => {
    const systems: number[] = [];
    const prompts: string[] = [];
    let next = 1;
    let checks = 0;
    const deck = await writeDeck({
      kind: "flashcards",
      prompt: buildFlashcardsPrompt({ amount: "default", count: 60, difficulty: "medium", sourceIds: [], description: "" }),
      system: async (i) => (systems.push(i), `stretch ${i}`),
      ask: async (_system, prompt) => {
        prompts.push(prompt);
        if (prompt.startsWith("Below are")) {
          // The first check drops a card the sources don't support; the top-up batch makes it good.
          return JSON.stringify(checks++ === 0 ? [{ i: 0, verdict: "drop" }] : []);
        }
        const n = Number(/Create exactly (\d+)/.exec(prompt)![1]);
        // The second batch repeats a card from the first, which is left out.
        const repeat = next > 1 && next < 30;
        const batch = repeat ? [...cards(next, n - 1), ...cards(5, 1)] : cards(next, n);
        next += repeat ? n - 1 : n;
        return JSON.stringify(batch);
      },
    });
    expect(deck.items).toHaveLength(60);
    expect(new Set(deck.items.map((c) => (c as { front: string }).front)).size).toBe(60);
    expect(deck.dropped).toBe(1);
    expect(systems.slice(0, 3)).toEqual([0, 1, 2]);
    expect(prompts.find((p) => p.includes("part 2 of 3"))).toContain("Already written");
  });

  it("writes a small deck in one go, still checked", async () => {
    let calls = 0;
    const deck = await writeDeck({
      kind: "flashcards",
      prompt: buildFlashcardsPrompt({ amount: "default", difficulty: "medium", sourceIds: [], description: "" }),
      system: async () => "whole",
      ask: async (_s, p) => {
        calls++;
        return p.startsWith("Below are") ? "[]" : JSON.stringify(cards(1, 12));
      },
    });
    expect(deck.items).toHaveLength(12);
    expect(calls).toBe(2);
  });
});
