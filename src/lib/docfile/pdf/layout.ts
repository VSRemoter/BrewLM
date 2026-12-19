/**
 * A document's blocks laid out on pages: the title (or a cover page), a
 * table of contents, numbered or plain headings, paragraphs, lists, tables
 * (LaTeX's booktabs rules by default, or a colored grid), code, quotes,
 * callouts and theorem-style blocks, display math and footnotes; then
 * pages cut so a heading never ends a page, a paragraph never leaves a lone
 * line at the bottom or top, and table headers repeat on each page a table
 * runs onto.
 */
import type { DocStyle } from "../../document";
import { familyFor, monoFor, type Family } from "./fonts";
import type { Block, Inline, ListItem } from "../mdblocks";
import { drawLine, Painter, plainText, setParagraph, type SetLine, type TextEnv, type TextStyle } from "./text";
import { mix, readable, type Hex } from "../style";

/* ----------------------------------- look ---------------------------------- */

export interface PdfLook {
  family: Family;
  headingFamily: Family;
  mono: Family;
  /** Points. */
  size: number;
  lineSpacing: number;
  text: Hex;
  title: Hex;
  heading: Hex;
  subheading: Hex;
  accent: Hex;
  link: Hex;
  muted: Hex;
  rule: Hex;
  codeBg: Hex;
  align: "left" | "center" | "right" | "justify";
  titleAlign: "left" | "center" | "right";
  pageColor?: Hex;
  paper: "letter" | "a4";
  orientation: "portrait" | "landscape";
  /** Points. */
  margin: number;
  /** Booktabs rules, or a grid when any table color is asked for. */
  tableGrid: boolean;
  tableHeader?: Hex;
  tableHeaderText: Hex;
  tableStripe?: Hex;
  tableBorder: Hex;
  header?: string;
  footer?: string;
  pageNumbers: boolean;
  coverPage: boolean;
  toc: boolean;
  numberSections: boolean;
  /** Paragraphs start with an indent instead of a gap (the classic book look). */
  indent: boolean;
  author?: string;
  date?: string;
}

export function pdfLook(s: DocStyle = {}, paperDefault: "letter" | "a4" = "letter"): PdfLook {
  const page = s.pageColor ?? "FFFFFF";
  const family = familyFor(s.font, "cm");
  const headingFamily = s.headingFont ? familyFor(s.headingFont, family) : family;
  const latex = family === "cm";
  const text = readable(s.text ?? (latex ? "000000" : "1F2937"), page, 4.5);
  const heading = readable(s.heading ?? (latex ? text : "111827"), page, 3);
  const tableColors = !!(s.tableHeader || s.tableStripe || s.tableBorder || s.tableHeaderText);
  return {
    family,
    headingFamily,
    mono: monoFor(family),
    size: s.size ?? (latex ? 11 : 10.5),
    lineSpacing: s.lineSpacing ?? 1,
    text,
    title: readable(s.heading ?? heading, page, 3),
    heading,
    subheading: readable(s.subheading ?? s.heading ?? heading, page, 3),
    accent: s.accent ?? s.heading ?? (latex ? "1F4E9C" : "2563EB"),
    link: readable(s.link ?? s.accent ?? (latex ? "1A4C9C" : "2563EB"), page, 3),
    muted: readable(mix(text, page, 0.38), page, 3),
    rule: mix(text, page, 0.55),
    codeBg: readable("111111", page) === "111111" ? mix(page, "000000", 0.045) : mix(page, "FFFFFF", 0.08),
    align: s.align ?? "justify",
    titleAlign: s.titleAlign ?? "center",
    pageColor: s.pageColor && s.pageColor !== "FFFFFF" ? s.pageColor : undefined,
    paper: s.paper ?? paperDefault,
    orientation: s.orientation ?? "portrait",
    margin: (s.margins ?? 1.1) * 72,
    tableGrid: tableColors,
    tableHeader: s.tableHeader,
    tableHeaderText: readable(s.tableHeaderText ?? (s.tableHeader ? "FFFFFF" : text), s.tableHeader ?? page, 3),
    tableStripe: s.tableStripe,
    tableBorder: s.tableBorder ?? (tableColors ? "C9D1DD" : text),
    header: s.header,
    footer: s.footer,
    pageNumbers: s.pageNumbers ?? true,
    coverPage: s.coverPage ?? false,
    toc: s.toc ?? false,
    numberSections: s.numberSections ?? false,
    indent: s.indent ?? false,
    author: s.author,
    date: s.date,
  };
}

/* ------------------------------ vertical items ----------------------------- */

/** Something drawn behind a run of lines (a code background, a quote's bar, a table's closing rule), once per page it covers. */
export interface Group {
  pad: number;
  draw(pg: Painter, top: number, bottom: number, first: boolean, last: boolean): void;
  firstLine?: VLine;
  lastLine?: VLine;
}

export interface VLine {
  t: "line";
  /** Above and below the baseline. */
  h: number;
  d: number;
  /** Baseline-to-baseline distance wanted from the line before (0: just stack). */
  lead: number;
  /** Stacked with no gap (table rows, code lines). */
  tight?: boolean;
  /** A page may end before this line. */
  breakBefore: boolean;
  /** How many of the lines after this one stay on its page (headings). */
  keep?: number;
  draw(pg: Painter, x: number, base: number): void;
  notes?: number[];
  /** A table's header row, repeated when a row starts a page. */
  header?: VLine;
  groups?: Group[];
  dest?: string;
}

/** A space; `fixed` keeps it at the top of a page (where spaces are otherwise dropped). */
export type VItem = VLine | { t: "space"; h: number; fixed?: boolean } | { t: "break" };

/* --------------------------------- builder --------------------------------- */

const BULLETS = ["•", "–", "∗", "·"];

function roman(n: number): string {
  const r: [number, string][] = [[1000, "m"], [900, "cm"], [500, "d"], [400, "cd"], [100, "c"], [90, "xc"], [50, "l"], [40, "xl"], [10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"]];
  let out = "";
  for (const [v, s] of r) while (n >= v) {
    out += s;
    n -= v;
  }
  return out;
}

const alpha = (n: number) => {
  let s = "";
  for (let k = n; k > 0; k = Math.floor((k - 1) / 26)) s = String.fromCharCode(97 + ((k - 1) % 26)) + s;
  return s;
};

/** A number label per list depth, as LaTeX's enumerate: 1. (a) i. A. */
function ordinal(level: number, n: number): string {
  switch (level % 4) {
    case 0:
      return `${n}.`;
    case 1:
      return `(${alpha(n)})`;
    case 2:
      return `${roman(n)}.`;
    default:
      return `${alpha(n).toUpperCase()}.`;
  }
}

/* GitHub-style alerts and the theorem-like environments, by the word after "[!". */
const ALERTS: Record<string, { label: string; color: Hex }> = {
  note: { label: "Note", color: "0969DA" },
  info: { label: "Info", color: "0969DA" },
  tip: { label: "Tip", color: "1A7F37" },
  hint: { label: "Hint", color: "1A7F37" },
  success: { label: "Success", color: "1A7F37" },
  important: { label: "Important", color: "8250DF" },
  key: { label: "Key point", color: "8250DF" },
  summary: { label: "Summary", color: "8250DF" },
  warning: { label: "Warning", color: "9A6700" },
  attention: { label: "Attention", color: "9A6700" },
  caution: { label: "Caution", color: "CF222E" },
  danger: { label: "Danger", color: "CF222E" },
  error: { label: "Error", color: "CF222E" },
  question: { label: "Question", color: "0E7490" },
  quote: { label: "Quote", color: "6B7280" },
  abstract: { label: "Abstract", color: "0E7490" },
};

type TheoremStyle = "plain" | "definition" | "remark" | "proof";
const THEOREMS: Record<string, { label: string; style: TheoremStyle; numbered: boolean }> = {
  theorem: { label: "Theorem", style: "plain", numbered: true },
  lemma: { label: "Lemma", style: "plain", numbered: true },
  proposition: { label: "Proposition", style: "plain", numbered: true },
  corollary: { label: "Corollary", style: "plain", numbered: true },
  claim: { label: "Claim", style: "plain", numbered: true },
  conjecture: { label: "Conjecture", style: "plain", numbered: true },
  axiom: { label: "Axiom", style: "plain", numbered: true },
  law: { label: "Law", style: "plain", numbered: true },
  rule: { label: "Rule", style: "plain", numbered: true },
  definition: { label: "Definition", style: "definition", numbered: true },
  example: { label: "Example", style: "definition", numbered: true },
  exercise: { label: "Exercise", style: "definition", numbered: true },
  problem: { label: "Problem", style: "definition", numbered: true },
  notation: { label: "Notation", style: "definition", numbered: false },
  case: { label: "Case", style: "definition", numbered: true },
  solution: { label: "Solution", style: "remark", numbered: false },
  answer: { label: "Answer", style: "remark", numbered: false },
  remark: { label: "Remark", style: "remark", numbered: false },
  proof: { label: "Proof", style: "proof", numbered: false },
};

interface Ctx {
  /** Left edge from the frame's left, and width. */
  x: number;
  width: number;
  base: TextStyle;
  align: PdfLook["align"];
  groups: Group[];
}

export interface Heading {
  level: number;
  number: string;
  title: string;
  inlines: Inline[];
  dest: string;
}

export class Layout {
  readonly items: VItem[] = [];
  readonly headings: Heading[] = [];
  readonly noteLines = new Map<number, VLine[]>();
  private noteNums = new Map<string, number>();
  private counters = [0, 0, 0, 0, 0, 0];
  private theoremCounts = new Map<string, number>();
  readonly frameWidth: number;

  constructor(
    readonly look: PdfLook,
    readonly env: TextEnv,
    readonly frame: { width: number },
    private notes: Map<string, Inline[]>
  ) {
    this.frameWidth = frame.width;
    env.noteNumber = (label) => this.noteNumber(label);
  }

  leading(size: number): number {
    return size * 1.2 * this.look.lineSpacing;
  }

  baseStyle(): TextStyle {
    return { family: this.look.family, bold: false, italic: false, size: this.look.size, color: this.look.text, rise: 0 };
  }

  rootCtx(): Ctx {
    return { x: 0, width: this.frameWidth, base: this.baseStyle(), align: this.look.align, groups: [] };
  }

  /** A footnote's number, made (with its text set) the first time it's marked. */
  private noteNumber(label: string): number | null {
    const known = this.noteNums.get(label);
    if (known !== undefined) return known;
    const text = this.notes.get(label);
    if (!text) return null;
    const num = this.noteNums.size + 1;
    this.noteNums.set(label, num);
    const size = this.look.size * 0.82;
    const base: TextStyle = { ...this.baseStyle(), size };
    const mark: Inline = { text: `${num}`, script: "super" };
    const lines = setParagraph([mark, { text: " " }, ...text], this.env, { base, width: this.frameWidth, align: this.look.align, indent: size * 1.2 });
    this.noteLines.set(num, lines.map((l) => this.vline(l, { x: 0, width: this.frameWidth, base, align: this.look.align, groups: [] }, this.leading(size))));
    return num;
  }

  vline(l: SetLine, ctx: Ctx, lead: number): VLine {
    return {
      t: "line",
      h: l.height,
      d: l.depth,
      lead,
      breakBefore: true,
      draw: (pg, x, base) => drawLine(pg, l, x + ctx.x, base),
      notes: l.notes.length ? l.notes : undefined,
      groups: ctx.groups.length ? ctx.groups : undefined,
    };
  }

  space(h: number): void {
    if (h > 0) this.items.push({ t: "space", h });
  }

  private push(lines: VLine[]): void {
    for (const l of lines) {
      for (const g of l.groups ?? []) {
        g.firstLine ??= l;
        g.lastLine = l;
      }
      this.items.push(l);
    }
  }

  /** Lines of a paragraph, kept from leaving one line alone at a page's end or start. */
  paragraph(inlines: Inline[], ctx: Ctx, o: { indent?: number; qed?: boolean; align?: Ctx["align"]; noHyphens?: boolean } = {}): VLine[] {
    const set = setParagraph(inlines, this.env, { base: ctx.base, width: ctx.width, align: o.align ?? ctx.align, indent: o.indent, qed: o.qed, noHyphens: o.noHyphens });
    const lines = set.map((l) => this.vline(l, ctx, this.leading(ctx.base.size)));
    if (lines.length >= 2) lines[1].breakBefore = false;
    if (lines.length >= 3) lines[lines.length - 1].breakBefore = false;
    return lines;
  }

  /* ------------------------------- blocks -------------------------------- */

  /** Lays out blocks into `ctx`; `top` marks the first blocks of the document or a box (no space above them). */
  blocks(blocks: Block[], ctx: Ctx, o: { titleFirst?: boolean; top?: boolean } = {}): void {
    const em = ctx.base.size;
    const parskip = this.look.indent ? em * 0.15 : em * 0.6;
    let prev: Block["type"] | "start" = o.top ? "start" : "paragraph";
    let firstBlock = !!o.top;
    // Space between blocks; after a block that left its own space, the larger of the two (LaTeX's \addvspace).
    const gap = (h: number) => {
      const last = this.items[this.items.length - 1];
      if (prev !== "start") this.space(h);
      else if (last?.t === "space" && !firstBlock) last.h = Math.max(last.h, h);
    };
    for (const [bi, b] of blocks.entries()) {
      firstBlock = !!o.top && bi === 0;
      switch (b.type) {
        case "heading": {
          this.heading(b, ctx, o.titleFirst ?? false, firstBlock);
          break;
        }
        case "paragraph": {
          gap(parskip);
          const indent = this.look.indent && prev === "paragraph" ? em * 1.5 : 0;
          this.push(this.paragraph(b.inlines, ctx, { indent, align: b.align }));
          break;
        }
        case "list":
          gap(em * 0.55);
          this.list(b.items, ctx);
          prev = "list";
          this.space(em * 0.55);
          prev = "start";
          continue;
        case "code":
          gap(em * 0.9);
          this.code(b.text, ctx);
          this.space(em * 0.9);
          prev = "start";
          continue;
        case "math":
          gap(em * 0.7);
          this.displayMath(b.tex, ctx);
          this.space(em * 0.7);
          prev = "start";
          continue;
        case "quote":
          gap(em * 0.9);
          this.quote(b, ctx);
          this.space(em * 0.9);
          prev = "start";
          continue;
        case "table":
          gap(em * 1);
          this.table(b, ctx);
          this.space(em * 1);
          prev = "start";
          continue;
        case "rule": {
          gap(em * 0.7);
          const c = this.look.rule;
          this.push([{ t: "line", h: 0.5, d: 0, lead: 0, tight: true, breakBefore: true, draw: (pg, x, base) => pg.line(x + ctx.x, base, x + ctx.x + ctx.width, base, c, 0.4) }]);
          this.space(em * 0.7);
          prev = "start";
          continue;
        }
        case "pagebreak":
          this.items.push({ t: "break" });
          prev = "start";
          continue;
      }
      prev = b.type;
    }
  }

  private heading(b: Extract<Block, { type: "heading" }>, ctx: Ctx, titleFirst: boolean, atTop: boolean): void {
    const level = Math.max(1, b.level - (titleFirst ? 1 : 0));
    const em = this.look.size;
    let number = "";
    if (this.look.numberSections && level <= 3) {
      this.counters[level - 1]++;
      for (let k = level; k < this.counters.length; k++) this.counters[k] = 0;
      number = this.counters.slice(0, level).map((c) => c || 0).join(".");
    }
    const size = em * ([1.44, 1.2, 1.05][level - 1] ?? 1);
    const base: TextStyle = { family: this.look.headingFamily, bold: true, italic: level >= 4, size, color: level === 1 ? this.look.heading : this.look.subheading, rise: 0 };
    const dest = `h${this.headings.length + 1}`;
    const title = plainText(b.inlines);
    this.headings.push({ level, number, title, inlines: b.inlines, dest });
    if (!atTop) {
      // The larger of this space and the one the block above left (LaTeX's \addvspace).
      const want = em * ([1.5, 1.25, 1.05][level - 1] ?? 0.9);
      const last = this.items[this.items.length - 1];
      if (last?.t === "space") last.h = Math.max(last.h, want);
      else this.space(want);
    }
    const inl: Inline[] = number ? [{ text: number }, { text: " " }, ...b.inlines] : b.inlines;
    const lines = this.paragraph(inl, { ...ctx, base }, { align: b.align ?? "left", noHyphens: true });
    lines.forEach((l, i) => {
      if (i > 0) l.breakBefore = false;
    });
    if (lines.length) {
      lines[0].dest = dest;
      lines[lines.length - 1].keep = 2;
    }
    this.push(lines);
    this.space(em * (level === 1 ? 0.65 : 0.5));
  }

  private list(items: ListItem[], ctx: Ctx): void {
    const em = ctx.base.size;
    const step = em * 1.7;
    const counts: number[] = [];
    items.forEach((it, idx) => {
      // Numbers: a fresh run at a level starts at its own number; deeper levels restart below a shallower item.
      counts.length = it.level + 1;
      if (it.ordered) counts[it.level] = it.start ?? (counts[it.level] ?? 0) + 1;
      let inlines = it.inlines;
      let task: boolean | null = null;
      const first = inlines[0];
      const tm = first && !first.math && !first.code ? /^\[( |x|X)\]\s+/.exec(first.text) : null;
      if (tm) {
        task = tm[1] !== " ";
        inlines = [{ ...first, text: first.text.slice(tm[0].length) }, ...inlines.slice(1)];
      }
      const label = task !== null ? "" : it.ordered ? ordinal(it.level, counts[it.level] ?? 1) : BULLETS[it.level % BULLETS.length];
      const indent = step * (it.level + 1);
      const sub: Ctx = { ...ctx, x: ctx.x + indent, width: ctx.width - indent };
      // Markdown joins a bullet list and a numbered list that follows it: keep a list's gap between them.
      const prevTop = idx > 0 && it.level === 0 ? items.slice(0, idx).reverse().find((p) => p.level === 0) : undefined;
      if (idx > 0) this.space(prevTop && prevTop.ordered !== it.ordered ? em * 0.6 : em * 0.22);
      const lines = this.paragraph(inlines.length ? inlines : [{ text: " " }], sub);
      if (!lines.length) return;
      const firstLine = lines[0];
      const drawText = firstLine.draw;
      const base = ctx.base;
      const env = this.env;
      firstLine.draw = (pg, x, y) => {
        drawText(pg, x, y);
        const right = x + sub.x - em * 0.5;
        if (task !== null) {
          const s = em * 0.72;
          pg.strokeRect(right - s, y - s * 0.92, s, s, base.color, Math.max(0.5, em * 0.05));
          if (task) pg.ops.push(`${pgColor(base.color)} RG ${(em * 0.08).toFixed(2)} w 1 J 1 j ${(right - s * 0.78).toFixed(2)} ${pg.Y(y - s * 0.45).toFixed(2)} m ${(right - s * 0.55).toFixed(2)} ${pg.Y(y - s * 0.15).toFixed(2)} l ${(right - s * 0.15).toFixed(2)} ${pg.Y(y - s * 0.8).toFixed(2)} l S`);
          return;
        }
        const set = setParagraph([{ text: label }], env, { base, width: em * 6, align: "left", noHyphens: true })[0];
        if (set) drawLine(pg, { ...set, offset: 0 }, right - set.width, y);
      };
      this.push(lines);
    });
  }

  private code(text: string, ctx: Ctx): void {
    const size = ctx.base.size * 0.86;
    const lead = size * 1.32;
    const pad = size * 0.75;
    const width = ctx.width - 2 * pad;
    const color = this.look.text;
    const bg = this.look.codeBg;
    const group: Group = {
      pad,
      draw: (pg, top, bottom, first, last) => {
        const x = pgFrameX(pg) + ctx.x;
        pg.rect(x, top - (first ? pad : 0), ctx.width, bottom - top + (first ? pad : 0) + (last ? pad : 0), bg);
      },
    };
    const groups = [...ctx.groups, group];
    const lines: VLine[] = [];
    for (const raw of text.replace(/\t/g, "    ").replace(/\s+$/, "").split("\n")) {
      const runs = this.env.fonts.shape(raw || " ", this.look.mono);
      // Wrapped where a line runs out of room.
      type G = { run: (typeof runs)[number]; g: (typeof runs)[number]["glyphs"][number] };
      const glyphs: G[] = runs.flatMap((run) => run.glyphs.map((g) => ({ run, g })));
      const rows: G[][] = [[]];
      let w = 0;
      for (const item of glyphs) {
        const gw = (item.g.advance * size) / 1000;
        if (w + gw > width && rows[rows.length - 1].length) {
          rows.push([]);
          w = 0;
        }
        rows[rows.length - 1].push(item);
        w += gw;
      }
      rows.forEach((row) => {
        lines.push({
          t: "line",
          h: lead * 0.76,
          d: lead * 0.24,
          lead,
          tight: true,
          breakBefore: true,
          groups,
          draw: (pg, x, base) => {
            let pen = x + ctx.x + pad;
            pg.glyphs(
              row.map(({ run, g }) => {
                const p = { face: run.face, size, color, x: pen, y: base, g };
                pen += (g.advance * size) / 1000;
                return p;
              })
            );
          },
        });
      });
    }
    if (lines.length >= 2) lines[1].breakBefore = false;
    if (lines.length >= 3) lines[lines.length - 1].breakBefore = false;
    this.push(lines);
  }

  private displayMath(tex: string, ctx: Ctx): void {
    const box = this.env.math?.render(tex, { display: true, size: ctx.base.size, color: ctx.base.color, width: ctx.width });
    if (!box) {
      // Shown as written when it doesn't parse.
      this.push(this.paragraph([{ text: tex.replace(/\s*\n\s*/g, " "), code: true }], ctx, { align: "center" }));
      return;
    }
    const scale = !box.full && box.width > ctx.width ? Math.max(0.45, ctx.width / box.width) : 1;
    const w = box.full ? ctx.width : box.width * scale;
    const left = box.full ? 0 : (ctx.width - w) / 2;
    this.push([
      {
        t: "line",
        h: box.height * scale,
        d: box.depth * scale,
        lead: 0,
        breakBefore: true,
        groups: ctx.groups.length ? ctx.groups : undefined,
        draw: (pg, x, base) => pg.math(box, x + ctx.x + left, base, scale),
      },
    ]);
  }

  private quote(b: Extract<Block, { type: "quote" }>, ctx: Ctx): void {
    const em = ctx.base.size;
    const inner = b.blocks ?? b.paragraphs.map((p): Block => ({ type: "paragraph", inlines: p }));
    const kind = b.callout?.kind;
    const thm = kind ? THEOREMS[kind] : undefined;
    if (thm) return this.theorem(thm, kind!, b.callout!.title, inner, ctx);
    const alert = kind ? (ALERTS[kind] ?? { label: kind[0].toUpperCase() + kind.slice(1), color: this.look.accent }) : undefined;
    if (alert) {
      const pad = em * 0.7;
      const bar = em * 0.22;
      const tint = mix(alert.color, this.look.pageColor ?? "FFFFFF", 0.92);
      const color = alert.color;
      const group: Group = {
        pad,
        draw: (pg, top, bottom, first, last) => {
          const x = pgFrameX(pg) + ctx.x;
          const t = top - (first ? pad : 0);
          const h = bottom - top + (first ? pad : 0) + (last ? pad : 0);
          pg.rect(x, t, ctx.width, h, tint);
          pg.rect(x, t, bar, h, color);
        },
      };
      const sub: Ctx = { ...ctx, x: ctx.x + bar + pad, width: ctx.width - bar - 2 * pad, groups: [...ctx.groups, group], align: ctx.align };
      const titleStyle: TextStyle = { ...ctx.base, bold: true, color: readable(alert.color, tint, 3) };
      this.push(this.paragraph(b.callout!.title ? [{ text: b.callout!.title }] : [{ text: alert.label }], { ...sub, base: titleStyle }, { align: "left", noHyphens: true }).map((l, i, all) => ({ ...l, breakBefore: i === 0, keep: i === all.length - 1 ? 1 : undefined })));
      if (inner.length) this.space(em * 0.3);
      this.blocks(inner, sub, { top: true });
      return;
    }
    // A plain quote: indented, with a thin bar at its left.
    const indent = em * 1.6;
    const barColor = mix(this.look.text, this.look.pageColor ?? "FFFFFF", 0.75);
    const group: Group = {
      pad: em * 0.15,
      draw: (pg, top, bottom) => {
        pg.rect(pgFrameX(pg) + ctx.x + em * 0.35, top - em * 0.15, em * 0.14, bottom - top + em * 0.3, barColor);
      },
    };
    const sub: Ctx = { ...ctx, x: ctx.x + indent, width: ctx.width - indent * 1.4, groups: [...ctx.groups, group], base: { ...ctx.base, color: mix(ctx.base.color, this.look.pageColor ?? "FFFFFF", 0.18) } };
    this.blocks(inner, sub, { top: true });
  }

  /** Theorem-like blocks as amsthm sets them: a bold run-in heading, the body upright or italic, a proof ending in □. */
  private theorem(t: { label: string; style: TheoremStyle; numbered: boolean }, kind: string, title: string, inner: Block[], ctx: Ctx): void {
    let label = t.label;
    if (t.numbered) {
      const n = (this.theoremCounts.get(kind) ?? 0) + 1;
      this.theoremCounts.set(kind, n);
      const sec = this.look.numberSections && this.counters[0] ? `${this.counters[0]}.` : "";
      label += ` ${sec}${n}`;
    }
    const headStyle = t.style === "remark" || t.style === "proof" ? { italic: true } : { bold: true };
    const head: Inline[] = [{ text: label, ...headStyle }];
    if (title) head.push({ text: " (" }, { text: title, ...(t.style === "plain" ? {} : {}) }, { text: ")" });
    head.push({ text: ".", ...headStyle }, { text: " " });
    const sub: Ctx = { ...ctx, base: { ...ctx.base, italic: t.style === "plain" } };
    const blocks = inner.slice();
    // The heading runs into the first paragraph; with no paragraph first, it stands alone.
    if (blocks[0]?.type === "paragraph") blocks[0] = { ...blocks[0], inlines: [...head.map((h) => ({ ...h, italic: h.italic ? !sub.base.italic || undefined : undefined })), ...blocks[0].inlines] };
    else blocks.unshift({ type: "paragraph", inlines: head });
    if (t.style === "proof") {
      const last = blocks[blocks.length - 1];
      if (last.type !== "paragraph") blocks.push({ type: "paragraph", inlines: [] });
    }
    const n = blocks.length;
    blocks.forEach((b, i) => {
      if (i > 0) this.space(ctx.base.size * 0.5);
      if (b.type === "paragraph") this.push(this.paragraph(b.inlines, sub, { qed: t.style === "proof" && i === n - 1 }));
      else this.blocks([b], sub, { top: true });
    });
  }

  private table(b: Extract<Block, { type: "table" }>, ctx: Ctx): void {
    const L = this.look;
    const size = ctx.base.size * 0.94;
    const padX = size * 0.55;
    const padY = size * (L.tableGrid ? 0.42 : 0.3);
    const cols = b.header.length;
    const env = this.env;
    const base: TextStyle = { ...ctx.base, size };
    const headStyle: TextStyle = { ...base, bold: true, color: L.tableHeaderText };
    const measure = (inl: Inline[], st: TextStyle) => {
      const one = setParagraph(inl, env, { base: st, width: 1e6, align: "left", noHyphens: true });
      const natural = Math.max(0, ...one.map((l) => l.width));
      // The widest piece that can't break (a word, a formula).
      let widest = 0;
      for (const l of one)
        for (const p of l.pieces) if (p.p.kind !== "space") widest = Math.max(widest, p.w);
      return { natural, widest };
    };
    const nat = new Array(cols).fill(0);
    const min = new Array(cols).fill(0);
    const take = (inl: Inline[], c: number, st: TextStyle) => {
      const m = measure(inl, st);
      nat[c] = Math.max(nat[c], m.natural);
      min[c] = Math.max(min[c], Math.min(m.widest, ctx.width / 2));
    };
    b.header.forEach((h, c) => take(h, c, headStyle));
    b.rows.forEach((r) => r.forEach((cell, c) => take(cell, c, base)));
    const avail = ctx.width - 2 * padX * cols;
    const sumNat = nat.reduce((a, v) => a + v, 0);
    const sumMin = min.reduce((a, v) => a + v, 0);
    let widths: number[];
    if (sumNat <= avail) widths = nat.slice();
    else if (sumMin >= avail) widths = min.map((m) => (m / sumMin) * avail);
    else {
      const flex = nat.map((v, i) => v - min[i]);
      const flexSum = flex.reduce((a, v) => a + v, 0) || 1;
      widths = min.map((m, i) => m + ((avail - sumMin) * flex[i]) / flexSum);
    }
    // Text columns of a wide table take the full width; narrow tables sit centered.
    const total = widths.reduce((a, v) => a + v, 0) + 2 * padX * cols;
    const left = ctx.x + Math.max(0, (ctx.width - total) / 2);
    const xs: number[] = [];
    widths.reduce((x, w, i) => {
      xs[i] = x;
      return x + w + 2 * padX;
    }, 0);
    const lead = this.leading(size);
    const rule = L.tableBorder;

    const row = (cells: Inline[][], st: TextStyle, head: boolean, index: number): VLine => {
      // A point of slack, so a cell exactly as wide as its longest word doesn't break it.
      const set = cells.map((cell, c) => setParagraph(cell, env, { base: st, width: Math.max(1, widths[c]) + 1, align: b.align[c] ?? "left" }));
      // Cells share their first baseline, as in LaTeX's tabular.
      const firstH = Math.max(0, ...set.map((ls) => ls[0]?.height ?? 0));
      const heights = set.map((ls) => {
        if (!ls.length) return lead * 0.9;
        let h = firstH;
        for (let k = 1; k < ls.length; k++) h += Math.max(lead, ls[k - 1].depth + ls[k].height + 1);
        return h + ls[ls.length - 1].depth;
      });
      const rowH = Math.max(...heights, lead * 0.9) + 2 * padY;
      const fill = head ? L.tableHeader : L.tableStripe && index % 2 === 1 ? L.tableStripe : undefined;
      const notes = set.flatMap((ls) => ls.flatMap((l) => l.notes));
      return {
        t: "line",
        h: rowH,
        d: 0,
        lead: 0,
        tight: true,
        breakBefore: !head,
        notes: notes.length ? notes : undefined,
        draw: (pg, x, bottom) => {
          const top = bottom - rowH;
          const x0 = x + left;
          if (fill) pg.rect(x0, top, total, rowH, fill);
          set.forEach((ls, c) => {
            let y = top + padY;
            ls.forEach((l, k) => {
              y += k === 0 ? firstH : Math.max(lead, ls[k - 1].depth + l.height + 1);
              drawLine(pg, l, x0 + xs[c] + padX, y);
            });
          });
          if (L.tableGrid) {
            pg.strokeRect(x0, top, total, rowH, rule, 0.5);
            for (let c = 1; c < cols; c++) pg.line(x0 + xs[c], top, x0 + xs[c], bottom, rule, 0.5);
          } else if (head) {
            pg.line(x0, top, x0 + total, top, rule, 0.8);
            pg.line(x0, bottom, x0 + total, bottom, rule, 0.5);
          }
        },
      };
    };
    const header = row(b.header, headStyle, true, 0);
    // Booktabs: the closing rule under the last row on each page the table covers.
    const group: Group = {
      pad: 0,
      draw: (pg, _top, bottom) => {
        if (!L.tableGrid) {
          const x0 = pgFrameX(pg) + left;
          pg.ops.push("");
          pg.line(x0, bottom, x0 + total, bottom, rule, 0.8);
        }
      },
    };
    const lines: VLine[] = [header, ...b.rows.map((r, i) => ({ ...row(r, base, false, i), header }))];
    for (const l of lines) l.groups = [...ctx.groups, group];
    header.groups = [...ctx.groups, group];
    if (lines.length > 1) lines[1].breakBefore = false;
    if (lines.length > 3) lines[lines.length - 1].breakBefore = false;
    this.push(lines);
  }

  /* ------------------------ title, cover and contents ----------------------- */

  titleBlock(title: Inline[], subtitle: Inline[] | null, frameHeight: number): void {
    const L = this.look;
    const em = L.size;
    const ctx = this.rootCtx();
    const latex = L.headingFamily === "cm";
    const cover = L.coverPage;
    if (cover) this.items.push({ t: "space", h: frameHeight * 0.26, fixed: true });
    const big: TextStyle = { family: L.headingFamily, bold: !latex, italic: false, size: em * (cover ? 2.3 : 1.75), color: L.title, rise: 0 };
    const titleLines = this.paragraph(title, { ...ctx, base: big }, { align: L.titleAlign, noHyphens: true });
    titleLines.forEach((l, i) => (l.breakBefore = i === 0));
    this.push(titleLines);
    const meta: Inline[][] = [];
    if (cover && subtitle) meta.push(subtitle);
    if (L.author) meta.push([{ text: L.author }]);
    if (L.date) meta.push([{ text: L.date }]);
    meta.forEach((m, i) => {
      this.space(em * (i === 0 ? 1.1 : 0.5));
      const st: TextStyle = { ...ctx.base, family: L.headingFamily, size: em * (cover && i === 0 && subtitle ? 1.35 : 1.15), color: i === 0 && cover && subtitle ? L.subheading : L.text };
      this.push(this.paragraph(m, { ...ctx, base: st }, { align: L.titleAlign, noHyphens: true }).map((l) => ({ ...l, breakBefore: false })));
    });
    if (cover) this.items.push({ t: "break" });
    else this.space(em * (meta.length ? 1.8 : 1.4));
  }

  /** "Contents": entries for the headings, each linked to its page, with dot leaders. */
  contents(pageOf: (dest: string) => number | undefined): void {
    const L = this.look;
    const em = L.size;
    const ctx = this.rootCtx();
    const depth = this.headings.filter((h) => h.level <= 3).length > 24 ? 2 : 3;
    const entries = this.headings.filter((h) => h.level <= depth);
    if (!entries.length) return;
    const headStyle: TextStyle = { family: L.headingFamily, bold: true, italic: false, size: em * 1.44, color: L.heading, rise: 0 };
    const head = this.paragraph([{ text: "Contents" }], { ...ctx, base: headStyle }, { align: "left", noHyphens: true });
    head[head.length - 1].keep = 2;
    this.push(head);
    this.space(em * 0.6);
    const numW = em * 2.2;
    const env = this.env;
    entries.forEach((h, idx) => {
      const top = h.level === 1;
      if (idx > 0) this.space(top ? em * 0.55 : em * 0.1);
      const indent = [0, em * 1.5, em * 3.8][h.level - 1] ?? em * 3.8;
      const numberW = h.number ? (h.level === 1 ? em * 1.5 : h.level === 2 ? em * 2.3 : em * 3.2) : 0;
      const st: TextStyle = { ...ctx.base, family: L.headingFamily, bold: top };
      const sub: Ctx = { ...ctx, x: indent + numberW, width: ctx.width - indent - numberW - numW, base: st, align: "left" };
      const lines = this.paragraph(h.inlines, sub, { align: "left", noHyphens: true });
      if (!lines.length) return;
      const first = lines[0];
      const last = lines[lines.length - 1];
      const firstDraw = first.draw;
      first.draw = (pg, x, base) => {
        firstDraw(pg, x, base);
        if (h.number) {
          const n = setParagraph([{ text: h.number }], env, { base: st, width: em * 6, align: "left", noHyphens: true })[0];
          if (n) drawLine(pg, { ...n, offset: 0 }, x + indent, base);
        }
      };
      const lastDraw = last.draw;
      // The page number, and dot leaders up to it (on a grid, so the dots line up down the page).
      const textEnd = (() => {
        const set = setParagraph(h.inlines, env, { base: st, width: sub.width, align: "left", noHyphens: true });
        return set.length ? set[set.length - 1].width : 0;
      })();
      last.draw = (pg, x, base) => {
        lastDraw(pg, x, base);
        const page = pageOf(h.dest);
        const label = page === undefined ? "" : String(page);
        const n = setParagraph([{ text: label }], env, { base: st, width: em * 6, align: "left", noHyphens: true })[0];
        const right = x + ctx.width;
        if (n) drawLine(pg, { ...n, offset: 0 }, right - n.width, base);
        if (!top) {
          const dot = setParagraph([{ text: "." }], env, { base: { ...st, bold: false }, width: em, align: "left", noHyphens: true })[0];
          if (dot) {
            const sep = em * 0.62;
            const from = x + sub.x + textEnd + em * 0.5;
            const to = right - (n?.width ?? 0) - em * 0.6;
            for (let dx = Math.ceil((from - x) / sep) * sep + x; dx < to; dx += sep) drawLine(pg, { ...dot, offset: 0 }, dx, base);
          }
        }
        pg.link(x + indent, base - first.h - (lines.length - 1) * this.leading(em), ctx.width - indent, first.h + (lines.length - 1) * this.leading(em) + last.d, { dest: h.dest });
      };
      lines.forEach((l, i) => (l.breakBefore = i === 0));
      this.push(lines);
    });
    // A long contents list gets its own page; a short one runs into the text, as in a LaTeX article.
    if (entries.length > 6) this.items.push({ t: "break" });
    else this.space(em * 2.2);
  }

  /** Each heading's next lines stay on its page. */
  finish(): void {
    for (let i = 0; i < this.items.length; i++) {
      const it = this.items[i];
      if (it.t !== "line" || !it.keep) continue;
      let left = it.keep;
      for (let j = i + 1; j < this.items.length && left > 0; j++) {
        const nx = this.items[j];
        if (nx.t === "break") break;
        if (nx.t === "line") {
          nx.breakBefore = false;
          left--;
        }
      }
    }
  }
}

/* The frame's left edge, which groups need when they draw; set per page while drawing. */
const frameX = new WeakMap<Painter, number>();
export const setFrameX = (pg: Painter, x: number) => frameX.set(pg, x);
const pgFrameX = (pg: Painter) => frameX.get(pg) ?? 0;
const pgColor = (hex: Hex) => [0, 2, 4].map((i) => (parseInt(hex.slice(i, i + 2), 16) / 255).toFixed(3)).join(" ");

/* ---------------------------------- pages ---------------------------------- */

export interface Placed {
  line: VLine;
  base: number;
}

export interface PageLayout {
  placed: Placed[];
  notes: number[];
}

/**
 * Cuts the items into pages of `height` (top-down from 0): a page ends only
 * before a line that allows it, else at the last such line on the page.
 */
export function paginate(items: VItem[], height: number, noteLines: Map<number, VLine[]>, noteGap: number): PageLayout[] {
  const pages: PageLayout[] = [];
  let page: PageLayout & { idx: number[] } = { placed: [], notes: [], idx: [] };
  let pending = 0;
  const stack = (ls: VLine[]) => ls.reduce((h, l, k) => h + (k === 0 ? l.h : Math.max(l.lead, ls[k - 1].d + l.h)) , 0) + (ls.length ? ls[ls.length - 1].d : 0);
  const notesHeight = (nums: number[]) => (nums.length ? noteGap + nums.reduce((h, num, k) => h + stack(noteLines.get(num) ?? []) + (k ? 2 : 0), 0) : 0);
  const close = () => {
    pages.push({ placed: page.placed, notes: page.notes });
    page = { placed: [], notes: [], idx: [] };
    pending = 0;
  };
  const baseFor = (l: VLine) => {
    const prev = page.placed[page.placed.length - 1];
    if (!prev) return l.h + pending;
    const step = l.tight || prev.line.tight ? prev.line.d + l.h : Math.max(l.lead, prev.line.d + l.h + 1);
    return prev.base + step + pending;
  };
  let guard = 0;
  for (let i = 0; i < items.length; ) {
    if (++guard > items.length * 20 + 1000) break;
    const it = items[i];
    if (it.t === "break") {
      if (page.placed.length) close();
      i++;
      continue;
    }
    if (it.t === "space") {
      if (page.placed.length || it.fixed) pending += it.h;
      i++;
      continue;
    }
    if (!page.placed.length && it.header && it.header !== it) {
      page.placed.push({ line: it.header, base: it.header.h });
      page.idx.push(-1);
    }
    const base = baseFor(it);
    const newNotes = (it.notes ?? []).filter((nm) => !page.notes.includes(nm));
    const limit = height - notesHeight([...page.notes, ...newNotes]);
    const onlyHeader = page.idx.every((x) => x < 0);
    if (base + it.d <= limit + 0.01 || onlyHeader) {
      page.placed.push({ line: it, base });
      page.idx.push(i);
      page.notes.push(...newNotes);
      pending = 0;
      i++;
      continue;
    }
    if (it.breakBefore) {
      close();
      continue;
    }
    // Back up to the last line on this page that a page may end before.
    let k = -1;
    for (let j = page.placed.length - 1; j >= 1; j--) {
      if (page.idx[j] >= 0 && page.placed[j].line.breakBefore && !page.idx.slice(0, j).every((x) => x < 0)) {
        k = j;
        break;
      }
    }
    if (k < 0) {
      close();
      continue;
    }
    i = page.idx[k];
    page.placed = page.placed.slice(0, k);
    page.idx = page.idx.slice(0, k);
    const kept = new Set(page.placed.flatMap((p) => p.line.notes ?? []));
    page.notes = page.notes.filter((nm) => kept.has(nm));
    close();
  }
  if (page.placed.length || !pages.length) close();
  return pages;
}
