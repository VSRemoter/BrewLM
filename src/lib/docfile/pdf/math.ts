/**
 * LaTeX math for PDFs: MathJax typesets the TeX (with the AMS, mhchem,
 * physics-style and other packages) into SVG in TeX's own fonts, and that
 * SVG is turned into PDF vector paths here — sharp at any zoom, and the same
 * on every device. Numbered equations (equation, align, \tag) get their
 * numbers at the right margin, and \label / \eqref / \ref work in both
 * directions: a first pass collects the labels (resolveRefs).
 *
 * MathJax loads on first use (only documents with math pay for it).
 */
import { color as colorOf, type Hex } from "../style";
import { apply, IDENTITY, multiply, parseTransform, pathOps, type Matrix } from "./svgpath";

export type MathOp =
  | { kind: "fill"; path: string; color: Hex }
  | { kind: "stroke"; path: string; color: Hex; width: number }
  | { kind: "text"; text: string; x: number; y: number; size: number; color: Hex; bold: boolean; italic: boolean };

/** Typeset math in points: drawn from its left end on the baseline, y up. */
export interface MathBox {
  width: number;
  height: number;
  depth: number;
  ops: MathOp[];
  /** Fills the whole line width (a numbered equation: centered, its number at the right). */
  full: boolean;
}

export interface MathOptions {
  display: boolean;
  /** Font size in points. */
  size: number;
  color: Hex;
  /** Line width in points (for centering numbered equations). */
  width: number;
}

/* MathJax's lite DOM, as much of it as is read here. */
interface LiteNode {
  kind: string;
  value?: string;
  attributes?: Record<string, string>;
  children?: LiteNode[];
}

/** The TeX x-height MathJax measures by, in em. */
const X_HEIGHT = 0.442;

type Convert = (tex: string, display: boolean, size: number, width: number) => LiteNode;

interface Engine {
  convert: Convert;
  labels: () => Record<string, { tag: string }>;
}

let modules: Promise<{ make: () => Engine }> | null = null;

/** MathJax's modules, loaded once. */
function loadModules(): Promise<{ make: () => Engine }> {
  modules ??= (async () => {
    const [{ mathjax }, { TeX }, { SVG }, { liteAdaptor }, { RegisterHTMLHandler }, { AllPackages }] = await Promise.all([
      import("mathjax-full/js/mathjax.js"),
      import("mathjax-full/js/input/tex.js"),
      import("mathjax-full/js/output/svg.js"),
      import("mathjax-full/js/adaptors/liteAdaptor.js"),
      import("mathjax-full/js/handlers/html.js"),
      import("mathjax-full/js/input/tex/AllPackages.js"),
    ]);
    const adaptor = liteAdaptor();
    RegisterHTMLHandler(adaptor);
    // Errors must surface (so the TeX can be shown as written), and nothing is fetched.
    const packages = AllPackages.filter((p: string) => !["noerrors", "noundefined", "autoload", "require", "bussproofs", "html"].includes(p));
    const make = (): Engine => {
      const tex = new TeX({ packages, tags: "ams", formatError: (_jax: unknown, err: Error) => { throw err; } });
      const svg = new SVG({ fontCache: "none" });
      const doc = mathjax.document("", { InputJax: tex, OutputJax: svg });
      return {
        convert: (src, display, size, width) =>
          doc.convert(src, { display, em: size, ex: size * X_HEIGHT, containerWidth: width }) as unknown as LiteNode,
        labels: () => (tex.parseOptions.tags as unknown as { allLabels: Record<string, { tag: string }> }).allLabels,
      };
    };
    return { make };
  })();
  return modules;
}

const REF = /\\(eqref|ref)\{([^}]*)\}/g;

/** \eqref{x} → "(3)", \ref{x} → "3", from the labels found; unknown ones show "??". */
export function substituteRefs(s: string, labels: Map<string, string>, inMath: boolean): string {
  return s.replace(REF, (_, kind: string, label: string) => {
    const tag = labels.get(label.trim()) ?? "??";
    const text = kind === "eqref" ? `(${tag})` : tag;
    return inMath ? `\\text{${text}}` : text;
  });
}

export class MathRenderer {
  private engine: Engine;
  /** Equation labels → their numbers (from resolveRefs). */
  labels = new Map<string, string>();
  /** Macro definitions (\newcommand…) every formula is read with. */
  prefix = "";

  private constructor(private make: () => Engine) {
    this.engine = make();
  }

  static async load(): Promise<MathRenderer> {
    const { make } = await loadModules();
    return new MathRenderer(make);
  }

  /**
   * Runs every piece of math once, in document order, to learn which number
   * each \label got, then starts a fresh numbering for the real pass.
   */
  resolveRefs(all: { tex: string; display: boolean }[]): void {
    if (!all.some((m) => m.tex.includes("\\label"))) return;
    for (const m of all) {
      try {
        this.engine.convert(this.prefix + m.tex.replace(REF, ""), m.display, 10, 500);
      } catch {
        /* a broken formula still numbers nothing */
      }
    }
    for (const [k, v] of Object.entries(this.engine.labels())) this.labels.set(k, v.tag);
    this.engine = this.make();
  }

  /** The math typeset, or null when the TeX doesn't parse (the caller shows it as written). */
  render(tex: string, o: MathOptions): MathBox | null {
    let root: LiteNode;
    try {
      root = this.engine.convert(this.prefix + substituteRefs(tex, this.labels, true), o.display, o.size, o.width);
    } catch {
      return null;
    }
    const svg = root.kind === "svg" ? root : root.children?.find((c) => c.kind === "svg");
    if (!svg || hasError(svg)) return null;
    return boxOf(svg, o);
  }
}

function hasError(node: LiteNode): boolean {
  if (node.attributes?.["data-mml-node"] === "merror") return true;
  return (node.children ?? []).some(hasError);
}

/** "2.5ex", "12px", "100%" → points. */
function length(v: string | undefined, ex: number, full: number): number | null {
  if (!v) return null;
  const m = /^(-?[\d.]+)(ex|em|px|pt|%)?$/.exec(v.trim());
  if (!m) return null;
  const x = parseFloat(m[1]);
  switch (m[2]) {
    case "ex":
      return x * ex;
    case "em":
      return (x * ex) / X_HEIGHT;
    case "%":
      return (x / 100) * full;
    default:
      return x;
  }
}

const styleValue = (style: string | undefined, key: string) => new RegExp(`${key}\\s*:\\s*([^;]+)`).exec(style ?? "")?.[1]?.trim();

/** A viewBox mapped into a viewport of w×h (preserveAspectRatio, "meet"). */
function viewBoxMatrix(vb: string, w: number, h: number, par = "xMidYMid"): Matrix {
  const [vx, vy, vw, vh] = vb.split(/[\s,]+/).map(Number);
  if (![vx, vy, vw, vh].every(Number.isFinite) || vw <= 0 || vh <= 0) return IDENTITY;
  if (/none/.test(par)) return [w / vw, 0, 0, h / vh, -vx * (w / vw), -vy * (h / vh)];
  const s = Math.min(w / vw, h / vh);
  const ax = /xMin/.test(par) ? 0 : /xMax/.test(par) ? 1 : 0.5;
  const ay = /YMin/.test(par) ? 0 : /YMax/.test(par) ? 1 : 0.5;
  return [s, 0, 0, s, (w - vw * s) * ax - vx * s, (h - vh * s) * ay - vy * s];
}

function boxOf(svg: LiteNode, o: MathOptions): MathBox {
  const a = svg.attributes ?? {};
  const ex = o.size * X_HEIGHT;
  const full = a.width === "100%";
  const W = length(a.width, ex, o.width) ?? 0;
  const H = length(a.height, ex, 0) ?? 0;
  const depth = -(length(styleValue(a.style, "vertical-align"), ex, 0) ?? 0);
  // Root coordinates are points, y down from the top; ours are y up from the baseline.
  const toLocal: Matrix = [1, 0, 0, -1, 0, H - depth];
  const ctm = a.viewBox ? multiply(toLocal, viewBoxMatrix(a.viewBox, W, H, a.preserveAspectRatio)) : toLocal;
  const ops: MathOp[] = [];
  const scaleOf = (m: Matrix) => Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));

  const paint = (path: string, fill: Hex | null, stroke: Hex | null, sw: number, m: Matrix) => {
    if (!path) return;
    if (fill) ops.push({ kind: "fill", path, color: fill });
    if (stroke && sw > 0) ops.push({ kind: "stroke", path, color: stroke, width: sw * scaleOf(m) });
  };
  const paintOf = (v: string | undefined, inherited: Hex | null): Hex | null => {
    if (v === undefined) return inherited;
    if (v === "none" || v === "transparent") return null;
    if (v === "currentColor") return o.color;
    return colorOf(v) ?? inherited;
  };

  const walk = (node: LiteNode, m: Matrix, fill: Hex | null, stroke: Hex | null, sw: number) => {
    const at = node.attributes ?? {};
    if (node.kind === "#text" || node.kind === "#comment" || node.kind === "title" || node.kind === "defs" || node.kind === "style") return;
    fill = paintOf(at.fill, fill);
    stroke = paintOf(at.stroke, stroke);
    if (at["stroke-width"] !== undefined) sw = parseFloat(at["stroke-width"]) || 0;
    const own = at.transform ? multiply(m, parseTransform(at.transform)) : m;
    switch (node.kind) {
      case "svg": {
        // A nested viewport (numbered equations): the table centered, the number at the right edge.
        const x = length(at.x, ex, W) ?? 0;
        const y = length(at.y, ex, H) ?? 0;
        const w = length(at.width, ex, W) ?? W;
        const h = length(at.height, ex, H) ?? H;
        let inner = multiply(own, [1, 0, 0, 1, x, y]);
        if (at.viewBox) inner = multiply(inner, viewBoxMatrix(at.viewBox, w, h, at.preserveAspectRatio));
        for (const c of node.children ?? []) walk(c, inner, fill, stroke, sw);
        return;
      }
      case "path":
        if (at.d) paint(pathOps(at.d, own), fill, stroke, sw, own);
        return;
      case "rect": {
        if (at["data-hitbox"] !== undefined) return;
        const x = parseFloat(at.x ?? "0") || 0;
        const y = parseFloat(at.y ?? "0") || 0;
        const w = parseFloat(at.width ?? "0") || 0;
        const h = parseFloat(at.height ?? "0") || 0;
        if (w <= 0 || h <= 0) return;
        paint(pathOps(`M${x} ${y}H${x + w}V${y + h}H${x}Z`, own), fill, stroke, sw, own);
        return;
      }
      case "line": {
        const p = ["x1", "y1", "x2", "y2"].map((k) => parseFloat(at[k] ?? "0") || 0);
        paint(pathOps(`M${p[0]} ${p[1]}L${p[2]} ${p[3]}`, own), null, stroke ?? fill, sw || 1, own);
        return;
      }
      case "polygon":
      case "polyline": {
        const pts = (at.points ?? "").trim();
        if (pts) paint(pathOps(`M${pts}${node.kind === "polygon" ? "Z" : ""}`, own), node.kind === "polygon" ? fill : null, stroke, sw, own);
        return;
      }
      case "text": {
        const text = (node.children ?? []).map((c) => c.value ?? "").join("");
        if (!text.trim()) return;
        const fs = parseFloat(at["font-size"] ?? "") || 1000;
        const [x, y] = apply(own, parseFloat(at.x ?? "0") || 0, parseFloat(at.y ?? "0") || 0);
        const variant = `${at["data-variant"] ?? ""} ${at["font-weight"] ?? ""} ${at["font-style"] ?? ""} ${at.style ?? ""}`;
        ops.push({ kind: "text", text, x, y, size: fs * scaleOf(own), color: fill ?? o.color, bold: /bold/.test(variant), italic: /italic/.test(variant) });
        return;
      }
      default:
        for (const c of node.children ?? []) walk(c, own, fill, stroke, sw);
    }
  };
  for (const c of svg.children ?? []) walk(c, ctm, o.color, null, 0);
  return { width: W, height: H - depth, depth, ops, full };
}
