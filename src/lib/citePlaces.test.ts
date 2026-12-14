// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { linkCitations } from "./citations";
import { citeRule, placesIn, trueSources } from "./citePlaces";

const notes = { title: "Cell biology notes", text: "Lysosomes work at about pH 4.8. Ribosomes are 80S." };
const book = { title: "Robbins.pdf", text: "[Page 1]\nInflammation\n[Page 2]\nRepair" };
const talk = { title: "Lecture 3.m4a", text: "[0:00] Welcome\n[12:30] Beta blockers" };

describe("citeRule", () => {
  it("asks for no page when no source has one, and uses the notebook's own title", () => {
    const r = citeRule([notes]);
    expect(r).toContain("(Source: Cell biology notes)");
    expect(r).toContain("cite the title alone");
    expect(r).not.toMatch(/p\. [\dN]|slide|m:ss/);
  });

  it("asks only for the places the sources are marked with, as placeholders", () => {
    const r = citeRule([notes, book, talk]);
    expect(r).toContain("(Source: Robbins.pdf, p. N)");
    expect(r).toContain("(Source: Lecture 3.m4a, m:ss)");
    expect(r).not.toContain("slide N");
    expect(r).not.toMatch(/p\. \d/);
  });

  it("says nothing about places with no sources", () => {
    expect(citeRule([])).not.toMatch(/page|slide/);
  });
});

describe("trueSources", () => {
  const card = (source: string, back = "b") => [{ front: "f", back, source }];

  it("drops a page a source can't have, from the source line and the card", () => {
    expect(trueSources(card("Cell biology notes.pdf, p. 412", "pH 4.8 (source: Cell biology notes, p. 412)."), [notes])).toEqual([
      { front: "f", back: "pH 4.8.", source: "Cell biology notes" },
    ]);
  });

  it("names the only source when the cited one doesn't exist, and leaves it out when it can't tell", () => {
    expect(trueSources(card("Ribosomes.pdf, p. 32"), [notes])[0].source).toBe("Cell biology notes");
    expect(trueSources(card("Ribosomes.pdf, p. 32"), [notes, talk])[0].source).toBeUndefined();
  });

  it("keeps citations that can be true", () => {
    for (const s of ["Robbins.pdf p. 2", "Robbins, p. 2", "Lecture 3.m4a, 12:30", "Robbins.pdf p. 2; Lecture 3.m4a, 12:30", "Cell biology notes"])
      expect(trueSources(card(s, `x (Source: ${s})`), [notes, book, talk])).toEqual(card(s, `x (Source: ${s})`));
  });

  it("keeps a page the notes' author wrote down", () => {
    const own = { title: "My notes", text: "Necrosis types, Robbins p. 45" };
    expect(trueSources(card("My notes, p. 45"), [own])[0].source).toBe("My notes, p. 45");
  });

  it("cleans quiz explanations too", () => {
    const [q] = trueSources([{ question: "q", options: ["a", "b"], answerIndex: 0, explanation: "Why (Source: Cell biology notes, slide 3)", source: "Cell biology notes, slide 3" }], [notes]);
    expect(q).toMatchObject({ explanation: "Why", source: "Cell biology notes" });
  });
});

describe("citation pills", () => {
  it("leave out a page the source can't have", () => {
    const at = (s: typeof notes) => linkCitations(`<p>x (Source: ${s.title}, p. 12). ${s.title}, p. 12 says</p>`, [{ id: "s", title: s.title, places: placesIn(s.text) }]);
    expect(at(notes)).toContain('data-cite-source="s"');
    expect(at(notes)).not.toMatch(/data-cite-page|p\. 12/);
    expect(at(book)).toContain('data-cite-page="12"');
  });
});
