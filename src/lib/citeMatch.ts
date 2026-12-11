/**
 * The passage a citation points at: the reply's sentence before the citation
 * (the claim) is matched against the source's text, so the source viewer can
 * open there with it highlighted. Within the cited page, slide or moment
 * first; when that finds nothing (or the citation names no place) the whole
 * source is searched, and a clear match elsewhere is shown instead, flagged.
 *
 * Plain word overlap, weighted so rare words count most — the claim is the
 * model's paraphrase, so exact quoting can't be relied on.
 */
import { clockToSeconds, type CiteTarget } from "./citations";
import { sectionFor, type TextSection } from "./textSections";

const STOP = new Set(
  (
    "the and for are but not you all any can had her was one our out has him his how its may new now old see two who boy did get let put say she too use " +
    "that with have this will your from they know want been good much some time very when come here just like long make many more only over such take than them " +
    "well were what which while would there their these those about after again also being below between both could does doing down during each even every " +
    "into itself most must other same should since still then thus through under until upon whom whose within without because before further hence however " +
    "source sources page pages slide slides lecture according shows show stated states notes note"
  ).split(" ")
);

/** Content words: lower-case, 3+ letters (or 2+ digits), stop words out, a plural's s off. */
export function terms(s: string): string[] {
  const out: string[] = [];
  for (const raw of s.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (raw.length < 3 && !(raw.length === 2 && /^\d+$/.test(raw))) continue;
    if (STOP.has(raw)) continue;
    out.push(raw.length > 4 && raw.endsWith("s") && !raw.endsWith("ss") ? raw.slice(0, -1) : raw);
  }
  return out;
}

interface Unit {
  start: number;
  end: number;
  words: Set<string>;
}

/** Sentences and lines of text[from, to), with their offsets in `text`. */
function units(text: string, from: number, to: number): Unit[] {
  const out: Unit[] = [];
  // A stop ends a sentence only before a space ("3.5 mg" and "e.g." stay whole).
  const re = /(?:[^\n.!?]|[.!?](?=[^\s.!?]))+[.!?]*/g;
  const slice = text.slice(from, to);
  for (let m = re.exec(slice); m; m = re.exec(slice)) {
    const lead = m[0].length - m[0].trimStart().length;
    const body = m[0].trim();
    if (!body) continue;
    out.push({ start: from + m.index + lead, end: from + m.index + lead + body.length, words: new Set(terms(body)) });
  }
  return out;
}

export interface PassageHit {
  start: number;
  end: number;
  /** Share of the claim's (weighted) words the passage holds, 0–1. */
  score: number;
}

/** Longest passage highlighted. */
const MAX_PASSAGE = 900;
/** Below this share of the claim, it's not the passage. */
const MIN_SCORE = 0.34;

/** The passage in text[from, to) that best matches `claim`, or null. */
export function findPassage(text: string, claim: string, from = 0, to = text.length): PassageHit | null {
  const want = [...new Set(terms(claim))];
  if (want.length < 2) return null;
  const us = units(text, from, to);
  if (us.length === 0) return null;
  // Rarer words carry more weight (counted over the searched units).
  const df = new Map(want.map((w) => [w, 0]));
  for (const u of us) for (const w of want) if (u.words.has(w)) df.set(w, df.get(w)! + 1);
  const weight = new Map(want.map((w) => [w, Math.log(1 + us.length / (df.get(w)! || 0.5))]));
  const total = want.reduce((a, w) => a + weight.get(w)!, 0);

  let best: PassageHit | null = null;
  let bestRank = 0;
  for (let i = 0; i < us.length; i++) {
    // Skip units with none of the words: a passage starts on a match.
    if (!want.some((w) => us[i].words.has(w))) continue;
    const seen = new Set<string>();
    for (let j = i; j < Math.min(us.length, i + 3); j++) {
      if (us[j].end - us[i].start > MAX_PASSAGE) break;
      for (const w of want) if (us[j].words.has(w)) seen.add(w);
      let got = 0;
      for (const w of seen) got += weight.get(w)!;
      const score = got / total;
      // A longer passage must earn its extra sentence.
      const rank = score - 0.05 * (j - i);
      if (seen.size >= 2 && rank > bestRank) {
        bestRank = rank;
        best = { start: us[i].start, end: us[j].end, score };
      }
    }
  }
  return best && best.score >= MIN_SCORE ? best : null;
}

export interface CiteLocation {
  /** Section to open on. */
  section: number;
  /** The passage to highlight, as offsets in the text. */
  hit?: { start: number; end: number };
  /** The highlight is the passage matching the reply (not only the cited moment's line). */
  matched?: boolean;
  /** The passage was found away from the cited page, slide or time. */
  moved?: boolean;
}

/** Where the cited time's own line is: the last timestamp at or before it. */
function timeLine(text: string, seconds: number): { start: number; end: number } | null {
  let at: { start: number; end: number } | null = null;
  for (const m of text.matchAll(/^\[((?:\d+:)?\d{1,2}:\d{2})\][^\n]*/gm)) {
    if (clockToSeconds(m[1]) > seconds) break;
    at = { start: m.index ?? 0, end: (m.index ?? 0) + m[0].length };
  }
  return at;
}

const sectionOf = (sections: TextSection[], offset: number) =>
  Math.max(0, sections.findIndex((s) => offset >= s.start && offset < s.end));

/** Lower-case words only, for comparing a heading with a line. */
const words = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * Where a chapter or heading the citation names is: its marker ("[Chapter 3]"),
 * else a line that is just that heading (the second one when a table of
 * contents lists it first), else its first mention. The line's offsets, or null.
 */
export function findHeading(text: string, heading: string): { start: number; end: number } | null {
  const want = words(heading);
  if (!want) return null;
  const lineAt = (i: number) => {
    const s = text.lastIndexOf("\n", i) + 1;
    const e = text.indexOf("\n", i);
    return { start: s, end: e < 0 ? text.length : e };
  };
  const marker = text.toLowerCase().indexOf(`[${heading.toLowerCase()}]`);
  if (marker >= 0) return lineAt(marker);
  // Lines that are only the heading (maybe numbered: "1.2 Introduction").
  const lines: { start: number; end: number }[] = [];
  for (const m of text.matchAll(/^[^\n]{1,160}$/gm)) {
    const w = words(m[0]).replace(/^(?:(?:chapter|part|section)\s+)?[\d.]+\s+/, "");
    if (w === want || words(m[0]) === want) lines.push({ start: m.index ?? 0, end: (m.index ?? 0) + m[0].length });
    if (lines.length > 1) break;
  }
  // A table of contents lists it first; the heading itself is the next one.
  if (lines.length) return lines[lines.length - 1];
  const at = text.toLowerCase().indexOf(heading.toLowerCase());
  return at >= 0 ? { start: at, end: at + heading.length } : null;
}

/** How far after a named heading its passage is looked for. */
const HEADING_SPAN = 40_000;

/** Where to open a cited source, and what to highlight. */
export function locateCitation(text: string, sections: TextSection[], target: CiteTarget): CiteLocation {
  const placed = target.page !== undefined || target.slide !== undefined || target.time !== undefined;
  const heading = !placed && target.section ? findHeading(text, target.section) : null;
  const section = placed ? sectionFor(text, sections, target) : heading ? sectionOf(sections, heading.start) : 0;
  const claim = target.quote?.trim() ?? "";
  if (claim && sections.length) {
    // The cited place first (a time: the few minutes around it; a heading: the text after it).
    let from = sections[section].start;
    let to = sections[section].end;
    if (target.time !== undefined) {
      const line = timeLine(text, target.time);
      if (line) {
        from = Math.max(0, line.start - 1500);
        to = Math.min(text.length, line.end + 4000);
      }
    }
    if (heading) {
      from = heading.start;
      to = Math.min(text.length, heading.start + HEADING_SPAN);
    }
    const near = placed || heading ? findPassage(text, claim, from, to) : null;
    if (near) return { section: sectionOf(sections, near.start), hit: near, matched: true };
    // Anywhere in the source; somewhere else only when it clearly matches.
    const anywhere = findPassage(text, claim);
    if (anywhere && (!placed || anywhere.score >= 0.5)) {
      const at = sectionOf(sections, anywhere.start);
      return { section: at, hit: anywhere, matched: true, moved: placed && at !== section };
    }
  }
  if (target.time !== undefined) {
    const line = timeLine(text, target.time);
    if (line) return { section: sectionOf(sections, line.start), hit: line };
  }
  if (heading) return { section, hit: heading };
  return { section };
}

/** Seconds of the last transcript timestamp at or before `offset` (to play a found passage). */
export function timeBefore(text: string, offset: number): number | undefined {
  let t: number | undefined;
  for (const m of text.matchAll(/^\[((?:\d+:)?\d{1,2}:\d{2})\]/gm)) {
    if ((m.index ?? 0) > offset) break;
    t = clockToSeconds(m[1]);
  }
  return t;
}
