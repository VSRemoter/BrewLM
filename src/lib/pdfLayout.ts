/**
 * A PDF page's text laid out the way it reads. pdf.js hands over text in
 * pieces with positions; joining them all with spaces (as BrewLM used to)
 * turned tables into one long run of numbers and wove two-column pages
 * together line by line. Here pieces are put back into lines, lines into
 * paragraphs, two-column pages are read one column at a time, and table rows
 * keep their cells apart (" | ").
 *
 * Pure: positions in, text out, so it's testable without pdf.js.
 */

export interface LayoutItem {
  str: string;
  /** Left edge and baseline, in PDF units (y grows upward). */
  x: number;
  y: number;
  /** Width of the piece and its font size. */
  w: number;
  size: number;
}

interface Segment {
  x: number;
  end: number;
  text: string;
}

interface Line {
  y: number;
  size: number;
  segments: Segment[];
}

/** A gap this many font-sizes wide separates cells or columns, not words. */
const CELL_GAP = 1.6;
/** Share of a page's lines that must split at one place for it to count as two columns. */
const COLUMN_SHARE = 0.35;
/** Fewest lines a page needs before columns are looked for. */
const COLUMN_MIN_LINES = 8;

const median = (xs: number[]) => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

/** Pieces on (about) the same baseline, left to right, split into segments at wide gaps. */
function toLines(items: LayoutItem[]): Line[] {
  const pieces = items.filter((i) => i.str.length > 0).sort((a, b) => b.y - a.y || a.x - b.x);
  const lines: { y: number; size: number; items: LayoutItem[] }[] = [];
  for (const it of pieces) {
    const size = it.size || 10;
    const line = lines.find((l) => Math.abs(l.y - it.y) <= Math.max(l.size, size) * 0.45);
    if (line) {
      line.items.push(it);
      line.size = Math.max(line.size, size);
    } else lines.push({ y: it.y, size, items: [it] });
  }
  lines.sort((a, b) => b.y - a.y);
  return lines.map((l) => {
    const sorted = l.items.sort((a, b) => a.x - b.x);
    const segments: Segment[] = [];
    for (const it of sorted) {
      const last = segments[segments.length - 1];
      const gap = last ? it.x - last.end : 0;
      if (last && gap < l.size * CELL_GAP) {
        // Same segment: a space unless the pieces touch (pdf.js often splits mid-word).
        const space = gap > l.size * 0.15 && !last.text.endsWith(" ") && !it.str.startsWith(" ") ? " " : "";
        last.text += space + it.str;
        last.end = Math.max(last.end, it.x + it.w);
      } else segments.push({ x: it.x, end: it.x + it.w, text: it.str });
    }
    for (const s of segments) s.text = s.text.replace(/\s+/g, " ").trim();
    return { y: l.y, size: l.size, segments: segments.filter((s) => s.text) };
  }).filter((l) => l.segments.length > 0);
}

/**
 * Where a two-column page divides, or null. Prose in two columns leaves a
 * gutter that many lines split at, with text on both sides; a table's rows
 * split in several places, so it isn't mistaken for columns.
 */
function findGutter(lines: Line[], pageLeft: number, pageRight: number): number | null {
  if (lines.length < COLUMN_MIN_LINES) return null;
  const width = pageRight - pageLeft;
  if (width <= 0) return null;
  const twoPart = lines.filter((l) => l.segments.length === 2);
  if (twoPart.length < lines.length * COLUMN_SHARE) return null;
  // The gutter: the middle of each two-part line's gap, which should agree.
  const mids = twoPart.map((l) => (l.segments[0].end + l.segments[1].x) / 2);
  const mid = median(mids);
  if (mid < pageLeft + width * 0.3 || mid > pageLeft + width * 0.7) return null;
  const agree = mids.filter((m) => Math.abs(m - mid) < width * 0.06).length;
  if (agree < twoPart.length * 0.7) return null;
  // Both sides carry real text (not a label and a number).
  const leftLen = median(twoPart.map((l) => l.segments[0].text.length));
  const rightLen = median(twoPart.map((l) => l.segments[1].text.length));
  if (leftLen < 15 || rightLen < 15) return null;
  return mid;
}

/** Lines as text: a blank line where the gap between them is wider than usual (a new paragraph). */
function writeLines(lines: { y: number; size: number; text: string }[]): string {
  if (lines.length === 0) return "";
  // The usual line spacing: the lower quartile of the gaps, since headings and paragraph breaks only ever widen them.
  const gaps = lines
    .slice(1)
    .map((l, i) => lines[i].y - l.y)
    .filter((g) => g > 0)
    .sort((a, b) => a - b);
  const usual = gaps[Math.floor(gaps.length / 4)] || lines[0].size * 1.2;
  let out = lines[0].text;
  for (let i = 1; i < lines.length; i++) {
    const gap = lines[i - 1].y - lines[i].y;
    out += (gap > usual * 1.45 || gap < 0 ? "\n\n" : "\n") + lines[i].text;
  }
  return out;
}

/** One page's text in reading order, with line breaks, paragraphs and table cells kept. */
export function layoutPageText(items: LayoutItem[]): string {
  const lines = toLines(items);
  if (lines.length === 0) return "";
  const left = Math.min(...lines.map((l) => l.segments[0].x));
  const right = Math.max(...lines.map((l) => l.segments[l.segments.length - 1].end));
  const gutter = findGutter(lines, left, right);
  if (gutter !== null) {
    // Left column top to bottom, then the right; full-width lines (titles) stay where they fall in the left pass.
    const leftLines: { y: number; size: number; text: string }[] = [];
    const rightLines: { y: number; size: number; text: string }[] = [];
    for (const l of lines) {
      const lp = l.segments.filter((s) => s.x < gutter).map((s) => s.text);
      const rp = l.segments.filter((s) => s.x >= gutter).map((s) => s.text);
      if (lp.length) leftLines.push({ y: l.y, size: l.size, text: lp.join(" ") });
      if (rp.length) rightLines.push({ y: l.y, size: l.size, text: rp.join(" ") });
    }
    return `${writeLines(leftLines)}\n\n${writeLines(rightLines)}`.trim();
  }
  return writeLines(lines.map((l) => ({ y: l.y, size: l.size, text: l.segments.map((s) => s.text).join(" | ") })));
}
