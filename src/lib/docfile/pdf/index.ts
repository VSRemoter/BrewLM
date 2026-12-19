/**
 * A PDF from a document's markdown and look: typeset here, with no TeX or
 * browser print involved, so the same file comes out on the desktop and in
 * the web app. LaTeX math is typeset by MathJax and drawn as vectors
 * (math.ts), paragraphs are broken into lines the way TeX does
 * (linebreak.ts) with TeX's hyphenation patterns for English, and text is set
 * in embedded fonts with kerning and ligatures (fonts.ts). The file has
 * clickable links, a bookmarks outline from the headings, and searchable,
 * copyable text.
 */
import type { DocStyle } from "../../document";
import { parseBlocks, type Block, type Inline } from "../mdblocks";
import { familyFor, FontSet, type Family, type FontLoader } from "./fonts";
import { loadHyphenator, looksEnglish } from "./hyphen";
import { Layout, paginate, pdfLook, setFrameX, type Group, type PageLayout } from "./layout";
import { MathRenderer, substituteRefs } from "./math";
import { drawLine, Painter, plainText, setParagraph, type TextEnv, type TextStyle } from "./text";
import { writePdf, type Dest, type PdfPage } from "./writer";
import { convertLatex, looksLikeLatex } from "./latex";

export { pdfLook } from "./layout";

export interface PdfOptions {
  title: string;
  style?: DocStyle;
  date?: Date;
  /** Paper when the look doesn't say (letter or A4 by the user's region). */
  paper?: "letter" | "a4";
  /** Reads a font file (the app fetches its bundled copies). */
  loadFont?: FontLoader;
}

/** Every inline run, everywhere in the blocks (math, fonts and text scans). */
function allInlines(blocks: Block[], out: Inline[] = []): Inline[] {
  for (const b of blocks) {
    if (b.type === "heading" || b.type === "paragraph") out.push(...b.inlines);
    else if (b.type === "list") for (const it of b.items) out.push(...it.inlines);
    else if (b.type === "table") for (const row of [b.header, ...b.rows]) for (const c of row) out.push(...c);
    else if (b.type === "quote") {
      if (b.blocks) allInlines(b.blocks, out);
      else for (const p of b.paragraphs) out.push(...p);
      if (b.callout?.title) out.push({ text: b.callout.title });
    }
  }
  return out;
}

/** All math in document order (numbering and references follow it). */
function allMath(blocks: Block[], notes: Map<string, Inline[]>): { tex: string; display: boolean }[] {
  const out: { tex: string; display: boolean }[] = [];
  const walk = (bs: Block[]) => {
    for (const b of bs) {
      if (b.type === "math") out.push({ tex: b.tex, display: true });
      else if (b.type === "quote" && b.blocks) walk(b.blocks);
      else for (const i of allInlines([b])) if (i.math) out.push({ tex: i.text, display: i.math === "display" });
    }
  };
  walk(blocks);
  for (const n of notes.values()) for (const i of n) if (i.math) out.push({ tex: i.text, display: i.math === "display" });
  return out;
}

export async function buildPdf(markdown: string, opts: PdfOptions): Promise<Uint8Array> {
  // A whole LaTeX document (\documentclass…) is read as the markdown it describes.
  let style = opts.style;
  let macros = "";
  if (looksLikeLatex(markdown)) {
    const conv = convertLatex(markdown);
    markdown = conv.markdown;
    style = { ...conv.style, ...style };
    macros = conv.macros;
  }
  const notes = new Map<string, Inline[]>();
  const blocks = parseBlocks(markdown, { math: true, footnotes: notes });
  const look = pdfLook(style, opts.paper ?? "letter");

  const [w0, h0] = look.paper === "letter" ? [612, 792] : [595.28, 841.89];
  const [pw, ph] = look.orientation === "landscape" ? [h0, w0] : [w0, h0];
  const frame = { x: look.margin, y: look.margin, width: pw - 2 * look.margin, height: ph - 2 * look.margin };

  const inlines = [...allInlines(blocks), ...[...notes.values()].flat()];
  const text = inlines
    .filter((i) => !i.math)
    .map((i) => i.text)
    .join(" ");

  // Fonts: the look's families, any named inline, and the fallback when some character needs it.
  const fonts = new FontSet(opts.loadFont ?? (await import("./fontFiles")).appFontLoader);
  const families = new Set<Family>([look.family, look.headingFamily, look.mono]);
  for (const i of inlines) if (i.font && !i.code) families.add(familyFor(i.font, look.family));
  if (inlines.some((i) => i.math)) families.add("cm");
  await fonts.prepare([...families]);
  const extra = [look.author, look.date, look.header, look.footer, opts.title].filter(Boolean).join(" ");
  if (fonts.missing(text + extra + "•–∗·“”‘’—", [...families])) await fonts.prepare(["fallback"]);

  const mathList = allMath(blocks, notes);
  const math = mathList.length ? await MathRenderer.load() : null;
  if (math) math.prefix = macros;
  math?.resolveRefs(mathList);
  const hyphenate = looksEnglish(text) ? await loadHyphenator().catch(() => null) : null;

  const env: TextEnv = {
    fonts,
    math,
    hyphenate,
    noteNumber: () => null,
    mono: look.mono,
    codeBg: look.family === "cm" ? undefined : look.codeBg,
    linkColor: look.link,
    refs: (s) => (math && /\\(eq)?ref\{/.test(s) ? substituteRefs(s, math.labels, false) : s),
  };
  const layout = new Layout(look, env, frame, notes);

  // One # title at the very top is the document's title; several are sections (as in Word files).
  const h1s = blocks.filter((b) => b.type === "heading" && b.level === 1).length;
  const titleFirst = blocks[0]?.type === "heading" && blocks[0].level === 1 && h1s === 1;
  let body = blocks;
  let title = opts.title;
  if (titleFirst) {
    const first = blocks[0] as Extract<Block, { type: "heading" }>;
    const sub = look.coverPage && blocks[1]?.type === "paragraph" ? (blocks[1] as Extract<Block, { type: "paragraph" }>).inlines : null;
    layout.titleBlock(first.inlines, sub, frame.height);
    title = plainText(first.inlines) || title;
    body = blocks.slice(sub ? 2 : 1);
  } else if (look.coverPage) {
    layout.titleBlock([{ text: opts.title }], null, frame.height);
  }
  const head = layout.items.splice(0);
  layout.blocks(body, layout.rootCtx(), { titleFirst, top: true });
  const main = layout.items.splice(0);
  let pageNumbers = new Map<string, number>();
  if (look.toc) layout.contents((dest) => pageNumbers.get(dest));
  const toc = layout.items.splice(0);
  layout.items.push(...head, ...toc, ...main);
  layout.finish();

  const noteGap = look.size * 1.4;
  const pages = paginate(layout.items, frame.height, layout.noteLines, noteGap);

  const dests = new Map<string, Dest>();
  pages.forEach((p, i) =>
    p.placed.forEach(({ line, base }) => {
      if (line.dest && !dests.has(line.dest)) dests.set(line.dest, { page: i, y: ph - (frame.y + base - line.h) + look.size * 0.6 });
    })
  );
  pageNumbers = new Map([...dests.entries()].map(([k, v]) => [k, v.page + 1]));

  const out: PdfPage[] = pages.map((p, i) => drawPage(p, i, pages.length));

  function drawPage(p: PageLayout, index: number, count: number): PdfPage {
    const pg = new Painter(fonts, pw, ph);
    setFrameX(pg, frame.x);
    if (look.pageColor) pg.rect(0, 0, pw, ph, look.pageColor);
    // Backgrounds and bars behind each run of lines, as far as it reaches on this page.
    const spans = new Map<Group, { top: number; bottom: number; first: boolean; last: boolean }>();
    for (const { line, base } of p.placed) {
      for (const g of line.groups ?? []) {
        const s = spans.get(g) ?? { top: Infinity, bottom: -Infinity, first: false, last: false };
        s.top = Math.min(s.top, frame.y + base - line.h);
        s.bottom = Math.max(s.bottom, frame.y + base + line.d);
        if (g.firstLine === line) s.first = true;
        if (g.lastLine === line) s.last = true;
        spans.set(g, s);
      }
    }
    for (const [g, s] of spans) g.draw(pg, s.top, s.bottom, s.first, s.last);
    for (const { line, base } of p.placed) line.draw(pg, frame.x, frame.y + base);

    // Footnotes at the foot of the frame, under a short rule.
    if (p.notes.length) {
      const lines = p.notes.flatMap((nm, k) => (layout.noteLines.get(nm) ?? []).map((l, j) => ({ l, gap: k > 0 && j === 0 ? 2 : 0 })));
      let h = 0;
      lines.forEach(({ l, gap }, k) => (h += (k === 0 ? l.h : Math.max(l.lead, lines[k - 1].l.d + l.h)) + gap));
      h += lines.length ? lines[lines.length - 1].l.d : 0;
      let y = frame.y + frame.height - h;
      pg.line(frame.x, y - noteGap * 0.55, frame.x + Math.min(frame.width / 3, 144), y - noteGap * 0.55, look.text, 0.4);
      let base = y;
      lines.forEach(({ l, gap }, k) => {
        base = k === 0 ? y + l.h : base + Math.max(l.lead, lines[k - 1].l.d + l.h) + gap;
        l.draw(pg, frame.x, base);
      });
    }

    // Running header, footer and page number (none on a cover page).
    if (!(look.coverPage && index === 0)) {
      const small: TextStyle = { family: look.family, bold: false, italic: false, size: look.size * 0.85, color: look.muted, rise: 0 };
      const put = (s: string, align: "left" | "center" | "right", base: number, st: TextStyle = small) => {
        const set = setParagraph([{ text: s }], env, { base: st, width: frame.width, align, noHyphens: true })[0];
        if (set) drawLine(pg, set, frame.x, base);
      };
      if (look.header) {
        const y = frame.y * 0.55;
        put(look.header, "center", y);
      }
      const footY = ph - frame.y * 0.45;
      if (look.footer) put(look.footer, look.pageNumbers ? "left" : "center", footY);
      if (look.pageNumbers && count > 0) put(String(index + 1), look.footer ? "right" : "center", footY, { ...small, color: look.text, size: look.size * 0.9 });
    }
    return { width: pw, height: ph, content: pg.ops, links: pg.links };
  }

  const outline = layout.headings.map((h) => ({ title: h.number ? `${h.number} ${h.title}` : h.title, level: h.level, dest: h.dest }));
  return writePdf({
    pages: out,
    fonts: fonts.used,
    dests,
    outline,
    info: { title, author: look.author, lang: looksEnglish(text) ? "en" : undefined, date: opts.date },
  });
}
