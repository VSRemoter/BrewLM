// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";

vi.mock("./db", () => ({}));

import { citeTargetOf, linkCitations } from "./citations";
import { locateCitation } from "./citeMatch";
import { renderMarkdown } from "./markdown";
import { parseMindmap } from "./mindmap";
import { NOTEBOOK_COLORS } from "./notebookColors";
import { textSections } from "./textSections";
import { TOUR_SAMPLES, type TourGoal } from "./tourSamples";
import type { Flashcard, QuizQuestion } from "./types";

const goals = Object.keys(TOUR_SAMPLES) as TourGoal[];

describe.each(goals)("tour sample: %s", (goal) => {
  const s = TOUR_SAMPLES[goal];
  const sources = s.sources.map((x, i) => ({ id: `s${i}`, title: x.title, text: x.text }));
  const titles = s.sources.map((x) => x.title);

  it("has a chat whose every citation opens a source at a passage", () => {
    const box = document.createElement("div");
    box.innerHTML = linkCitations(renderMarkdown(s.chat.answer), sources);
    const cites = [...box.querySelectorAll<HTMLElement>("a.cite")];
    expect(cites.length).toBe(s.chat.answer.match(/\(Source: /g)!.length);
    expect(box.textContent).not.toContain("(Source:");
    for (const c of cites) {
      const hit = citeTargetOf(c)!;
      const text = sources.find((x) => x.id === hit.sourceId)!.text;
      const loc = locateCitation(text, textSections(text), hit.target);
      expect(loc?.hit, `${c.textContent}: ${hit.target.quote}`).toBeTruthy();
    }
  });

  it("has outputs the Studio can open, naming real sources", () => {
    expect(NOTEBOOK_COLORS.some((c) => c.id === s.color)).toBe(true);
    for (const o of s.outputs) {
      if (o.kind === "flashcards")
        for (const c of JSON.parse(o.data) as Flashcard[]) {
          expect(c.front && c.back).toBeTruthy();
          expect(titles).toContain(c.source);
        }
      else if (o.kind === "quiz")
        for (const q of JSON.parse(o.data) as QuizQuestion[]) {
          expect(q.options[q.answerIndex]).toBeTruthy();
          expect(new Set(q.options).size).toBe(q.options.length);
          expect(titles).toContain(q.source);
        }
      else if (o.kind === "mindmap") expect(parseMindmap(o.data, o.title)!.children.length).toBeGreaterThan(2);
      else expect(o.data.startsWith("# ")).toBe(true);
    }
  });

  it("opens a deck or a report first, the two the tour has words for", () => {
    expect(["flashcards", "report"]).toContain(s.outputs[0].kind);
    expect(s.questions).toHaveLength(3);
  });
});
