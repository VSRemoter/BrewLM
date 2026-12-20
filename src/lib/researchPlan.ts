/**
 * Deep Research's choices (length, how much to read, kind of paper) and the
 * pure parts of writing one: how many searches and sections they come to, and
 * turning the model's citations into one clean, numbered source list.
 * The run itself is deepResearch.ts.
 */

export type ResearchStyle = "report" | "paper" | "review" | "brief";
export type ResearchRecency = "any" | "year" | "five";

export interface ResearchOptions {
  /** Length in pages of about WORDS_PER_PAGE words, the source list not counted. */
  pages: number;
  /** Web pages to read. */
  sources: number;
  style: ResearchStyle;
  recency: ResearchRecency;
  /** Prefer papers, official bodies and primary documents over general pages. */
  scholarly: boolean;
}

export const WORDS_PER_PAGE = 500;
export const MAX_RESEARCH_PAGES = 40;
export const MAX_RESEARCH_SOURCES = 80;
/** Up to this many pages is written in one go; longer ones are outlined and written a section at a time. */
export const ONE_PASS_PAGES = 2;

/** The lengths offered, and how many sources suit each. */
export const RESEARCH_LENGTHS = [
  { id: "quick", label: "Quick", pages: 2, sources: 8 },
  { id: "standard", label: "Standard", pages: 5, sources: 15 },
  { id: "long", label: "Long", pages: 10, sources: 25 },
  { id: "full", label: "Full paper", pages: 20, sources: 40 },
] as const;

export const RESEARCH_STYLES: Record<ResearchStyle, { label: string; desc: string; summary: string; guide: string }> = {
  report: {
    label: "Report",
    desc: "Findings by theme, for someone who needs to understand and decide.",
    summary: "Executive summary",
    guide:
      "A research report: an introduction that frames the question, sections by theme that analyse rather than list, what the evidence adds up to, and a conclusion with implications.",
  },
  paper: {
    label: "Academic paper",
    desc: "Formal and argued, with a thesis, background, analysis and limitations.",
    summary: "Abstract",
    guide:
      "An academic paper built on published sources: an introduction ending in a clear thesis, background, analytical body sections that each advance the argument, counterarguments, a discussion with limitations, and a conclusion. Formal register, no bullet-point padding. It reports no experiments, surveys or data collection of its own, so never claim any.",
  },
  review: {
    label: "Literature review",
    desc: "What's been found, where studies agree and clash, and what's missing.",
    summary: "Abstract",
    guide:
      "A literature review: the scope and the question, sections by theme or debate (never one source after another) that compare findings and methods, where the evidence is strong, weak or conflicting, gaps in the research, and a conclusion on the state of knowledge.",
  },
  brief: {
    label: "Comparison",
    desc: "Options side by side, with tables and a recommendation.",
    summary: "In short",
    guide:
      "A comparison for a decision: what is being compared and the criteria that matter, a markdown table of the options side by side, a section on each major criterion or option with its evidence, risks and trade-offs, and a conclusion that recommends what suits whom.",
  },
};

export const RECENCY_LABELS: Record<ResearchRecency, string> = { any: "Any time", year: "Past year", five: "Past 5 years" };

export const DEFAULT_RESEARCH: ResearchOptions = { pages: 5, sources: 15, style: "report", recency: "any", scholarly: false };

const within = (n: number, min: number, max: number) => Math.min(max, Math.max(min, Math.round(n)));

/** Sources that suit a length, for when only the length was given. */
export function sourcesFor(pages: number): number {
  return within(pages <= 2 ? 8 : 5 + pages * 1.9, 8, 60);
}

/** Options within their limits, whatever was typed or saved. */
export function cleanResearch(o: Partial<ResearchOptions>): ResearchOptions {
  const pages = Number.isFinite(o.pages) ? within(o.pages!, 1, MAX_RESEARCH_PAGES) : DEFAULT_RESEARCH.pages;
  return {
    pages,
    sources: Number.isFinite(o.sources) ? within(o.sources!, 3, MAX_RESEARCH_SOURCES) : sourcesFor(pages),
    style: o.style && Object.keys(RESEARCH_STYLES).includes(o.style) ? o.style : DEFAULT_RESEARCH.style,
    recency: o.recency && Object.keys(RECENCY_LABELS).includes(o.recency) ? o.recency : "any",
    scholarly: o.scholarly === true,
  };
}

/** Web searches for a number of pages to read: each finds about five, and many overlap. */
export function searchesFor(sources: number): number {
  return within(sources * 0.4 + 2, 3, 28);
}

/** Sections for a length, so each comes to one to two pages. */
export function sectionsFor(pages: number): number {
  return within(pages * 0.7 + 2, 3, 20);
}

/**
 * `/research 20 pages 40 sources academic paper <topic>`: the length, the number of
 * sources and the kind, read off the start of what was typed; the rest is the topic.
 */
export function parseResearchAsk(text: string): { title: string; options: ResearchOptions } {
  let rest = text.trim();
  const o: Partial<ResearchOptions> = {};
  const take = (re: RegExp, use: (m: RegExpMatchArray) => void) => {
    const m = rest.match(re);
    if (!m || m[0].length >= rest.length) return false;
    use(m);
    rest = rest.slice(m[0].length);
    return true;
  };
  for (let more = true; more; ) {
    more =
      (o.pages === undefined && take(/^(\d{1,3})[\s-]*pages?\b[\s,:]*/i, (m) => (o.pages = Number(m[1])))) ||
      (o.sources === undefined && take(/^(\d{1,3})[\s-]*sources?\b[\s,:]*/i, (m) => (o.sources = Number(m[1])))) ||
      (o.style === undefined &&
        (take(/^(?:academic|research) paper\b[\s,:]*(?:on\s|about\s)?/i, () => (o.style = "paper")) ||
          take(/^paper (?:on|about)\s+/i, () => (o.style = "paper")) ||
          take(/^(?:literature|lit) review\b[\s,:]*(?:of\s|on\s|about\s)?/i, () => (o.style = "review")) ||
          take(/^comparison (?:of|:)\s*/i, () => (o.style = "brief"))));
  }
  return { title: rest.trim(), options: cleanResearch(o) };
}

/** Words in markdown, roughly: links by their text, no markup or tables' bars. */
export function countWords(md: string): number {
  return (
    md
      .replace(/\]\([^)]*\)/g, "]")
      .replace(/[#*_`>|[\]]/g, " ")
      .match(/[\p{L}\p{N}][\p{L}\p{N}'’.,%-]*/gu)?.length ?? 0
  );
}

export interface Cited {
  title: string;
  /** "" for one of the notebook's own sources. */
  url: string;
}

/** [3], [3, 5], [3; 5], [2-4] and [2–4]: not a link's text, and not an array index or a year. */
const CITE = /\[(\d{1,3}(?:\s*[-–,;]\s*\d{1,3})*)\](?!\()/g;

/**
 * Renumbers the citations in `md` in order of first use, drops any that name
 * no source, and returns the cited sources in that order. Numbers in the text
 * point at `pool` (1-based). Code is left alone.
 */
export function renumberCitations(md: string, pool: Cited[]): { md: string; cited: number[] } {
  const order = new Map<number, number>();
  const fix = (text: string) =>
    text.replace(CITE, (_whole, list: string) => {
      const nums: number[] = [];
      for (const part of list.split(/[,;]/)) {
        const [a, b] = part.split(/[-–]/).map((x) => Number(x.trim()));
        if (b !== undefined && b > a && b - a < 20) for (let n = a; n <= b; n++) nums.push(n);
        else nums.push(a);
      }
      const known = [...new Set(nums.filter((n) => n >= 1 && n <= pool.length))];
      if (known.length === 0) return "";
      return known
        .map((n) => {
          if (!order.has(n)) order.set(n, order.size + 1);
          return order.get(n)!;
        })
        .sort((a, b) => a - b)
        .map((n) => `[${n}]`)
        .join("");
    });
  // Odd pieces are code (fenced or inline) or display math.
  const out = md
    .split(/(```[\s\S]*?```|`[^`\n]*`|\$\$[\s\S]*?\$\$)/)
    .map((part, i) => (i % 2 ? part : fix(part).replace(/ +([.,;:])(?=\s|$)/g, "$1")))
    .join("");
  return { md: out, cited: [...order.keys()] };
}

/** The rendered paper with each [n] in its text linked to the source's page. Links, code and math stay as they are. */
export function linkCitations(html: string, cited: Cited[]): string {
  let inside = 0;
  return html
    .split(/(<[^>]+>)/)
    .map((part, i) => {
      if (i % 2) {
        if (/^<(?:a|code|pre|svg|math|mjx-container)\b/i.test(part) && !part.endsWith("/>")) inside++;
        else if (/^<\/(?:a|code|pre|svg|math|mjx-container)>/i.test(part)) inside = Math.max(0, inside - 1);
        return part;
      }
      if (inside) return part;
      return part.replace(/\[(\d{1,3})\]/g, (whole, n: string) => {
        const s = cited[Number(n) - 1];
        if (!s?.url || !/^https?:\/\//.test(s.url)) return whole;
        const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
        return `<a href="${esc(s.url)}" title="${esc(s.title)}" target="_blank" rel="noreferrer">${whole}</a>`;
      });
    })
    .join("");
}

/** The numbered list of sources a paper ends with. Titles can't break out of their link. */
export function sourceList(heading: string, cited: Cited[]): string {
  if (cited.length === 0) return "";
  const lines = cited.map((s, i) => {
    const title = s.title.replace(/\s+/g, " ").replace(/[[\]]/g, "").trim() || s.url;
    return `${i + 1}. ${s.url ? `[${title}](${s.url.replace(/\(/g, "%28").replace(/\)/g, "%29")})` : `${title} (from your notebook)`}`;
  });
  return `## ${heading}\n\n${lines.join("\n")}`;
}

/** The sources section a model added on its own, dropped: the app writes the real one. */
export function dropSourceList(md: string): string {
  return md.replace(/\n+#{1,6}\s*(?:\d+[.)]\s*)?(?:sources|references|bibliography|works cited|reference list)\s*:?\s*\n[\s\S]*$/i, "").trim();
}

/** Takes turns through each search's results, so every angle is covered before any gets a second page. */
export function interleave<T>(lists: T[][]): T[] {
  const out: T[] = [];
  for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) if (i < l.length) out.push(l[i]);
  return out;
}

/** No one site supplies more than its share; what's over goes to the back, not away. */
export function spreadSites<T extends { url: string }>(hits: T[], perSite: number): T[] {
  const seen = new Map<string, number>();
  const first: T[] = [];
  const later: T[] = [];
  for (const h of hits) {
    let host = h.url;
    try {
      host = new URL(h.url).hostname.replace(/^www\./, "");
    } catch {
      /* not a URL: counted as its own site */
    }
    const n = (seen.get(host) ?? 0) + 1;
    seen.set(host, n);
    (n <= perSite ? first : later).push(h);
  }
  return [...first, ...later];
}
