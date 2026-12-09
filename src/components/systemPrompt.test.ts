import { describe, expect, it, vi } from "vitest";
import type { Source } from "../lib/types";

vi.mock("../platform", () => ({ platform: { fetch: vi.fn(), openDb: vi.fn() } }));

import { buildSystemParts, buildSystemPrompt } from "./ChatPanel";
import { wholeNotebookFits } from "../lib/rag";
import type { RetrievedChunk } from "../lib/rag";

const src = (id: string, title: string, content: string, created_at: number): Source =>
  ({ id, notebook_id: "nb", type: "text", title, content, mime: null, created_at }) as unknown as Source;

const a = src("a", "Alpha", "alpha text", 1);
const b = src("b", "Beta", "beta text", 2);
const mentionB = { id: "b", title: "Beta", group: "source", type: "text", text: "beta text" } as never;

describe("system prompt role", () => {
  const role = { persona: "You plan pages.", rules: "- No LaTeX." };

  it("replaces the chat persona and rules but keeps the sources", () => {
    const prompt = buildSystemPrompt([a, b], [], undefined, { whole: true, role });
    expect(prompt.startsWith("You plan pages.")).toBe(true);
    expect(prompt).toContain("# Rules\n- No LaTeX.");
    expect(prompt).not.toContain("study assistant");
    expect(prompt).not.toContain("# Default rules");
    expect(prompt).toContain("### Alpha");
  });

  it("leaves the chat prompt unchanged without one", () => {
    expect(buildSystemPrompt([a], [], undefined, { whole: true })).toContain("You are BrewLM, a thoughtful study assistant.");
  });
});

describe("system prompt with notes on every source", () => {
  const chunk = { id: "c", sourceId: "a", sourceTitle: "Alpha", sourceType: "text", page: null, text: "alpha passage", score: 1 } as RetrievedChunk;

  it("puts the notes before the excerpts and says every source is covered", () => {
    const prompt = buildSystemPrompt([a, b], [], [chunk], { notes: "### Alpha\nnote A\n\n### Beta\nnote B" });
    expect(prompt.indexOf("# Notes on every source")).toBeLessThan(prompt.indexOf("alpha passage"));
    expect(prompt).toContain("note B");
    expect(prompt).toContain("Every source is covered by the notes above");
    expect(prompt).not.toContain("Not covered here");
  });

  it("leaves out an empty Sources section when the notes take the whole budget", () => {
    const budget = { sources: 0, perSource: 0, constitution: 100, mentions: 100, history: 100, condenseGroup: 100, maxOutput: 100 };
    const prompt = buildSystemPrompt([a, b], [], undefined, { notes: "### Alpha\nnote A", budget });
    expect(prompt).not.toContain("# Sources");
    expect(prompt).not.toContain("[Coverage: only");
  });
});

describe("system prompt for caching", () => {
  it("whole notebook: every source, oldest first, whatever order the UI passes", () => {
    const one = buildSystemParts([b, a], [], undefined, { whole: true });
    const two = buildSystemParts([a, b], [], undefined, { whole: true });
    expect(one.stable).toBe(two.stable);
    expect(one.stable.indexOf("### Alpha")).toBeLessThan(one.stable.indexOf("### Beta"));
    expect(one.volatile).toBe("");
  });

  it("whole notebook: an @-mention doesn't change the cached part or repeat the text", () => {
    const plain = buildSystemParts([a, b], [], undefined, { whole: true });
    const mentioned = buildSystemParts([a, b], [mentionB], undefined, { whole: true });
    expect(mentioned.stable).toBe(plain.stable);
    expect(mentioned.volatile).toContain("@Beta");
    expect(mentioned.volatile).toContain("full text is in the Sources section above");
    expect(mentioned.volatile).not.toContain("beta text");
  });

  it("retrieval: per-message excerpts go after the cached part", () => {
    const chunk: RetrievedChunk = { id: "c", sourceId: "a", sourceTitle: "Alpha", sourceType: "text", page: null, text: "alpha text", score: 1 };
    const parts = buildSystemParts([a, b], [], [chunk]);
    expect(parts.stable).not.toContain("alpha text");
    expect(parts.volatile).toContain("# Source excerpts");
    expect(buildSystemPrompt([a, b], [], [chunk])).toBe(`${parts.stable}\n\n${parts.volatile}`);
  });

  it("whole notebook only when it fits the budget", () => {
    expect(wholeNotebookFits([a, b], 1000)).toBe(true);
    expect(wholeNotebookFits([a, b], 50)).toBe(false);
    expect(wholeNotebookFits([], 1000)).toBe(false);
  });
});

describe("@-mentions from other notebooks", () => {
  const away = {
    id: "p1",
    title: "Probability review",
    group: "output",
    type: "report",
    text: "Bayes: P(A|B) = P(B|A)P(A)/P(B)",
    notebookId: "stats",
    notebookTitle: "Stats 101",
    prepared: true,
  } as never;
  it("says which notebook it came from and how to cite it", () => {
    const { stable, volatile } = buildSystemParts([a], [away], undefined, { whole: true });
    expect(stable).not.toContain("Probability review");
    expect(volatile).toContain('### @Probability review (Output · report · from your notebook "Stats 101")');
    expect(volatile).toContain("P(A|B)");
    expect(volatile).toContain("name that notebook too");
  });
  it("a deleted pick tells the model not to guess", () => {
    const gone = { id: "x", title: "Old notes", group: "source", type: "pdf", text: null, missing: "was deleted" } as never;
    expect(buildSystemParts([a], [gone]).volatile).toContain("This source was deleted");
  });
  it("a whole notebook is labelled as one", () => {
    const nb = { id: "stats", title: "Stats 101", group: "notebook", type: "notebook", text: "Contents — 2 sources", notebookId: "stats", excerpt: true } as never;
    expect(buildSystemParts([a], [nb]).volatile).toContain('### @Stats 101 (Your notebook "Stats 101" · the parts most relevant to this message)');
  });
});
