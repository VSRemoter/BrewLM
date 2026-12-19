/**
 * Paragraph text for PDFs: styled runs and inline math → lines (linebreak.ts)
 * → glyphs drawn at exact positions. Words are shaped whole (kerning and
 * ligatures kept) and only split at hyphenation points that fall between
 * glyphs. Spaces are drawn as real space glyphs, so copied text keeps its
 * spaces however much a justified line stretches them.
 */
import type { Inline } from "../mdblocks";
import { familyFor, type Face, type Family, type FontSet, type ShapedGlyph } from "./fonts";
import { hyphenPoints } from "./hyphen";
import { breakLines, INF, type Item } from "./linebreak";
import type { MathBox, MathRenderer } from "./math";
import { n, rgb, type Link } from "./writer";
import type { Hex } from "../style";

/* --------------------------------- painting -------------------------------- */

interface Place {
  face: Face;
  size: number;
  color: Hex;
  x: number;
  /** Baseline, top-down. */
  y: number;
  g: ShapedGlyph;
}

/** Draws on one page in top-down coordinates (y grows downward from the top edge). */
export class Painter {
  readonly ops: string[] = [];
  readonly links: Link[] = [];

  constructor(
    readonly fonts: FontSet,
    readonly width: number,
    readonly height: number
  ) {}

  /** Top-down y → PDF y. */
  Y(y: number): number {
    return this.height - y;
  }

  rect(x: number, y: number, w: number, h: number, fill: Hex): void {
    if (w <= 0 || h <= 0) return;
    this.ops.push(`${rgb(fill)} rg ${n(x)} ${n(this.Y(y + h))} ${n(w)} ${n(h)} re f`);
  }

  strokeRect(x: number, y: number, w: number, h: number, color: Hex, lw: number): void {
    this.ops.push(`${rgb(color)} RG ${n(lw)} w ${n(x)} ${n(this.Y(y + h))} ${n(w)} ${n(h)} re S`);
  }

  line(x1: number, y1: number, x2: number, y2: number, color: Hex, lw: number): void {
    this.ops.push(`${rgb(color)} RG ${n(lw)} w 0 J ${n(x1)} ${n(this.Y(y1))} m ${n(x2)} ${n(this.Y(y2))} l S`);
  }

  link(x: number, top: number, w: number, h: number, target: { uri?: string; dest?: string }): void {
    if (w <= 0) return;
    this.links.push({ rect: [x, this.Y(top + h), x + w, this.Y(top)], ...target });
  }

  /** Glyphs, grouped into text objects by font, size, color and baseline; kerning and spacing as TJ adjustments. */
  glyphs(places: Place[]): void {
    let i = 0;
    while (i < places.length) {
      const first = places[i];
      let j = i + 1;
      while (j < places.length && places[j].face === first.face && places[j].size === first.size && places[j].color === first.color && Math.abs(places[j].y - first.y) < 0.001) j++;
      const ef = this.fonts.embed(first.face);
      const parts: string[] = [];
      let hex = "";
      let pen = first.x;
      for (let k = i; k < j; k++) {
        const p = places[k];
        const cid = ef.cid(p.g.glyph, p.g.text || undefined);
        const gap = p.x - pen;
        if (Math.abs(gap) > 0.001) {
          if (hex) parts.push(`<${hex}>`);
          hex = "";
          parts.push(n((-gap * 1000) / p.size));
        }
        hex += cid.toString(16).padStart(4, "0");
        pen = p.x + (ef.width(cid) * p.size) / 1000;
      }
      if (hex) parts.push(`<${hex}>`);
      this.ops.push(`BT /${ef.resource} ${n(first.size)} Tf ${rgb(first.color)} rg 1 0 0 1 ${n(first.x)} ${n(this.Y(first.y))} Tm [${parts.join(" ")}] TJ ET`);
      i = j;
    }
  }

  /** Math drawn with its left end at x on baseline y (top-down), scaled by `scale`. */
  math(box: MathBox, x: number, y: number, scale = 1): void {
    const vector = box.ops.filter((o) => o.kind !== "text");
    if (vector.length) {
      const body = vector
        .map((o) => (o.kind === "fill" ? `${rgb(o.color)} rg ${o.path} f` : o.kind === "stroke" ? `${rgb(o.color)} RG ${n(o.width)} w ${o.path} S` : ""))
        .join("\n");
      this.ops.push(`q ${n(scale)} 0 0 ${n(scale)} ${n(x)} ${n(this.Y(y))} cm\n${body}\nQ`);
    }
    // Characters TeX's fonts lack (MathJax leaves them as text) in the document's fonts.
    for (const o of box.ops) {
      if (o.kind !== "text") continue;
      const size = o.size * scale;
      let pen = x + o.x * scale;
      const places: Place[] = [];
      for (const run of this.fonts.shape(o.text, "cm", o.bold, o.italic)) {
        for (const g of run.glyphs) {
          places.push({ face: run.face, size, color: o.color, x: pen, y: y - o.y * scale, g });
          pen += (g.advance * size) / 1000;
        }
      }
      this.glyphs(places);
    }
  }
}

/* ---------------------------------- styles --------------------------------- */

export interface TextStyle {
  family: Family;
  bold: boolean;
  italic: boolean;
  /** Points. */
  size: number;
  color: Hex;
  /** Baseline shift in points (superscript > 0). */
  rise: number;
  highlight?: Hex;
  underline?: boolean;
  strike?: boolean;
  link?: { uri?: string; dest?: string };
}

export type Piece =
  | { kind: "glyphs"; face: Face; glyphs: ShapedGlyph[]; style: TextStyle; note?: number }
  | { kind: "math"; box: MathBox; style: TextStyle; display: boolean; scale: number }
  | { kind: "qed"; style: TextStyle }
  | { kind: "space"; face: Face; style: TextStyle }
  | { kind: "indent" };

export interface TextEnv {
  fonts: FontSet;
  math: MathRenderer | null;
  hyphenate: ((w: string) => string) | null;
  /** A footnote mark's number (null when the note has no text). */
  noteNumber: (label: string) => number | null;
  /** Code font for this document. */
  mono: Family;
  /** Background behind inline code (none in the LaTeX look). */
  codeBg?: Hex;
  linkColor: Hex;
  /** \eqref/\ref in running text → the equation's number. */
  refs: (s: string) => string;
}

export interface ParaOptions {
  base: TextStyle;
  width: number;
  align: "left" | "right" | "center" | "justify";
  /** Indent of the first line (points). */
  indent?: number;
  /** A proof's end mark at the right of the last line. */
  qed?: boolean;
  /** No hyphenation (headings, titles). */
  noHyphens?: boolean;
}

export interface LinePiece {
  x: number;
  w: number;
  p: Piece;
}

export interface SetLine {
  pieces: LinePiece[];
  /** Natural width of what's on the line (after stretching, for justified lines). */
  width: number;
  height: number;
  depth: number;
  /** Footnote numbers marked on this line. */
  notes: number[];
  /** Where it starts from the paragraph's left edge (alignment). */
  offset: number;
}

/* ----------------------------- typography fixes ---------------------------- */

/** Straight quotes curled and -- / --- as dashes (LaTeX's own conventions), given the character before. */
export function typography(text: string, before: string): string {
  let out = "";
  let prev = before;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "-" && text[i + 1] === "-") {
      if (text[i + 2] === "-") {
        out += "—";
        i += 2;
      } else {
        out += "–";
        i += 1;
      }
    } else if (c === '"') out += !prev || /[\s([{—–/-]/.test(prev) ? "“" : "”";
    else if (c === "'") out += (!prev || /[\s([{—–"“]/.test(prev)) && /[A-Za-z0-9]/.test(text[i + 1] ?? "") ? "‘" : "’";
    else out += c;
    prev = out[out.length - 1];
  }
  return out;
}

/* --------------------------------- setting --------------------------------- */

const SUPER = 0.36;
const SUB = -0.16;

/** The style a run of inline markdown gets on top of the paragraph's. */
export function runStyle(inline: Inline, base: TextStyle, env: TextEnv): TextStyle {
  const size = inline.size ?? base.size;
  const s: TextStyle = {
    family: inline.code ? env.mono : inline.font ? familyFor(inline.font, base.family) : base.family,
    bold: base.bold || !!inline.bold,
    // Italic inside italic text turns upright again, like LaTeX's \emph.
    italic: inline.italic ? !base.italic : base.italic,
    size: inline.script ? size * 0.7 : inline.code ? size * 0.92 : size,
    color: inline.color ?? (inline.link ? env.linkColor : base.color),
    rise: base.rise + (inline.script === "super" ? size * SUPER : inline.script === "sub" ? size * SUB : 0),
    highlight: inline.highlight ?? (inline.code ? env.codeBg : undefined) ?? base.highlight,
    underline: inline.underline || base.underline,
    strike: inline.strike || base.strike,
    link: inline.link ? { uri: inline.link } : base.link,
  };
  return s;
}

const box = (w: number, v: Piece): Item<Piece> => ({ t: "box", w, v });
const glue = (w: number, stretch: number, shrink: number, v?: Piece): Item<Piece> => ({ t: "glue", w, stretch, shrink, v });
const pen = (p: number, w = 0, flagged = false, v?: Piece): Item<Piece> => ({ t: "pen", w, p, flagged, v });
const FIL = 1e5;

const glyphWidth = (gs: ShapedGlyph[], size: number) => gs.reduce((s, g) => s + g.advance, 0) * (size / 1000);

/** The paragraph as boxes, glue and penalties. `split` breaks words too wide for a line into letters. */
function itemize(inlines: Inline[], env: TextEnv, o: ParaOptions, split: boolean): Item<Piece>[] {
  const items: Item<Piece>[] = [];
  const ragged = o.align !== "justify";
  if (o.indent) items.push(box(o.indent, { kind: "indent" }));
  let before = "";
  const lastIsGlue = () => items.length > 0 && items[items.length - 1].t === "glue";

  const word = (text: string, st: TextStyle, code: boolean, note?: number) => {
    const runs = env.fonts.shape(text, st.family, st.bold, st.italic);
    for (const run of runs) {
      const hyphenable = !code && !o.noHyphens && env.hyphenate && runs.length === 1;
      let cuts: number[] = [];
      if (hyphenable) {
        const m = /^([^A-Za-zÀ-ɏ]*)([A-Za-zÀ-ɏ]+)([^A-Za-zÀ-ɏ]*)$/.exec(text);
        if (m) cuts = hyphenPoints(env.hyphenate!, m[2]).map((p) => p + [...m[1]].length);
      }
      // A cut only where a glyph starts (never inside a ligature).
      const starts = new Set(run.glyphs.map((g) => g.at));
      cuts = cuts.filter((c) => starts.has(c));
      const pieces: ShapedGlyph[][] = [];
      let cur: ShapedGlyph[] = [];
      for (const g of run.glyphs) {
        if (cuts.includes(g.at) && cur.length) {
          pieces.push(cur);
          cur = [];
        }
        cur.push(g);
      }
      if (cur.length) pieces.push(cur);
      const hy = env.fonts.shape("-", st.family, st.bold, st.italic)[0];
      const hyW = hy ? glyphWidth(hy.glyphs, st.size) : 0;
      pieces.forEach((gs, k) => {
        if (k > 0 && hy) items.push(pen(50, hyW, true, { kind: "glyphs", face: hy.face, glyphs: hy.glyphs, style: st }));
        const w = glyphWidth(gs, st.size);
        if (split && w > o.width * 0.98 && gs.length > 1) {
          // Too wide for any line (a long URL or code): breakable between letters, at a high cost.
          gs.forEach((g, gi) => {
            if (gi > 0) items.push(pen(800));
            items.push(box(glyphWidth([g], st.size), { kind: "glyphs", face: run.face, glyphs: [g], style: st, note }));
          });
        } else items.push(box(w, { kind: "glyphs", face: run.face, glyphs: gs, style: st, note }));
      });
    }
  };

  const space = (st: TextStyle) => {
    if (lastIsGlue() || !items.length) return;
    const sp = env.fonts.shape(" ", st.family, st.bold, st.italic)[0];
    if (!sp) return;
    const w = glyphWidth(sp.glyphs, st.size);
    items.push(glue(w, ragged ? 0 : w / 2, ragged ? 0 : w / 3, { kind: "space", face: sp.face, style: st }));
  };

  const forced = () => {
    while (lastIsGlue()) items.pop();
    items.push(glue(0, FIL, 0), pen(-INF));
  };

  for (const inline of inlines) {
    const st = runStyle(inline, o.base, env);
    if (inline.math) {
      const display = inline.math === "display";
      const mb = env.math?.render(inline.text, { display, size: st.size, color: st.color, width: o.width });
      if (!mb) {
        // TeX that doesn't parse is shown as written, in the code font.
        const raw = display ? inline.text : `$${inline.text}$`;
        word(raw, { ...st, family: env.mono, size: st.size * 0.92 }, true);
        before = "x";
        continue;
      }
      const scale = mb.width > o.width ? Math.max(0.5, o.width / mb.width) : 1;
      const piece: Piece = { kind: "math", box: mb, style: st, display, scale };
      if (display) {
        if (items.length) forced();
        items.push(box(mb.full ? o.width : mb.width * scale, piece));
        items.push(glue(0, FIL, 0), pen(-INF));
      } else items.push(box(mb.width * scale, piece));
      before = "x";
      continue;
    }
    if (inline.footnote) {
      const num = env.noteNumber(inline.text);
      if (num === null) continue;
      const ms: TextStyle = { ...st, size: st.size * 0.7, rise: st.rise + st.size * SUPER, link: undefined };
      word(String(num), ms, true, num);
      continue;
    }
    const text = inline.code ? inline.text : typography(env.refs(inline.text), before);
    // Spaces (tabs too) are glue, newlines forced breaks; words break after hyphens and dashes.
    for (const tok of text.split(/(\n|[ \t - 　]+)/)) {
      if (!tok) continue;
      if (tok === "\n") forced();
      else if (/^[ \t - 　]+$/.test(tok)) space(st);
      else {
        const parts = inline.code ? [tok] : tok.split(/(?<=[–—/]|[A-Za-z]-)(?=.)/);
        parts.forEach((part, k) => {
          if (k > 0) items.push(pen(/-$/.test(parts[k - 1]) ? 50 : 100, 0, /-$/.test(parts[k - 1])));
          word(part, st, !!inline.code);
        });
      }
    }
    if (text) before = text[text.length - 1];
  }
  while (lastIsGlue()) items.pop();
  if (o.qed) {
    const st = o.base;
    items.push(pen(INF), glue(st.size, FIL, 0), box(st.size * 0.55, { kind: "qed", style: st }), glue(0, 0, 0), pen(-INF));
  } else items.push(glue(0, FIL, 0), pen(-INF));
  return items;
}

/** Lines for a paragraph of inline markdown. */
export function setParagraph(inlines: Inline[], env: TextEnv, o: ParaOptions): SetLine[] {
  const ragged = o.align !== "justify";
  const em = o.base.size;
  const width = () => o.width;
  let items = itemize(inlines, env, o, false);
  if (items.length <= 2) return [];
  const passes = [
    { tolerance: 200, split: false },
    { tolerance: 2000, split: false },
    { tolerance: 1e9, split: true },
  ];
  let lines = null;
  for (const p of passes) {
    if (p.split) items = itemize(inlines, env, o, true);
    lines = breakLines(items, width, { tolerance: p.tolerance, lineStretch: ragged ? 2.5 * em : 0 });
    if (lines) break;
  }
  if (!lines) lines = greedy(items, o.width);
  const out: SetLine[] = [];
  let start = 0;
  for (const br of lines) {
    // Glue and penalties at the start of a line are dropped (TeX discards them after a break).
    let s = start;
    while (s < br.end && items[s].t !== "box") s++;
    const r = Math.max(-1, br.ratio);
    const pieces: LinePiece[] = [];
    let x = 0;
    for (let i = s; i < br.end; i++) {
      const it = items[i];
      if (it.t === "box") {
        pieces.push({ x, w: it.w, p: it.v });
        x += it.w;
      } else if (it.t === "glue") {
        const w = it.w + (r >= 0 ? (ragged ? 0 : r * it.stretch) : r * it.shrink);
        if (it.v) pieces.push({ x, w, p: it.v });
        x += it.stretch >= FIL ? 0 : w;
      }
    }
    const brk = items[br.end];
    if (brk?.t === "pen" && brk.w > 0 && brk.v) {
      pieces.push({ x, w: brk.w, p: brk.v });
      x += brk.w;
    }
    // A proof's mark sits at the right edge.
    const qed = pieces.find((p) => p.p.kind === "qed");
    if (qed) {
      qed.x = o.width - qed.w;
      x = o.width;
    }
    while (pieces.length && pieces[pieces.length - 1].p.kind === "space") pieces.pop();
    const lineW = pieces.length ? pieces[pieces.length - 1].x + pieces[pieces.length - 1].w : 0;
    let height = 0;
    let depth = 0;
    const notes: number[] = [];
    let display = false;
    for (const lp of pieces) {
      const p = lp.p;
      if (p.kind === "glyphs") {
        height = Math.max(height, p.style.size * 0.72 + p.style.rise);
        depth = Math.max(depth, p.style.size * 0.22 - p.style.rise);
        if (p.note) notes.push(p.note);
      } else if (p.kind === "math") {
        height = Math.max(height, p.box.height * p.scale + p.style.rise);
        depth = Math.max(depth, p.box.depth * p.scale - p.style.rise);
        if (p.display) display = true;
      } else if (p.kind === "qed") height = Math.max(height, p.style.size * 0.6);
    }
    if (!height) {
      height = o.base.size * 0.72;
      depth = o.base.size * 0.22;
    }
    const slack = o.width - lineW;
    const align = display ? "center" : o.align;
    const offset = display ? (pieces[0]?.p.kind === "math" && (pieces[0].p as { box: MathBox }).box.full ? 0 : slack / 2) : align === "right" ? slack : align === "center" ? slack / 2 : 0;
    out.push({ pieces, width: lineW, height, depth, notes, offset: Math.max(0, qed ? 0 : offset) });
    start = br.end + 1;
  }
  return out;
}

/** First-fit lines, for when nothing else works. */
function greedy(items: Item<Piece>[], width: number): { end: number; ratio: number }[] {
  const lines: { end: number; ratio: number }[] = [];
  let w = 0;
  let lastBreak = -1;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.t === "pen" && it.p === -INF) {
      lines.push({ end: i, ratio: 0 });
      w = 0;
      lastBreak = -1;
      continue;
    }
    if (it.t === "glue" || (it.t === "pen" && it.p < INF)) lastBreak = i;
    if (it.t !== "pen") w += it.w;
    if (w > width && lastBreak >= 0) {
      lines.push({ end: lastBreak, ratio: 0 });
      w = 0;
      for (let j = lastBreak + 1; j <= i; j++) if (items[j].t !== "pen") w += items[j].w;
      lastBreak = -1;
    }
  }
  return lines;
}

/** One line drawn with its left edge at x and its baseline at `base` (top-down). */
export function drawLine(pg: Painter, line: SetLine, x0: number, base: number): void {
  const x = x0 + line.offset;
  const ps = line.pieces;
  // Spans of pieces that share a decoration value (spaces between two such pieces join them).
  const spans = (key: (p: Piece) => string | undefined) => {
    const out: { from: number; to: number; key: string; p: Piece }[] = [];
    for (let i = 0; i < ps.length; i++) {
      const k = key(ps[i].p);
      if (!k) continue;
      const last = out[out.length - 1];
      const joined = last && last.key === k && ps.slice(last.to + 1, i).every((q) => q.p.kind === "space");
      if (joined) last.to = i;
      else out.push({ from: i, to: i, key: k, p: ps[i].p });
    }
    return out;
  };
  const styleOf = (p: Piece): TextStyle | null => (p.kind === "glyphs" || p.kind === "space" || p.kind === "math" || p.kind === "qed" ? p.style : null);

  for (const s of spans((p) => styleOf(p)?.highlight)) {
    const st = styleOf(s.p)!;
    const pad = st.size * 0.12;
    pg.rect(x + ps[s.from].x - pad, base - st.size * 0.8 - st.rise, ps[s.to].x + ps[s.to].w - ps[s.from].x + 2 * pad, st.size * 1.06, s.key as Hex);
  }

  const places: Place[] = [];
  for (const lp of ps) {
    const p = lp.p;
    if (p.kind === "glyphs" || p.kind === "space") {
      const glyphs = p.kind === "space" ? p.face.shape(" ") : p.glyphs;
      let pen = x + lp.x;
      for (const g of glyphs) {
        places.push({ face: p.face, size: p.style.size, color: p.style.color, x: pen, y: base - p.style.rise, g });
        pen += (g.advance * p.style.size) / 1000;
      }
    } else if (p.kind === "math") {
      if (places.length) pg.glyphs(places.splice(0));
      pg.math(p.box, x + lp.x, base - p.style.rise, p.scale);
    } else if (p.kind === "qed") {
      const s = p.style.size * 0.55;
      pg.strokeRect(x + lp.x + s * 0.1, base - s * 0.95, s * 0.8, s * 0.8, p.style.color, Math.max(0.4, p.style.size * 0.04));
    }
  }
  if (places.length) pg.glyphs(places);

  for (const s of spans((p) => (styleOf(p)?.underline ? "u" : undefined))) {
    const st = styleOf(s.p)!;
    const y = base + st.size * 0.12 - st.rise;
    pg.line(x + ps[s.from].x, y, x + ps[s.to].x + ps[s.to].w, y, st.color, st.size * 0.055);
  }
  for (const s of spans((p) => (styleOf(p)?.strike ? "s" : undefined))) {
    const st = styleOf(s.p)!;
    const y = base - st.size * 0.26 - st.rise;
    pg.line(x + ps[s.from].x, y, x + ps[s.to].x + ps[s.to].w, y, st.color, st.size * 0.055);
  }
  for (const s of spans((p) => {
    const l = styleOf(p)?.link;
    return l ? (l.uri ?? `#${l.dest}`) : undefined;
  })) {
    const st = styleOf(s.p)!;
    pg.link(x + ps[s.from].x, base - st.size * 0.85, ps[s.to].x + ps[s.to].w - ps[s.from].x, st.size * 1.1, st.link!);
  }
}

/** Plain text of some inline markdown (outline titles). */
export function plainText(inlines: Inline[]): string {
  return inlines
    .map((i) => (i.math ? i.text : i.footnote ? "" : i.text))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}
