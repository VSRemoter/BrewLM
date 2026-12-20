import { describe, expect, it } from "vitest";
import {
  cleanResearch,
  countWords,
  dropSourceList,
  interleave,
  linkCitations,
  parseResearchAsk,
  renumberCitations,
  searchesFor,
  sectionsFor,
  sourceList,
  sourcesFor,
  spreadSites,
} from "./researchPlan";

const pool = Array.from({ length: 8 }, (_, i) => ({ title: `S${i + 1}`, url: `https://s${i + 1}.org/` }));

describe("research options", () => {
  it("keeps numbers within limits and fills in what's missing", () => {
    expect(cleanResearch({})).toEqual({ pages: 5, sources: sourcesFor(5), style: "report", recency: "any", scholarly: false });
    expect(cleanResearch({ pages: 900, sources: 900 })).toMatchObject({ pages: 40, sources: 80 });
    expect(cleanResearch({ pages: 0, sources: 0 })).toMatchObject({ pages: 1, sources: 3 });
    expect(cleanResearch({ style: "toString" as never, recency: "nope" as never })).toMatchObject({ style: "report", recency: "any" });
  });

  it("grows searches and sections with the size", () => {
    expect(searchesFor(8)).toBe(5);
    expect(searchesFor(40)).toBe(18);
    expect(sectionsFor(20)).toBe(16);
    expect(sectionsFor(5)).toBe(6);
  });

  it("reads length, sources and kind off the start of /research", () => {
    expect(parseResearchAsk("20 pages 40 sources academic paper on grid-scale batteries")).toMatchObject({
      title: "grid-scale batteries",
      options: { pages: 20, sources: 40, style: "paper" },
    });
    expect(parseResearchAsk("10-page literature review of sleep and memory")).toMatchObject({ title: "sleep and memory", options: { pages: 10, style: "review" } });
    expect(parseResearchAsk("grid storage")).toMatchObject({ title: "grid storage", options: { pages: 5, sources: 15 } });
    // Numbers inside the topic are part of it.
    expect(parseResearchAsk("why 20 pages is a common essay length").title).toBe("why 20 pages is a common essay length");
    expect(parseResearchAsk("paper mills in Finland").title).toBe("paper mills in Finland");
    expect(parseResearchAsk("20 pages").title).toBe("20 pages");
  });
});

describe("citations", () => {
  it("numbers sources by first use and splits lists and ranges", () => {
    const r = renumberCitations("One [5]. Two [2, 5] and three [2-4].", pool);
    expect(r.md).toBe("One [1]. Two [1][2] and three [2][3][4].");
    expect(r.cited).toEqual([5, 2, 3, 4]);
  });

  it("drops numbers that name no source, without leaving a gap", () => {
    expect(renumberCitations("A claim [99]. Next [3].", pool)).toEqual({ md: "A claim. Next [1].", cited: [3] });
  });

  it("leaves links, years, code and display math alone", () => {
    const md = "See [1](https://x.org), in [2024], `a[3]`, $$x[2]$$ and\n```\na[1]\n```";
    expect(renumberCitations(md, pool)).toEqual({ md, cited: [] });
  });

  it("lists sources as links, and the notebook's own by name", () => {
    expect(sourceList("References", [{ title: "A [draft]", url: "https://a.org/x(1)" }, { title: "My notes", url: "" }])).toBe(
      "## References\n\n1. [A draft](https://a.org/x%281%29)\n2. My notes (from your notebook)"
    );
  });

  it("links each number in the rendered text, and nothing inside links or code", () => {
    const cited = [{ title: 'A "quoted" <b>', url: 'https://a.org/?x=1&y="' }, { title: "Own", url: "" }, { title: "Bad", url: "javascript:alert(1)" }];
    expect(linkCitations('<p>Yes [1][2][3].</p><code>a[1]</code><a href="#">[1]</a>', cited)).toBe(
      '<p>Yes <a href="https://a.org/?x=1&amp;y=&quot;" title="A &quot;quoted&quot; &lt;b&gt;" target="_blank" rel="noreferrer">[1]</a>[2][3].</p><code>a[1]</code><a href="#">[1]</a>'
    );
  });

  it("drops a source list the model wrote, not a section about sources", () => {
    expect(dropSourceList("Text.\n\n## References\n1. X")).toBe("Text.");
    expect(dropSourceList("Text.\n\n## Sources of energy\nCoal.")).toBe("Text.\n\n## Sources of energy\nCoal.");
  });
});

describe("choosing pages", () => {
  it("covers every search before taking seconds, and spreads across sites", () => {
    expect(interleave([[1, 2, 3], [4], [5, 6]])).toEqual([1, 4, 5, 2, 6, 3]);
    const hits = ["https://a.org/1", "https://www.a.org/2", "https://a.org/3", "https://b.org/1"].map((url) => ({ url }));
    expect(spreadSites(hits, 2).map((h) => h.url)).toEqual(["https://a.org/1", "https://www.a.org/2", "https://b.org/1", "https://a.org/3"]);
  });

  it("counts words as a reader would", () => {
    expect(countWords("## Two words\n\n| a | b |\n[link text](https://x.org/very/long) isn't 3.5%")).toBe(8);
  });
});
