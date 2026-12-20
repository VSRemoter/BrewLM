import { beforeEach, describe, expect, it, vi } from "vitest";

/** A made-up web and model: every search finds new pages, and sections are written to their length. */
const world = vi.hoisted(() => ({
  prompts: [] as { model: string; text: string }[],
  searches: [] as string[],
  read: [] as string[],
  failSection: "",
  searchError: "",
  outline: true,
  fileNames: false,
}));

vi.mock("./local", async () => {
  const CLOUD = { sources: 200_000, perSource: 6000, constitution: 6000, mentions: 16_000, history: 24_000, condenseGroup: 20_000, maxOutput: 4096 };
  const SMALL = { ...CLOUD, sources: 10_000, condenseGroup: 12_000 };
  return { ensureServerContext: async () => {}, contextBudget: (s: { provider: string }) => (s.provider === "local" ? SMALL : CLOUD) };
});
vi.mock("./rag", () => ({
  noteModel: () => "cheap-model",
  excerptByRelevance: (docs: { label: string; text: string }[], _q: string, max: number) => docs.map((d) => ({ label: d.label, seq: 0, page: null, text: d.text.slice(0, Math.floor(max / docs.length)) })),
}));
vi.mock("./settings", () => ({ activeKey: () => "key", noKeyMessage: () => "no key" }));
vi.mock("./webSearch", () => ({ configuredService: (s: { searchService: string }) => (s.searchService === "auto" ? null : s.searchService) }));
vi.mock("./source", () => ({
  fetchLinkContent: async (url: string) => {
    world.read.push(url);
    if (url.endsWith("/dead")) throw new Error("HTTP 404");
    return { title: world.fileNames ? "viewcontent.cgi" : `Page ${url}`, text: `Facts about ${url}. `.repeat(600), finalUrl: url };
  },
}));
vi.mock("./llm", () => ({
  extractJson: (t: string) => t.slice(t.search(/[[{]/), Math.max(t.lastIndexOf("]"), t.lastIndexOf("}")) + 1),
}));
vi.mock("./research", () => ({
  searchUnavailable: (s: { searchService: string }) => (s.searchService === "none" ? "needs a search service" : null),
  throwIfAborted: (s?: AbortSignal) => {
    if (s?.aborted) throw new DOMException("Aborted", "AbortError");
  },
  normalizeUrl: (u: string) => (u.startsWith("http") ? u : null),
  searchWeb: async (q: string) => {
    if (world.searchError) throw new Error(world.searchError);
    const n = world.searches.push(q);
    return Array.from({ length: 5 }, (_, i) => ({ title: world.fileNames ? "chapter.pdf" : `Hit ${n}.${i}`, url: `https://site${n}-${i}.org/${i === 4 ? "dead" : "p"}` }));
  },
  askModel: async (_s: unknown, text: string, o: { model?: string; signal?: AbortSignal }) => {
    if (o.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    world.prompts.push({ model: o.model ?? "research-model", text });
    const want = Number(text.match(/into (\d+) focused/)?.[1] ?? text.match(/Write (\d+) new web search/)?.[1]);
    if (want) return JSON.stringify(Array.from({ length: want }, (_, i) => `query ${world.prompts.length}-${i}`));
    if (text.includes("Below are web search results")) return "[3, 1, 2]";
    if (text.includes("write notes on everything relevant")) return text.includes('"TITLE: "') ? "TITLE: The Real Title\n- a noted figure: 42%" : "- a noted figure: 42%";
    if (text.includes("Return ONLY JSON:")) {
      if (!world.outline) return "Sorry, I can't.";
      const n = Number(text.match(/in (\d+) sections/)![1]);
      return JSON.stringify({
        title: "The Paper",
        sections: Array.from({ length: n }, (_, i) => ({ heading: `${i + 1}. Part ${i + 1}`, covers: `point ${i + 1}`, sources: [n - i, 999], weight: 1 })),
      });
    }
    const section = text.match(/Write section (\d+), "(.+?)"/);
    if (section) {
      if (section[2] === world.failSection) throw new Error("the line dropped");
      const words = Number(text.match(/About (\d+) words/)![1]);
      const cite = text.match(/### \[(\d+)\]/)![1];
      return `## ${section[2]}\n\n${"word ".repeat(words)}[${cite}].\n\n## References\n1. made up`;
    }
    if (text.includes("Below is a finished paper")) return "The short of it [1].";
    return "## Findings\n\nA short report that says what it found [2], then [1].\n\n## Sources\n1. [x](https://x.org)";
  },
}));

import { cleanSection, deepResearch, isFileName, ownMaterial, parseOutline } from "./deepResearch";
import type { Settings } from "./types";

const settings = (over: object = {}) => ({ provider: "openrouter", searchService: "auto", ...over }) as unknown as Settings;
const run = (options: object, over: object = {}, s = settings()) => deepResearch({ settings: s, title: "T", description: "D", options, ...over });
const sectionPrompts = () => world.prompts.filter((p) => /Write section \d+/.test(p.text));

beforeEach(() => Object.assign(world, { prompts: [], searches: [], read: [], failSection: "", searchError: "", outline: true, fileNames: false }));

describe("deep research", () => {
  it("writes a 20-page paper from 40 sources, section by section", async () => {
    const phases: string[] = [];
    const out = await run({ pages: 20, sources: 40, style: "paper" }, { onPhase: (p: string) => phases.push(p) });
    expect(out.pages).toHaveLength(40);
    expect(new Set(out.pages.map((p) => p.url)).size).toBe(40);
    expect(world.searches).toHaveLength(18);
    expect(sectionPrompts()).toHaveLength(16);
    expect(out.words).toBeGreaterThan(9000);
    expect(out.words).toBeLessThan(11_000);
    expect(out.missing).toBe(0);
    expect(out.markdown).toMatch(/^# The Paper\n\n## Abstract\n\nThe short of it\.\n\n## Part 1\n/);
    // One list of sources, the app's own, matching the numbers in the text.
    expect(out.markdown.match(/^## References$/gm)).toHaveLength(1);
    expect(out.markdown).not.toContain("made up");
    expect(out.markdown).toContain(`1. [${out.cited[0].title}](${out.cited[0].url})`);
    expect(out.cited).toHaveLength(16);
    expect(phases.some((p) => p.startsWith("Filling gaps"))).toBe(true);
    expect(phases.some((p) => /^Writing 16 of 16/.test(p))).toBe(true);
  });

  it("writes the conclusion from the finished sections", async () => {
    await run({ pages: 5, sources: 15 });
    const all = sectionPrompts();
    expect(all[all.length - 1].text).toContain("# The paper so far");
    expect(all.slice(0, -1).every((p) => !p.text.includes("# The paper so far"))).toBe(true);
  });

  it("does a quick one in a single pass, pages as they are", async () => {
    const out = await run({ pages: 2, sources: 8 });
    expect(out.pages).toHaveLength(8);
    expect(world.prompts.some((p) => p.text.includes("write notes on"))).toBe(false);
    expect(sectionPrompts()).toHaveLength(0);
    expect(out.markdown).toContain("what it found [1], then [2].");
    expect(out.cited.map((c) => c.title)).toEqual([out.pages[0].title, out.pages[1].title]);
    expect(out.markdown.match(/## Sources/g)).toHaveLength(1);
  });

  it("names a PDF by its title, not its file", async () => {
    world.fileNames = true;
    const out = await run({ pages: 5, sources: 15 });
    expect(out.cited.every((c) => c.title === "The Real Title")).toBe(true);
    expect(out.markdown).not.toContain("TITLE:");
    expect(["9780691166278.pdf", "0347-0385", "viewcontent.cgi", "Week 1 Notes.pdf"].every(isFileName)).toBe(true);
    expect(["Deep Learning in Asset Pricing", "[2103.00366] Confronting Machine Learning", "金融风险管理"].some(isFileName)).toBe(false);
  });

  it("finishes without a section that keeps failing, and says so", async () => {
    world.failSection = "Part 3";
    const out = await run({ pages: 5, sources: 15 });
    expect(out.missing).toBe(1);
    expect(out.markdown).toContain("1 of 6 sections couldn't be written (the line dropped)");
    expect(out.markdown).toContain("## Part 4");
    expect(out.markdown).not.toContain("## Part 3");
  });

  it("uses the notebook's own sources, cited by name", async () => {
    const out = await run({ pages: 2, sources: 4 }, { own: [{ title: "Lecture 4", text: "x".repeat(400) }] });
    expect(out.cited).toContainEqual({ title: "Lecture 4", url: "" });
    expect(out.markdown).toContain("Lecture 4 (from your notebook)");
    expect(out.pages.every((p) => p.url)).toBe(true);
  });

  it("takes notes on BrewLM AI's cheap model, and writes on the research one", async () => {
    await run({ pages: 5, sources: 15 }, {}, settings({ provider: "brewlm" }));
    const notes = world.prompts.filter((p) => p.text.includes("write notes on"));
    expect(notes).toHaveLength(15);
    expect(notes.every((p) => p.model === "cheap-model")).toBe(true);
    expect(sectionPrompts().every((p) => p.model === "research-model")).toBe(true);
  });

  it("keeps every request inside a small local model's window", async () => {
    const out = await run({ pages: 10, sources: 25 }, {}, settings({ provider: "local", searchService: "searxng" }));
    expect(out.pages).toHaveLength(25);
    expect(Math.max(...world.prompts.map((p) => p.text.length))).toBeLessThan(16_000);
  });

  it("stops when cancelled, and passes on why nothing could be searched", async () => {
    const ctrl = new AbortController();
    await expect(run({ pages: 5 }, { signal: ctrl.signal, onPhase: (p: string) => p.startsWith("Writing") && ctrl.abort() })).rejects.toMatchObject({ name: "AbortError" });
    world.searchError = "You've used this month's BrewLM AI.";
    await expect(run({ pages: 5 })).rejects.toThrow(/used this month's/);
    await expect(run({}, {}, settings({ searchService: "none" }))).rejects.toThrow(/needs a search service/);
  });

  it("explains when the model can't outline", async () => {
    world.outline = false;
    await expect(run({ pages: 5, sources: 6 })).rejects.toThrow(/couldn't outline/);
  });
});

describe("outline and sections", () => {
  it("shares the words out by weight and keeps only real sources", () => {
    const o = parseOutline({ title: "# X", sections: [{ heading: "1. Intro", covers: "a", sources: [1, 9, "2"], weight: 0.5 }, { heading: "Abstract" }, { heading: "Body", weight: 1.5 }] }, 3, 2000)!;
    expect(o).toEqual({ heading: "X", sections: [{ heading: "Intro", covers: "a", sources: [1, 2], words: 500 }, { heading: "Body", covers: "", sources: [], words: 1500 }] });
    expect(parseOutline({ sections: [{ heading: "Only" }] }, 3, 100)).toBeNull();
    expect(parseOutline(null, 3, 100)).toBeNull();
  });

  it("drops the heading a section repeats and tucks its own under the paper's", () => {
    expect(cleanSection("## 2. Costs Today\n\nText.\n\n## More\n\nEnd.", "Costs today")).toBe("Text.\n\n### More\n\nEnd.");
    expect(cleanSection("```\n# not a heading\n```\nText.", "X")).toBe("```\n# not a heading\n```\nText.");
  });

  it("joins a notebook source's parts under its own title, even when two share one", () => {
    expect(ownMaterial([{ title: "Notes", text: "aa" }, { title: "Notes", text: "bbb" }], "t")).toEqual([
      { title: "Notes", text: "bbb" },
      { title: "Notes", text: "aa" },
    ]);
  });
});
