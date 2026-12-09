// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { citeTargetOf, linkCitations } from "./citations";
import { sectionFor, textSections } from "./textSections";

const sources = [
  { id: "ev", title: "Evidence outline.pdf" },
  { id: "d4", title: "Bar review day 4 (5 h).mp4" },
  { id: "l1", title: "Lecture 1.pptx" },
  { id: "l12", title: "Lecture 12.pptx" },
  { id: "notes", title: "Notes.txt" },
];

const links = (html: string) => {
  const t = document.createElement("template");
  t.innerHTML = linkCitations(html, sources);
  return Array.from(t.content.querySelectorAll<HTMLElement>("a.cite")).map((a) => ({ text: a.textContent, ...citeTargetOf(a)! }));
};

describe("linkCitations", () => {
  it("links a cited title with its page", () => {
    expect(links("<p>Admissible only under oath (Source: Evidence outline.pdf, p. 176).</p>")).toEqual([
      { text: "Evidence outline.pdf, p. 176", sourceId: "ev", target: { page: 176, slide: undefined, time: undefined } },
    ]);
  });

  it("links a recording's timestamp and a slide", () => {
    expect(links("<p>(Bar review day 4 (5 h).mp4, 4:36:00) and (Lecture 12.pptx, slide 7)</p>").map((l) => [l.sourceId, l.target])).toEqual([
      ["d4", { page: undefined, slide: undefined, time: 16560 }],
      ["l12", { page: undefined, slide: 7, time: undefined }],
    ]);
  });

  it("prefers the longer title, and links a title without its extension only with a place", () => {
    expect(links("<p>See Lecture 12 slide 3, Lecture 1.pptx, and my Notes on it.</p>").map((l) => [l.text, l.sourceId])).toEqual([
      ["Lecture 12 slide 3", "l12"],
      ["Lecture 1.pptx", "l1"],
    ]);
  });

  it("leaves code and links alone", () => {
    expect(links('<pre><code>Evidence outline.pdf, p. 2</code></pre><a href="x">Evidence outline.pdf</a>')).toEqual([]);
  });
});

describe("sectionFor", () => {
  it("finds the cited page, and the transcript section holding a time", () => {
    const book = "[Page 1]\na\n\n[Page 2]\nb\n\n[Page 3]\nc";
    expect(sectionFor(book, textSections(book), { page: 3 })).toBe(2);
    const deck = "[Slide 1]\na\n\n[Slide 2]\nb";
    expect(textSections(deck).map((s) => s.label)).toEqual(["Slide 1", "Slide 2"]);
    expect(sectionFor(deck, textSections(deck), { slide: 2 })).toBe(1);
    // Stamps as transcripts write them: m:00 for the first hour, then h:mm:00.
    const clock = (m: number) => (m < 60 ? `${m}:00` : `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}:00`);
    const talk = Array.from({ length: 40 }, (_, i) => `[${clock(i * 5)}]\n${"word ".repeat(400)}`).join("\n\n");
    const secs = textSections(talk);
    const i = sectionFor(talk, secs, { time: 150 * 60 + 30 });
    expect(talk.slice(secs[i].start, secs[i].end)).toContain("[2:30:00]");
  });
});
