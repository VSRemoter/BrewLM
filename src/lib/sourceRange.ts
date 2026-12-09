/**
 * "Just pages 400–460" or "just the second hour": a Studio output made from a
 * part of each chosen source. The range is typed as text in the customize
 * window and applied to each source by its own markers: `[Page N]` (PDFs),
 * `[Slide N]` (decks), and timestamps (transcripts, at the start of a line).
 *
 * The parts are handed to grounding as "scoped" copies of the sources
 * (studioGrounding.ts), which never touch the search index: they're read
 * whole when they fit, or in excerpts made on the spot.
 */
import { sourceText } from "./db";
import type { Source } from "./types";

export interface SourceRange {
  unit: "page" | "slide" | "time";
  /** Pages/slides, or seconds. Inclusive. */
  from: number;
  to: number;
  /** For titles: "pages 400–460", "slides 5–12", "0:30–1:15". */
  label: string;
}

/** A timestamp as written in a source: m:ss or h:mm:ss. */
function clockSeconds(t: string): number {
  const parts = t.split(":").map(Number);
  return parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1];
}

/**
 * A range as the user typed it, or null when it isn't one. Pages: "400-460",
 * "p. 400–460", "pages 400 to 460", "12". Slides: "slides 5-12". Times:
 * "0:30-1:15" (hours:minutes, lecture-length), "10:00-25:00" (minutes:seconds,
 * when a part is 10 or more), "1:05:00-1:40:00", "30-75 min".
 */
export function parseRange(input: string): SourceRange | null {
  const t = input.trim().toLowerCase().replace(/[–—]/g, "-");
  if (!t) return null;
  const sep = String.raw`\s*(?:-|to)\s*`;

  const mins = new RegExp(String.raw`^(\d+)${sep}(\d+)\s*(?:m|min|mins|minutes)$`).exec(t);
  if (mins) {
    const [a, b] = [Number(mins[1]) * 60, Number(mins[2]) * 60];
    return a <= b ? { unit: "time", from: a, to: b, label: `minutes ${mins[1]}–${mins[2]}` } : null;
  }
  const time = new RegExp(String.raw`^(\d{1,2}:\d{2}(?::\d{2})?)${sep}(\d{1,2}:\d{2}(?::\d{2})?)$`).exec(t);
  if (time) {
    const two = (s: string) => s.split(":").length === 2;
    // Two-part times: hours:minutes for lecture-length spans, minutes:seconds once a part reads 10 or more.
    const minutesSeconds = [time[1], time[2]].some((s) => two(s) && Number(s.split(":")[0]) >= 10);
    const secs = (s: string) => {
      const p = s.split(":").map(Number);
      if (p.length === 3) return p[0] * 3600 + p[1] * 60 + p[2];
      return minutesSeconds ? p[0] * 60 + p[1] : p[0] * 3600 + p[1] * 60;
    };
    const [a, b] = [secs(time[1]), secs(time[2])];
    return a < b ? { unit: "time", from: a, to: b, label: `${time[1]}–${time[2]}` } : null;
  }
  const slides = new RegExp(String.raw`^slides?\s*(\d+)(?:${sep}(\d+))?$`).exec(t);
  if (slides) {
    const [a, b] = [Number(slides[1]), Number(slides[2] ?? slides[1])];
    return a <= b ? { unit: "slide", from: a, to: b, label: a === b ? `slide ${a}` : `slides ${a}–${b}` } : null;
  }
  const pages = new RegExp(String.raw`^(?:pages?|pp?\.?)?\s*(\d+)(?:${sep}(\d+))?$`).exec(t);
  if (pages) {
    const [a, b] = [Number(pages[1]), Number(pages[2] ?? pages[1])];
    return a <= b ? { unit: "page", from: a, to: b, label: a === b ? `page ${a}` : `pages ${a}–${b}` } : null;
  }
  return null;
}

/** The sections of `text` that start at a `[Page N]` / `[Slide N]` marker, with their numbers. */
function numbered(text: string, marker: "Page" | "Slide"): { n: number; text: string }[] {
  const re = new RegExp(String.raw`\[${marker} (\d+)\]`, "g");
  const hits = [...text.matchAll(re)];
  return hits.map((m, i) => ({
    n: Number(m[1]),
    text: text.slice(m.index ?? 0, i + 1 < hits.length ? hits[i + 1].index : text.length).trim(),
  }));
}

/**
 * The part of `text` the range covers, or "" when it has none. A page range
 * on a deck reads as slides (people say "pages" of slides too). A time range
 * keeps every timestamped block that overlaps it.
 */
export function sliceByRange(text: string, r: SourceRange): string {
  if (r.unit === "time") {
    const stamps = [...text.matchAll(/^\[((?:\d+:)?\d{1,2}:\d{2})\]/gm)];
    const out: string[] = [];
    stamps.forEach((m, i) => {
      const start = clockSeconds(m[1]);
      const next = stamps[i + 1];
      const end = next ? clockSeconds(next[1]) : Infinity;
      if (start <= r.to && end > r.from) out.push(text.slice(m.index ?? 0, next ? next.index : text.length).trim());
    });
    return out.join("\n\n");
  }
  const markers: ("Page" | "Slide")[] = r.unit === "slide" ? ["Slide"] : ["Page", "Slide"];
  for (const marker of markers) {
    const secs = numbered(text, marker);
    if (secs.length === 0) continue;
    return secs
      .filter((s) => s.n >= r.from && s.n <= r.to)
      .map((s) => s.text)
      .join("\n\n");
  }
  return "";
}

/**
 * Copies of `sources` holding only the range, titled with it and marked
 * `scoped` (so nothing writes them to the index). Sources with nothing in
 * the range are left out. A string: why nothing could be used.
 */
export function scopeSources(sources: Source[], input: string): Source[] | string {
  const r = parseRange(input);
  if (!r)
    return `“${input.trim()}” isn't a range BrewLM understands. Try pages like 400-460, slides like slides 5-12, or times like 0:30-1:15.`;
  const out: Source[] = [];
  for (const s of sources) {
    const part = sliceByRange(sourceText(s), r);
    if (!part) continue;
    const media = s.type === "image" || s.type === "audio";
    out.push({ ...s, title: `${s.title} (${r.label})`, content: media ? s.content : part, text: media ? part : s.text, scoped: true });
  }
  if (out.length === 0) {
    const what = r.unit === "time" ? "recordings or videos with timestamps" : r.unit === "slide" ? "slide decks" : "PDFs or slide decks";
    return `None of the chosen sources has ${r.label}. Ranges apply to ${what}; pick the source you mean.`;
  }
  return out;
}
