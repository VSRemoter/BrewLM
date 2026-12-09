/** Long source text in sections, for reading it a piece at a time (SourceViewModal). */

/** Section size when the text has no page markers. */
const SECTION_CHARS = 20_000;

/**
 * Long text in sections: by its `[Page N]` markers (PDFs) when it has them,
 * else about SECTION_CHARS each, ending on a paragraph break where one is
 * near. Each section keeps its label ("Page 12", "Section 3").
 */
export function textSections(text: string): { label: string; start: number; end: number }[] {
  const marks = [...text.matchAll(/\[Page (\d+)\]/g)];
  if (marks.length > 1) {
    return marks.map((m, i) => ({
      label: `Page ${m[1]}`,
      start: i === 0 ? 0 : (m.index ?? 0),
      end: i + 1 < marks.length ? (marks[i + 1].index ?? text.length) : text.length,
    }));
  }
  const out: { label: string; start: number; end: number }[] = [];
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

