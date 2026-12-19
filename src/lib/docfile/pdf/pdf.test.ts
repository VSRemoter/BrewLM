import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { unzlibSync } from "fflate";
import { buildPdf } from "./index";
import { breakLines, INF, type Item } from "./linebreak";
import { convertLatex, looksLikeLatex } from "./latex";
import { familyFor } from "./fonts";
import { pathOps, parseTransform } from "./svgpath";
import { mathAt, parseBlocks, parseInline } from "../mdblocks";
import { documentFromReply, parseDocument, documentReviseContent, docFormatFrom, docFormatOf } from "../../document";

const NM = join(__dirname, "../../../../node_modules");
const DIRS = [
  "computer-modern/fonts",
  "dejavu-fonts-ttf/ttf",
  ...["inter", "source-serif-4", "jetbrains-mono"].flatMap((p) =>
    ["400Regular", "400Regular_Italic", "700Bold", "700Bold_Italic"].map((w) => `@expo-google-fonts/${p}/${w}`)
  ),
];
const loadFont = async (file: string) => {
  for (const d of DIRS) {
    const p = join(NM, d, file);
    if (existsSync(p)) return new Uint8Array(readFileSync(p));
  }
  throw new Error(`no font ${file}`);
};

/** The page content streams, inflated, as text. */
function contents(pdf: Uint8Array): string {
  const s = Buffer.from(pdf).toString("latin1");
  const out: string[] = [];
  const re = />>\nstream\n/g;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    const start = m.index + m[0].length;
    const end = s.indexOf("\nendstream", start);
    if (end < 0) break;
    try {
      out.push(Buffer.from(unzlibSync(pdf.slice(start, end))).toString("latin1"));
    } catch {
      /* a font file */
    }
    re.lastIndex = end;
  }
  return out.join("\n");
}

const SAMPLE = `\`\`\`style
{"toc": true, "numberSections": true, "author": "A. Student", "date": "December 2026", "footer": "Course notes"}
\`\`\`
# Fourier Series: A Short Introduction

## Definitions

A function $f$ with period $2\\pi$ has the Fourier series
\\begin{equation}
f(x) \\sim \\frac{a_0}{2} + \\sum_{n=1}^{\\infty} \\left( a_n \\cos nx + b_n \\sin nx \\right). \\label{eq:series}
\\end{equation}
The coefficients in \\eqref{eq:series} are given by "integrals" over one period[^1] -- and they're unique.

> [!theorem] Dirichlet
> If $f$ is piecewise smooth, the series converges to $\\tfrac{1}{2}\\left(f(x^+) + f(x^-)\\right)$ at every point.

> [!proof]
> Write the partial sums as a convolution with the Dirichlet kernel $D_N$, then apply the Riemann–Lebesgue lemma.

### Coefficients

| Coefficient | Formula | Notes |
| --- | --- | --- |
| $a_n$ | $\\frac{1}{\\pi}\\int_{-\\pi}^{\\pi} f(x)\\cos nx\\,dx$ | even part |
| $b_n$ | $\\frac{1}{\\pi}\\int_{-\\pi}^{\\pi} f(x)\\sin nx\\,dx$ | odd part |

- Linearity: the series of $\\alpha f + \\beta g$ is the sum.
  - Nested **bold** point with \`code\`.
- [x] A done task
- [ ] An open task

1. First
2. Second

> [!warning]
> Convergence can fail at jump discontinuities (the Gibbs phenomenon).

$$\\begin{aligned} \\|f\\|^2 &= \\frac{a_0^2}{2} + \\sum (a_n^2 + b_n^2) \\\\ \\ce{2H2 + O2 -> 2H2O} \\end{aligned}$$

\`\`\`python
def coeff(f, n):
    return integrate(f * cos(n * x), -pi, pi) / pi
\`\`\`

Bad math stays readable: $\\frac{1}{$ and prices like $5 and $10 stay text.

[^1]: Any interval of length $2\\pi$ works.
`;

describe("pdf: markdown with math", () => {
  it("finds inline math, not prices", () => {
    expect(mathAt("$x^2$ y", 0)).toEqual({ tex: "x^2", display: false, end: 5 });
    expect(mathAt("$5 and $10", 0)).toBeNull();
    expect(mathAt("\\(a\\)", 0)).toEqual({ tex: "a", display: false, end: 5 });
    expect(parseInline("a $b*c$ *d*", {}, { math: true })).toEqual([{ text: "a " }, { text: "b*c", math: "inline" }, { text: " " }, { text: "d", italic: true }]);
    // Off by default: Word files see the dollars as text.
    expect(parseInline("a $b$")).toEqual([{ text: "a $b$" }]);
  });

  it("reads display math, callouts and footnotes as blocks", () => {
    const notes = new Map();
    const blocks = parseBlocks("Text[^a]\n\n$$\nx\n$$\n\n\\begin{align}a&=b\\end{align}\n\n> [!note] Heads up\n> body $y$\n\n[^a]: the note", { math: true, footnotes: notes });
    expect(blocks.map((b) => b.type)).toEqual(["paragraph", "math", "math", "quote"]);
    expect(blocks[2]).toEqual({ type: "math", tex: "\\begin{align}a&=b\\end{align}" });
    expect(blocks[3]).toMatchObject({ callout: { kind: "note", title: "Heads up" } });
    expect(notes.get("a")).toEqual([{ text: "the note" }]);
  });

  it("keeps pipes inside math out of table cells", () => {
    const [t] = parseBlocks("| a | b |\n| --- | --- |\n| $|x|$ | 2 |", { math: true });
    expect(t.type === "table" && t.rows[0][0]).toEqual([{ text: "|x|", math: "inline" }]);
  });
});

describe("pdf: pieces", () => {
  it("breaks lines evenly (Knuth–Plass)", () => {
    const words = "aaa bb cccc d eeeee ff ggg hhhh i jj kkkkk".split(" ");
    const items: Item<string>[] = [];
    words.forEach((w, i) => {
      if (i) items.push({ t: "glue", w: 1, stretch: 0.5, shrink: 0.33 });
      items.push({ t: "box", w: w.length, v: w });
    });
    items.push({ t: "glue", w: 0, stretch: 1e5, shrink: 0 }, { t: "pen", w: 0, p: -INF, flagged: false });
    const lines = breakLines(items, () => 20, { tolerance: 1000 })!;
    expect(lines.map((l) => l.end)).toEqual([9, 19, 22]);
    expect(lines.slice(0, -1).every((l) => l.ratio >= -1 && 100 * l.ratio ** 3 <= 1000)).toBe(true);
  });

  it("converts SVG paths and transforms", () => {
    expect(pathOps("M0 0L10 0Z")).toBe("0 0 m 10 0 l h");
    expect(pathOps("M0 0Q5 10 10 0")).toBe("0 0 m 3.333 6.667 6.667 6.667 10 0 c");
    expect(pathOps("M1 1h2v2", parseTransform("translate(10,0) scale(2)"))).toBe("12 2 m 16 2 l 16 6 l");
  });

  it("maps font names to the shipped families", () => {
    expect(familyFor("Georgia")).toBe("serif");
    expect(familyFor("Helvetica Neue")).toBe("sans");
    expect(familyFor("Latin Modern Roman")).toBe("cm");
    expect(familyFor("Consolas")).toBe("mono");
    expect(familyFor(undefined)).toBe("cm");
  });

  it("reads a LaTeX document as markdown", () => {
    const tex = String.raw`\documentclass{article}
\usepackage{amsmath}
\newcommand{\R}{\mathbb{R}}
\title{Notes}\author{Ada}\date{2026}
\begin{document}\maketitle\tableofcontents
\section{Intro} Some \textbf{bold} and \emph{em} text\footnote{A note.}. % comment
\begin{itemize}\item One
spread over lines \item Two $x \in \R$\end{itemize}
\begin{theorem}[Big] Every $x$. \end{theorem}
\begin{equation} E = mc^2 \label{e} \end{equation}
\begin{tabular}{ll}\toprule A & B \\ \midrule 1 & 2 \\ \bottomrule\end{tabular}
\end{document}`;
    expect(looksLikeLatex(tex)).toBe(true);
    const { markdown, style, macros } = convertLatex(tex);
    expect(style).toMatchObject({ author: "Ada", date: "2026", toc: true, numberSections: true });
    expect(macros).toContain("\\newcommand{\\R}");
    expect(markdown).toContain("# Notes");
    expect(markdown).toContain("## Intro");
    expect(markdown).toContain("**bold** and *em* text[^1]");
    expect(markdown).toContain("- One spread over lines");
    expect(markdown).toContain("> [!theorem] Big");
    expect(markdown).toContain("$$\\begin{equation} E = mc^2 \\label{e} \\end{equation}$$");
    expect(markdown).toContain("| A | B |");
    expect(markdown).toContain("[^1]: A note.");
    expect(markdown).not.toContain("comment");
  });
});

describe("pdf: documents", () => {
  it("stores PDFs like Word files: markdown plus a style block", () => {
    const d = documentFromReply("pdf", "notes", "```style\n{\"toc\": true, \"author\": \"Me\", \"font\": \"Georgia\"}\n```\n# Title\n\nSome text with $x^2$ in it, long enough.");
    expect(d).toMatchObject({ format: "pdf", style: { toc: true, author: "Me", font: "Georgia" } });
    expect(parseDocument(JSON.stringify(d))).toEqual(d);
    expect(documentReviseContent(d)).toContain("```style");
    expect(docFormatOf(JSON.stringify(d))).toBe("pdf");
    expect(docFormatFrom("latex")).toBe("pdf");
  });

  it("typesets a full document into a valid PDF", async () => {
    const d = documentFromReply("pdf", "notes", SAMPLE);
    const pdf = await buildPdf(d.markdown!, { title: "Fourier", style: d.style, loadFont, date: new Date(Date.UTC(2026, 11, 18)) });
    const head = Buffer.from(pdf.slice(0, 8)).toString("latin1");
    expect(head).toBe("%PDF-1.7");
    const s = Buffer.from(pdf).toString("latin1");
    expect(s).toMatch(/\/Type \/Font \/Subtype \/Type0/);
    expect(s).toMatch(/\/Outlines \d+ 0 R/);
    expect(s).toContain("/FontFile2");
    expect(s.trimEnd().endsWith("%%EOF")).toBe(true);
    const c = contents(pdf);
    // Math drawn as paths, text as glyphs.
    expect(c).toMatch(/ c\n?.* f/);
    expect(c).toMatch(/TJ ET/);
    if (process.env.PDF_OUT) writeFileSync(process.env.PDF_OUT, pdf);
  }, 30000);

  it("sets a plain document in another family with no math", async () => {
    const md = "```style\n{\"font\": \"Inter\", \"heading\": \"#1E3A8A\", \"tableHeader\": \"#1E3A8A\", \"coverPage\": true, \"paper\": \"a4\"}\n```\n# Report\n\nSubtitle line\n\n## Part one\n\n" + "Lorem ipsum dolor sit amet, consectetur adipiscing elit. ".repeat(80) + "\n\n| A | B |\n| - | - |\n" + Array.from({ length: 60 }, (_, i) => `| row ${i} | ${"value ".repeat(i % 5 + 1)} |`).join("\n");
    const d = documentFromReply("pdf", "r", md);
    const pdf = await buildPdf(d.markdown!, { title: "Report", style: d.style, loadFont });
    expect(Buffer.from(pdf).toString("latin1")).toContain("/MediaBox [0 0 595.28 841.89]");
    if (process.env.PDF_OUT) writeFileSync(process.env.PDF_OUT.replace(/\.pdf$/, "-2.pdf"), pdf);
  }, 30000);
});
