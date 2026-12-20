/**
 * Deep Research: plans searches, reads the pages they find, takes notes on
 * each, looks for what's still missing and searches again, then outlines and
 * writes the paper a section at a time, so a 20-page one is as detailed at
 * the end as at the start. Two pages or less is written in one go.
 *
 * Searching itself (each provider's own, or a search service) is research.ts.
 */
import { extractJson } from "./llm";
import { contextBudget, ensureServerContext } from "./local";
import { excerptByRelevance, noteModel } from "./rag";
import { askModel, normalizeUrl, searchUnavailable, searchWeb, throwIfAborted, type ReadPage, type WebHit } from "./research";
import {
  cleanResearch,
  countWords,
  dropSourceList,
  interleave,
  ONE_PASS_PAGES,
  renumberCitations,
  RESEARCH_STYLES,
  searchesFor,
  sectionsFor,
  sourceList,
  spreadSites,
  WORDS_PER_PAGE,
  type ResearchOptions,
} from "./researchPlan";
import { activeKey, noKeyMessage } from "./settings";
import { fetchLinkContent } from "./source";
import type { Settings } from "./types";
import type { UsageSink } from "./usage";
import { configuredService } from "./webSearch";

export interface ResearchOutcome {
  markdown: string;
  /** Web pages read, the cited ones first, in the order they're numbered. */
  pages: ReadPage[];
  /** The numbered sources, as the paper's own list has them; url "" is one of the notebook's. */
  cited: { title: string; url: string }[];
  /** Links found by the searches. */
  hits: WebHit[];
  words: number;
  /** Sections that couldn't be written (the paper says so too). */
  missing: number;
}

/** Most text kept of one page. */
const PAGE_CHARS = 24_000;
/** A page with less text than this has nothing to say (a login wall, an error). */
const MIN_PAGE_CHARS = 200;
/** Words of notes per page read. */
const NOTE_WORDS = 450;
const NOTE_THINKING = 1500;
/** Sources given to each section at most. */
const SECTION_SOURCES = 12;

interface Page extends ReadPage {
  /** Its first lines, kept when its title is only a file name, so the note-taker can read the real one. */
  opening?: string;
}

/** "chapter.pdf", "viewcontent.cgi", "0347-0385": a file's name, not a title a reader could look up. */
export const isFileName = (t: string) => /^\S+\.[a-z][a-z0-9]{1,4}$|\.(?:pdf|docx?|pptx?|cgi|aspx?|php|html?)$|^[^\p{L}]+$/iu.test(t.trim());

interface Material extends Page {
  /** What the paper is written from: the page itself when short, notes on it otherwise. */
  notes: string;
}

interface Section {
  heading: string;
  covers: string;
  /** Numbers of the sources it draws on (1-based). */
  sources: number[];
  words: number;
}

const isAbort = (e: unknown) => e instanceof Error && e.name === "AbortError";
const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Run `fn` over `items`, at most `size` at once, results in order. */
async function pool<T, R>(items: T[], size: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    })
  );
  return out;
}

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim()) : [];

export async function deepResearch(opts: {
  settings: Settings;
  title: string;
  description: string;
  options?: Partial<ResearchOptions>;
  /** The notebook's own sources to use alongside the web. */
  own?: { title: string; text: string }[];
  onPhase?: (phase: string) => void;
  /** Cancel at any point: an AbortError reaches the caller. */
  signal?: AbortSignal;
  /** Every model call's usage, for the report's own cost total. */
  onUsage?: UsageSink;
}): Promise<ResearchOutcome> {
  const { settings, title, description, signal, onPhase = () => {}, onUsage, own = [] } = opts;
  const o = cleanResearch(opts.options ?? {});
  const blocked = searchUnavailable(settings);
  if (blocked) throw new Error(blocked);
  if (!activeKey(settings)) throw new Error(noKeyMessage(settings));
  await ensureServerContext(settings, { load: true });
  const budget = contextBudget(settings);
  const local = settings.provider === "local";
  /** Model calls at once: a local server runs one at a time anyway. */
  const lanes = local ? 1 : 3;

  const ask = (prompt: string, extra: { model?: string; thinkingBudget?: number } = {}) =>
    askModel(settings, prompt, { signal, onUsage, cheapest: true, ...extra });
  /** Twice, when the first try fails: one dropped connection shouldn't cost a long paper a section. */
  const askTwice = async (prompt: string, extra: { model?: string; thinkingBudget?: number } = {}) => {
    try {
      const out = (await ask(prompt, extra)).trim();
      if (out) return out;
    } catch (e) {
      if (isAbort(e)) throw e;
    }
    throwIfAborted(signal);
    return (await ask(prompt, extra)).trim();
  };
  const askJson = async (prompt: string): Promise<unknown> => {
    try {
      return JSON.parse(extractJson(await ask(prompt)));
    } catch (e) {
      if (isAbort(e)) throw e;
      return null;
    }
  };

  const today = new Date().toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
  const request = `Research topic: ${title}${description ? `\nWhat the reader asked for: ${description}` : ""}`;
  const aim = [
    o.scholarly ? "Prefer peer-reviewed papers, systematic reviews, official statistics and primary documents over news and blogs." : "",
    o.recency === "year" ? "Prefer sources from the past 12 months." : o.recency === "five" ? "Prefer sources from the past five years." : "",
  ]
    .filter(Boolean)
    .join(" ");

  /* ---------------------------- search and read ---------------------------- */

  const seen = new Set<string>();
  const hits: WebHit[] = [];
  let searchError: unknown = null;

  const search = async (queries: string[], label: string): Promise<WebHit[]> => {
    let done = 0;
    const lists = await pool(queries, configuredService(settings) ? 1 : lanes, async (q) => {
      throwIfAborted(signal);
      onPhase(`${label} ${++done} of ${queries.length}: ${q}`);
      try {
        return await searchWeb(q, settings, signal, onUsage);
      } catch (e) {
        if (isAbort(e)) throw e;
        searchError = e; // one failing query shouldn't sink the run
        return [];
      }
    });
    const fresh: WebHit[] = [];
    for (const h of interleave(lists)) {
      const url = normalizeUrl(h.url);
      if (!url || seen.has(url)) continue;
      seen.add(url);
      fresh.push({ ...h, title: h.title || url, url });
    }
    hits.push(...fresh);
    return fresh;
  };

  /** The most useful results first; the model sees titles and excerpts only. */
  const rank = async (found: WebHit[], want: number): Promise<WebHit[]> => {
    const spread = spreadSites(found, Math.max(2, Math.ceil(want / 6)));
    if (found.length <= want * 1.2) return spread;
    const list = spread.slice(0, 120).map((h, i) => `${i + 1}. ${h.title} — ${h.url}${h.snippet ? `\n   ${h.snippet.slice(0, 160)}` : ""}`);
    const picked = await askJson(
      `${request}

Below are web search results. Pick the ${want} most worth reading in full for this, best first: substantive, trustworthy, and between them covering every side of the topic. ${aim} Skip duplicates, sales pages and login walls.

Return ONLY a JSON array of their numbers, e.g. [4, 1, 9].

# Search results
${list.join("\n")}`
    );
    const order = Array.isArray(picked) ? [...new Set(picked.map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= list.length))] : [];
    const chosen = order.map((n) => spread[n - 1]);
    return [...chosen, ...spread.filter((h) => !chosen.includes(h))];
  };

  const pages: Page[] = [];
  /** Reads down the list until `target` pages in all had something in them. */
  const read = async (list: WebHit[], target: number): Promise<Page[]> => {
    const got: Page[] = [];
    // A little past the target: plenty of pages can't be read.
    const queue = list.slice(0, (target - pages.length) * 3);
    await pool(queue, 5, async (h) => {
      if (pages.length + got.length >= target) return;
      throwIfAborted(signal);
      onPhase(`Reading ${Math.min(target, pages.length + got.length + 1)} of ${target}: ${h.title}`);
      try {
        const { title: t, text } = await fetchLinkContent(h.url);
        // A PDF is often named after its file; the search result may know better.
        const name = !t || (isFileName(t) && h.title && !isFileName(h.title)) ? h.title : t;
        if (text.trim().length > MIN_PAGE_CHARS && pages.length + got.length < target)
          got.push({ title: name, url: h.url, text: fitText(name, text, PAGE_CHARS), ...(isFileName(name) ? { opening: text.slice(0, 600) } : {}) });
      } catch {
        /* unreadable page: the next one takes its place */
      }
    });
    throwIfAborted(signal);
    pages.push(...got);
    return got;
  };

  /** Long text cut to its parts about the topic. */
  const fitText = (label: string, text: string, max: number) =>
    text.length <= max
      ? text
      : excerptByRelevance([{ label, text }], `${title} ${description}`, max)
          .map((c) => c.text)
          .join("\n\n") || text.slice(0, max);

  // Two pages and under: everything goes into one request when it fits, as it is.
  const onePass = o.pages <= ONE_PASS_PAGES;

  const material: Material[] = [];
  /** Notes on each page, for papers drawing on more text than fits one request. */
  const digest = async (list: Page[], room: number): Promise<void> => {
    let done = 0;
    const made = await pool(list, lanes, async (p): Promise<Material> => {
      const raw = { ...p, notes: p.text.slice(0, room) };
      if (p.text.length <= room) return raw;
      throwIfAborted(signal);
      onPhase(`Taking notes ${++done} of ${list.length}: ${p.title}`);
      const words = Math.min(NOTE_WORDS, Math.max(60, Math.round(room / 6)));
      try {
        const reply = await askTwice(
          `${request}

From the source below, write notes on everything relevant to the topic: findings, figures with their units and dates, names, methods, definitions, arguments, disagreements and caveats. Keep exact numbers. Up to ${words} words, as plain bullet points, no preface. If nothing in it is relevant, reply with only: NOTHING${p.opening ? `\n\nThe source's title isn't known. Make your first line "TITLE: " and its title as printed in its opening lines, then the notes.` : ""}

# ${p.title}
${p.opening ? `Opening lines:\n${p.opening}\n\n` : ""}${fitText(p.title, p.text, budget.condenseGroup)}`,
          { model: noteModelFor(settings), thinkingBudget: NOTE_THINKING }
        );
        const named = p.opening ? reply.match(/^[\s*#"]*TITLE:[\s*"“]*(.{2,200}?)[\s*"”]*(?:\n|$)/i) : null;
        const notes = named ? reply.slice(named[0].length).trim() : reply;
        const titled = { ...p, title: named && !isFileName(named[1]) ? named[1].trim() : p.title };
        return /^\W*NOTHING\W*$/.test(notes) ? { ...titled, notes: "" } : { ...titled, notes: (notes || raw.notes).slice(0, room) };
      } catch (e) {
        if (isAbort(e)) throw e;
        return raw;
      }
    });
    material.push(...made.filter((m) => m.notes.trim()));
  };
  const total = o.sources + own.length;
  /** Characters of each source the writing sees. */
  const perSource = onePass
    ? Math.max(1200, Math.floor(budget.sources / total))
    : Math.max(700, Math.min(NOTE_WORDS * 8, Math.floor(budget.sources / SECTION_SOURCES)));
  const toOwn = (s: { title: string; text: string }): ReadPage => ({ title: s.title, url: "", text: fitText(s.title, s.text, PAGE_CHARS) });

  // 1. What to search for.
  onPhase("Planning the research…");
  const searches = searchesFor(o.sources);
  /** Longer papers keep some searches back for what the first round turns out to miss. */
  const firstRound = onePass ? searches : Math.max(3, Math.ceil(searches * 0.65));
  const planned = strings(
    await askJson(
      `Turn this research request into ${firstRound} focused web search queries. Between them cover its different sides: background and definitions, the key evidence and data, recent developments, competing views and criticisms, real cases, and limits or open questions. Each query is what you'd type into a search engine, short and specific. Today is ${today}. ${aim}

${request}

Return ONLY a JSON array of query strings, e.g. ["query one", "query two"].`
    )
  ).slice(0, firstRound);
  const queries = planned.length ? planned : [title];

  // 2–3. Search, then read the best of it.
  const found = await search(queries, "Searching");
  if (hits.length === 0) {
    if (searchError) throw searchError;
    throw new Error(
      configuredService(settings)
        ? "Web search returned no results — try rephrasing the topic."
        : "Web search returned no results. This provider's search access may be unavailable — try rephrasing the topic or another provider."
    );
  }
  const firstTarget = onePass ? o.sources : Math.max(3, Math.ceil(o.sources * 0.7));
  onPhase("Choosing what to read…");
  const ranked = await rank(found, firstTarget);
  const firstPages = await read(ranked, firstTarget);
  await digest([...own.map(toOwn), ...firstPages], perSource);

  // 4. What's still missing, and a second round for it.
  if (!onePass && pages.length < o.sources) {
    onPhase("Looking for gaps…");
    const known = material.map((m) => `- ${m.title}: ${m.notes.slice(0, 350).replace(/\s+/g, " ")}`).join("\n");
    const more = strings(
      await askJson(
        `${request}

This is what has been read so far for a ${o.pages}-page ${RESEARCH_STYLES[o.style].label.toLowerCase()}:
${known.slice(0, budget.sources)}

Searches already done: ${queries.join("; ")}

What is missing: sides not covered, claims resting on one source, missing data, counterarguments, recent developments? Write ${Math.max(2, searches - queries.length)} new web search queries to fill the most important gaps. Today is ${today}. ${aim}

Return ONLY a JSON array of query strings.`
      )
    ).slice(0, Math.max(2, searches - queries.length));
    const fresh = more.length ? await search(more, "Filling gaps") : [];
    const rest = [...(fresh.length ? await rank(fresh, o.sources - pages.length) : []), ...ranked.filter((h) => !pages.some((p) => p.url === h.url))];
    if (rest.length) await digest(await read(rest, o.sources), perSource);
  }

  throwIfAborted(signal);
  /** No page could be opened: links are all there is, and the paper says so. */
  const linksOnly = material.length === 0;
  const all: Material[] = linksOnly ? hits.slice(0, 12).map((h) => ({ title: h.title, url: h.url, text: "", notes: h.snippet ?? "" })) : material;
  const block = (n: number) => `### [${n}] ${all[n - 1].title}\n${all[n - 1].url ? `URL: ${all[n - 1].url}\n` : ""}\n${all[n - 1].notes}`;
  /** As many of these sources as fit, each whole. */
  const blocks = (nums: number[], room: number) => {
    const out: string[] = [];
    let used = 0;
    for (const n of nums) {
      const b = block(n);
      if (out.length && used + b.length > room) break;
      out.push(b.slice(0, room));
      used += b.length;
    }
    return out.join("\n\n---\n\n");
  };
  const everyone = all.map((_, i) => i + 1);

  const rules = `- Base every concrete claim on the sources given, and cite it inline with the source's number in brackets, like [1] or [2][5]. Use only the numbers given. Where sources disagree, say so and weigh them.
- Analyse and connect; don't summarise one source after another. No filler, no repetition, no "in this section".
- GitHub-flavored markdown. Use a table where it makes a comparison clearer. Write math as LaTeX in $…$.
- Write in the language of the request. Today is ${today}.`;

  const finish = (body: string, missing: number): ResearchOutcome => {
    const { md, cited } = renumberCitations(body, all);
    const used = cited.map((n) => all[n - 1]);
    const heading = o.style === "paper" || o.style === "review" ? "References" : "Sources";
    const markdown = [md.trim(), sourceList(heading, used)].filter(Boolean).join("\n\n");
    const page = (m: Material): ReadPage => ({ title: m.title, url: m.url, text: m.text });
    const web = (m: Material) => !!m.url && !linksOnly;
    return {
      markdown,
      pages: [...used.filter(web), ...all.filter((m) => web(m) && !used.includes(m))].map(page),
      cited: used.map((m) => ({ title: m.title, url: m.url })),
      hits,
      words: countWords(md),
      missing,
    };
  };

  /* --------------------------- short: in one pass --------------------------- */

  const targetWords = o.pages * WORDS_PER_PAGE;
  if (onePass) {
    onPhase("Writing the report…");
    const body = dropSourceList(
      await askTwice(
        `${request}

Below is material gathered from the web${own.length ? " and the reader's own notebook" : ""}. Write it up. ${RESEARCH_STYLES[o.style].guide}

Requirements:
- About ${targetWords} words, with ## section headings.
${rules}
- No preface, no list of sources at the end (it's added for you), no trailing questions.${
          linksOnly ? "\n- NOTE: only links and excerpts were available (the pages couldn't be opened); say so in one sentence at the top." : ""
        }

# Material
${blocks(everyone, budget.sources)}`
      )
    );
    if (body.length < 50) throw new Error("The report came back empty — try again.");
    return finish(body, 0);
  }

  /* ----------------------- long: outline, then sections ---------------------- */

  onPhase("Outlining…");
  const summaryWords = 220;
  const count = sectionsFor(o.pages);
  const gist = everyone.map((n) => `[${n}] ${all[n - 1].title}: ${all[n - 1].notes.slice(0, Math.max(200, Math.floor((budget.sources * 0.8) / all.length) - 120)).replace(/\s+/g, " ")}`).join("\n\n");
  const outlinePrompt = `${request}

Plan ${RESEARCH_STYLES[o.style].guide.replace(/^An? /, (a) => a.toLowerCase())}

It will run about ${targetWords} words in ${count} sections, the last one the conclusion, each written separately from its description and its sources. So give each section ground of its own with no overlap, in an order that builds, and headings specific to this topic.

Return ONLY JSON:
{"title": "the paper's title", "sections": [{"heading": "…", "covers": "two or three sentences: the points to make, in order, and the evidence for them", "sources": [numbers of the 3–${SECTION_SOURCES} sources it should draw on], "weight": 1}]}
"weight" is the section's share of the length (introduction and conclusion about 0.6, the most important sections up to 1.6). Use every strong source somewhere.

# Sources read
${gist.slice(0, budget.sources)}`;
  let outline = parseOutline(await askJson(outlinePrompt), all.length, targetWords - summaryWords);
  if (!outline) outline = parseOutline(await askJson(outlinePrompt), all.length, targetWords - summaryWords);
  if (!outline) throw new Error("The model couldn't outline the paper. Try again, or pick another research model in Settings → AI Model.");
  const { heading: paperTitle, sections } = outline;
  const plan = sections.map((s, i) => `${i + 1}. ${s.heading}: ${s.covers}`).join("\n");

  let lastError: unknown = null;
  let writing = 0;
  const writeSection = async (s: Section, i: number, soFar?: string): Promise<string | null> => {
    throwIfAborted(signal);
    onPhase(`Writing ${++writing} of ${sections.length}: ${s.heading}`);
    const nums = s.sources.length ? s.sources : everyone.slice(0, SECTION_SOURCES);
    const prompt = `${request}

You are writing one section of a ${o.pages}-page paper titled "${paperTitle}". ${RESEARCH_STYLES[o.style].guide}

The whole outline (other sections cover the rest, so don't stray into them):
${plan.slice(0, Math.floor(budget.sources / 4))}

Write section ${i + 1}, "${s.heading}": ${s.covers}

Requirements:
- About ${s.words} words, and no fewer than ${Math.round(s.words * 0.85)}: develop each point with its evidence, reasoning and consequences.
${rules}
- Start with the text itself: not the section's heading. ### subheadings are fine in a long section. No list of sources.
${soFar ? `\n# The paper so far\n${soFar}\n` : ""}
# Sources for this section
${blocks(nums, Math.floor(budget.sources * (soFar ? 0.4 : 0.7)))}`;
    try {
      let text = cleanSection(await askTwice(prompt), s.heading);
      // Well short of its length: once more, with what it wrote to build on.
      if (text && countWords(text) < s.words * 0.6) {
        const longer = cleanSection(
          await ask(`${prompt}

# Your draft (${countWords(text)} words, too short)
${text}

Rewrite it in full at about ${s.words} words: keep what's there and add the evidence, detail and analysis from the sources it leaves out. Don't pad.`).catch((e) => {
            if (isAbort(e)) throw e;
            return "";
          }),
          s.heading
        );
        if (countWords(longer) > countWords(text)) text = longer;
      }
      return text || null;
    } catch (e) {
      if (isAbort(e)) throw e;
      lastError = e;
      return null;
    }
  };

  // The conclusion comes last, written from the finished sections rather than the plan.
  const drafts: (string | null)[] = await pool(sections.slice(0, -1), lanes, (s, i) => writeSection(s, i));
  if (drafts.every((d) => d === null)) throw lastError ?? new Error("The paper came back empty — try again.");
  const draft = (room: number) => {
    const done = sections.map((s, i) => (drafts[i] ? { heading: s.heading, text: drafts[i]! } : null)).filter((d) => d !== null);
    const each = Math.floor(room / done.length) - 60;
    return done.map((d) => `## ${d.heading}\n${d.text.length > each ? d.text.slice(0, Math.max(150, each)) + "…" : d.text}`).join("\n\n");
  };
  drafts.push(await writeSection(sections[sections.length - 1], sections.length - 1, draft(Math.floor(budget.sources * 0.4))));

  throwIfAborted(signal);
  onPhase("Finishing up…");
  const summaryName = RESEARCH_STYLES[o.style].summary;
  let summary = "";
  try {
    summary = cleanSection(
      await askTwice(`${request}

Below is a finished paper, "${paperTitle}". Write its ${summaryName.toLowerCase()}: one or two paragraphs, about ${summaryWords} words, giving the question, the main findings with their key figures, and the conclusion. Only what the paper says, in fresh words: don't copy its sentences. No citations, no heading, no preface. Write in the paper's language.

${draft(Math.floor(budget.sources * 0.8))}`),
      summaryName
    ).replace(/\s*\[\d[\d\s,;–-]*\](?!\()/g, "");
  } catch (e) {
    if (isAbort(e)) throw e; // the paper stands without it
  }

  const missing = drafts.filter((d) => d === null).length;
  const body = [
    `# ${paperTitle}`,
    missing
      ? `> **Not complete:** ${missing} of ${sections.length} sections couldn't be written${lastError ? ` (${reason(lastError).replace(/\s+/g, " ").slice(0, 200)})` : ""}.`
      : "",
    linksOnly ? "> Only links and excerpts could be read for this paper, because none of the pages opened." : "",
    summary && `## ${summaryName}\n\n${summary}`,
    ...sections.map((s, i) => drafts[i] && `## ${s.heading}\n\n${drafts[i]}`),
  ]
    .filter(Boolean)
    .join("\n\n");
  return finish(body, missing);
}

/** Most text taken from the notebook's own sources, shared among the ones that matter to the topic. */
const OWN_CHARS = 90_000;
const OWN_SOURCES = 15;

/** The parts of the notebook's own sources that bear on the topic, one entry per source. */
export function ownMaterial(sources: { title: string; text: string }[], topic: string): { title: string; text: string }[] {
  const parts = new Map<string, string[]>();
  const docs = sources.map((s, i) => ({ label: String(i), text: s.text }));
  for (const c of excerptByRelevance(docs, topic, OWN_CHARS)) parts.set(c.label, [...(parts.get(c.label) ?? []), c.text]);
  return [...parts]
    .map(([i, text]) => ({ title: sources[Number(i)].title, text: text.join("\n\n") }))
    .sort((a, b) => b.text.length - a.text.length)
    .slice(0, OWN_SOURCES);
}

/** The model that takes notes on pages: BrewLM AI's cheap one, or the research model on the user's own key. */
function noteModelFor(settings: Settings): string | undefined {
  return settings.provider === "brewlm" ? noteModel(settings) : undefined;
}

/** A section as written, without the heading or source list a model adds anyway; its own headings go under the paper's. */
export function cleanSection(text: string, heading: string): string {
  const plain = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").replace(/^(?:section )?\d+ /, "").trim();
  let t = text.trim().replace(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n?```$/i, "$1").trim();
  const first = t.match(/^(?:#{1,6}\s+|\*\*)(.+?)(?:\*\*)?\s*(?:\n|$)/);
  if (first && plain(first[1]) === plain(heading)) t = t.slice(first[0].length).trim();
  return dropSourceList(`\n${t}`)
    .split(/(```[\s\S]*?```)/) // odd pieces are code, where a # isn't a heading
    .map((part, i) => (i % 2 ? part : part.replace(/^#{1,2}\s+/gm, "### ")))
    .join("")
    .trim();
}

/** The model's outline, checked: known sources only, and the words shared out by weight. Null when it isn't one. */
export function parseOutline(raw: unknown, sourceCount: number, words: number): { heading: string; sections: Section[] } | null {
  const o = raw as { title?: unknown; sections?: unknown } | null;
  if (!o || !Array.isArray(o.sections)) return null;
  const list = o.sections
    .map((s: { heading?: unknown; covers?: unknown; sources?: unknown; weight?: unknown } | null) => ({
      heading: typeof s?.heading === "string" ? s.heading.replace(/^[#\s]*(?:\d+[.)]\s*)?/, "").replace(/\s+/g, " ").trim() : "",
      covers: typeof s?.covers === "string" ? s.covers.trim() : "",
      sources: [...new Set((Array.isArray(s?.sources) ? s.sources : []).map(Number).filter((n: number) => Number.isInteger(n) && n >= 1 && n <= sourceCount))].slice(
        0,
        SECTION_SOURCES
      ),
      weight: Math.min(2, Math.max(0.4, Number(s?.weight) || 1)),
    }))
    .filter((s) => s.heading && !/^(?:abstract|executive summary|references|sources|bibliography)$/i.test(s.heading))
    .slice(0, 24);
  if (list.length < 2) return null;
  const sum = list.reduce((n, s) => n + s.weight, 0);
  return {
    heading: typeof o.title === "string" && o.title.trim() ? o.title.replace(/^#\s*/, "").replace(/\s+/g, " ").trim() : list[0].heading,
    sections: list.map(({ weight, ...s }) => ({ ...s, words: Math.max(120, Math.round((words * weight) / sum)) })),
  };
}
