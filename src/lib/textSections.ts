/** Long source text in sections, for reading it a piece at a time (SourceViewModal). */
import { clockToSeconds, type CiteTarget } from "./citations";

/** Section size when the text has no page or slide markers. */
const SECTION_CHARS = 20_000;

export interface TextSection {
  label: string;
  start: number;
  end: number;
}

/**
 * Long text in sections: by its `[Page N]` markers (PDFs), `[Slide N]`
 * markers (decks) or `[Chapter N]` markers (eBooks) when it has them, else about SECTION_CHARS each, ending on
 * a paragraph break where one is near. Each section keeps its label
 * ("Page 12", "Slide 4", "Section 3").
 */
export function textSections(text: string): TextSection[] {
  for (const marker of ["Page", "Slide", "Chapter"]) {
    const marks = [...text.matchAll(new RegExp(String.raw`\[${marker} (\d+)\]`, "g"))];
    if (marks.length > 1) {
      return marks.map((m, i) => ({
        label: `${marker} ${m[1]}`,
        start: i === 0 ? 0 : (m.index ?? 0),
        end: i + 1 < marks.length ? (marks[i + 1].index ?? text.length) : text.length,
      }));
    }
  }
  const out: TextSection[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + SECTION_CHARS);
    if (end < text.length) {
      const para = text.lastIndexOf("\n\n", end);
      if (para > start + SECTION_CHARS / 2) end = para + 2;
    }
    out.push({ label: `Section ${out.length + 1}`, start, end });
    start = end;
  }
  return out;
}

/**
 * The section a citation points into: its page or slide (a page number also
 * finds a slide), or the one holding the last timestamp at or before its
 * time. 0 when nothing matches.
 */
export function sectionFor(text: string, sections: TextSection[], target: CiteTarget): number {
  const n = target.page ?? target.slide;
  if (n !== undefined) {
    const i = sections.findIndex((s) => s.label === `Page ${n}` || s.label === `Slide ${n}`);
    return Math.max(0, i);
  }
  if (target.time !== undefined) {
    let at = -1;
    for (const m of text.matchAll(/^\[((?:\d+:)?\d{1,2}:\d{2})\]/gm)) {
      if (clockToSeconds(m[1]) > target.time) break;
      at = m.index ?? 0;
    }
    if (at >= 0) return Math.max(0, sections.findIndex((s) => at >= s.start && at < s.end));
  }
  return 0;
}
