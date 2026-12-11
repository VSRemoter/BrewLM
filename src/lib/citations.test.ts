// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { citeTargetOf, linkCitations } from "./citations";
import { findPassage, locateCitation } from "./citeMatch";
import { sectionFor, textSections } from "./textSections";

const sources = [
  { id: "ev", title: "Evidence outline.pdf" },
  { id: "d4", title: "Bar review day 4 (5 h).mp4" },
  { id: "l1", title: "Lecture 1.pptx" },
  { id: "l12", title: "Lecture 12.pptx" },
  { id: "notes", title: "Notes.txt" },
];

const render = (html: string) => {
  const t = document.createElement("div");
  t.innerHTML = linkCitations(html, sources);
  return t;
};
const links = (html: string) =>
  Array.from(render(html).querySelectorAll<HTMLElement>("a.cite")).map((a) => {
    const { sourceId, target } = citeTargetOf(a)!;
    const { quote: _quote, ...place } = target;
    return { text: a.textContent, sourceId, target: place };
  });

describe("linkCitations", () => {
  it("turns a cited title with its page into a pill, parentheses and all", () => {
    expect(links("<p>Admissible only under oath (Source: Evidence outline.pdf, p. 176).</p>")).toEqual([
      { text: "Evidence outline · p. 176", sourceId: "ev", target: { page: 176, slide: undefined, time: undefined } },
    ]);
    expect(render("<p>Admissible only under oath (Source: Evidence outline.pdf, p. 176).</p>").textContent).toBe(
      "Admissible only under oath Evidence outline · p. 176."
    );
  });

  it("reads the source's own markers and groups of citations", () => {
    const html = "<p>Two holdings (Sources: Evidence outline.pdf [Page 317]; Lecture 12.pptx [Slide 14]; Bar review day 4 (5 h).mp4 [42:15]).</p>";
    expect(links(html).map((l) => [l.text, l.target])).toEqual([
      ["Evidence outline · p. 317", { page: 317, slide: undefined, time: undefined }],
      ["Lecture 12 · Slide 14", { page: undefined, slide: 14, time: undefined }],
      ["Bar review day 4 (5 h) · 42:15", { page: undefined, slide: undefined, time: 2535 }],
    ]);
    expect(render(html).textContent).toBe("Two holdings Evidence outline · p. 317 Lecture 12 · Slide 14 Bar review day 4 (5 h) · 42:15.");
  });

  it("reads a shortened title and a chapter or heading", () => {
    const long = [{ id: "mpt", title: "Modern Poker Theory_ Building an unbeatable strategy based -- Michael Acevedo, Jonathan Little -- 2019.epub" }];
    const t = document.createElement("div");
    t.innerHTML = linkCitations(
      '<p>Play poker (Source: Modern Poker Theory, Introduction). Fix leaks (Source: Modern Poker Theory, "What is the Game of Poker all About?").</p>',
      long
    );
    const pills = Array.from(t.querySelectorAll<HTMLElement>("a.cite"));
    expect(pills.map((a) => [a.textContent, a.dataset.citeSection])).toEqual([
      ["Modern Poker Theory · Introduction", "Introduction"],
      ["Modern Poker Theory · What is the Game of Poker all About?", "What is the Game of Poker all About?"],
    ]);
    expect(t.textContent).toBe("Play poker Modern Poker Theory · Introduction. Fix leaks Modern Poker Theory · What is the Game of Poker all About?.");
    // An unknown name is left as written.
    expect(linkCitations("<p>(Source: Some Other Book, p. 3)</p>", long)).toBe("<p>(Source: Some Other Book, p. 3)</p>");
  });

  it("knows the claim a citation backs", () => {
    const div = render(
      "<p>Hearsay is an out-of-court statement. It is offered to prove the truth of the matter asserted (Evidence outline.pdf, p. 12). Next point.</p>"
    );
    expect(citeTargetOf(div.querySelector<HTMLElement>("a.cite")!)!.target.quote).toBe(
      "Hearsay is an out-of-court statement. It is offered to prove the truth of the matter asserted"
    );
  });

  it("links a recording's timestamp and a slide", () => {
    expect(links("<p>(Bar review day 4 (5 h).mp4, 4:36:00) and (Lecture 12.pptx, slide 7)</p>").map((l) => [l.sourceId, l.target])).toEqual([
      ["d4", { page: undefined, slide: undefined, time: 16560 }],
      ["l12", { page: undefined, slide: 7, time: undefined }],
    ]);
  });

  it("prefers the longer title, and links a title without its extension only with a place", () => {
    expect(links("<p>Read Lecture 12 slide 3, Lecture 1.pptx, and my Notes on it.</p>").map((l) => [l.text, l.sourceId])).toEqual([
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

describe("findPassage / locateCitation", () => {
  const book = [
    "[Page 1]\nThe hearsay rule excludes out-of-court statements. Exceptions are many.",
    "[Page 2]\nDying declarations are admissible in homicide cases when the declarant believed death was imminent. Other text follows here.",
    "[Page 3]\nBusiness records kept in the regular course of business are admissible. The custodian must testify.",
  ].join("\n\n");
  const secs = textSections(book);

  it("finds the sentence a paraphrase backs", () => {
    const hit = findPassage(book, "A dying declaration can come in at a homicide trial if the declarant thought death was imminent")!;
    expect(book.slice(hit.start, hit.end)).toBe("Dying declarations are admissible in homicide cases when the declarant believed death was imminent.");
  });

  it("highlights within the cited page, or flags a clear match elsewhere", () => {
    const on3 = locateCitation(book, secs, { page: 3, quote: "Business records made in the regular course of business are admissible" });
    expect(on3.section).toBe(2);
    expect(book.slice(on3.hit!.start, on3.hit!.end)).toContain("Business records kept");
    expect(on3.moved).toBeFalsy();
    const wrongPage = locateCitation(book, secs, { page: 1, quote: "dying declarations admissible homicide declarant believed death imminent" });
    expect(wrongPage).toMatchObject({ section: 1, matched: true, moved: true });
    const none = locateCitation(book, secs, { page: 3, quote: "Photosynthesis converts light into chemical energy" });
    expect(none).toEqual({ section: 2 });
  });
});
