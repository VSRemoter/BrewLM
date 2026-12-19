/**
 * A LaTeX document read as the markdown PDFs are written in. The prompt asks
 * for markdown with LaTeX math, but a model told to "write it in LaTeX" may
 * send a whole .tex file instead; this keeps that working. It covers what
 * documents commonly use — \title/\author/\date, sections, text styles,
 * lists, quotes, theorem-like environments and proofs, tables, verbatim
 * code, footnotes, links, \tableofcontents — and passes math through
 * untouched for MathJax. Preamble macros (\newcommand…) go along with every
 * formula. Anything it doesn't know is dropped, keeping its text.
 */
import type { DocStyle } from "../../document";

export function looksLikeLatex(s: string): boolean {
  if (/\\documentclass|\\begin\{document\}/.test(s)) return true;
  const cmds = (s.match(/\\(section|subsection|textbf|textit|emph|begin\{(itemize|enumerate|tabular)\})\b/g) ?? []).length;
  return cmds >= 4 && !/^#{1,6}\s/m.test(s);
}

/** The argument in braces starting at `i` (which must be "{"): its text and the index after it. */
function group(s: string, i: number): { text: string; end: number } | null {
  if (s[i] !== "{") return null;
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    const c = s[j];
    if (c === "\\") {
      j++;
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return { text: s.slice(i + 1, j), end: j + 1 };
  }
  return null;
}

/** An optional [argument] at `i`. */
function optional(s: string, i: number): { text: string; end: number } | null {
  if (s[i] !== "[") return null;
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    if (s[j] === "{") depth++;
    else if (s[j] === "}") depth--;
    else if (s[j] === "]" && depth === 0) return { text: s.slice(i + 1, j), end: j + 1 };
  }
  return null;
}

/** Every \name{…} (with an optional [..] first) replaced by `fn(arg, opt)`. */
function replaceCommand(s: string, name: string, fn: (arg: string, opt?: string) => string, args = 1): string {
  const re = new RegExp(`\\\\${name}\\*?(?![A-Za-z])`, "g");
  let out = "";
  let last = 0;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    let i = m.index + m[0].length;
    while (s[i] === " ") i++;
    const opt = optional(s, i);
    if (opt) i = opt.end;
    const vals: string[] = [];
    for (let k = 0; k < args; k++) {
      while (s[i] === " " || s[i] === "\n") i++;
      const g = group(s, i);
      if (!g) break;
      vals.push(g.text);
      i = g.end;
    }
    if (vals.length < args) continue;
    out += s.slice(last, m.index) + fn(args === 1 ? vals[0] : vals.join("\u0000"), opt?.text);
    last = i;
    re.lastIndex = i;
  }
  // "\item  text" leaves a space after the marker.
  return (out + s.slice(last)).replace(/^(\s*(?:-|1\.)) {2,}/gm, "$1 ");
}

const THEOREM_ENVS = "theorem|lemma|proposition|corollary|definition|example|remark|proof|claim|conjecture|axiom|exercise|problem|solution|notation|note|case|answer|question";
const MATH_ENVS = "equation|align|gather|multline|flalign|alignat|eqnarray|displaymath";

export function convertLatex(src: string): { markdown: string; style: DocStyle; macros: string } {
  const style: DocStyle = {};
  // Comments go first (an unescaped % to the end of its line).
  let s = src.replace(/\r\n?/g, "\n").replace(/(^|[^\\])%.*$/gm, "$1");

  const pre = s.split(/\\begin\{document\}/)[0];
  const macros = (pre.match(/\\(?:newcommand|renewcommand|DeclareMathOperator)\*?\s*\{?\\[A-Za-z]+\}?(?:\[\d\])?\s*\{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\}/g) ?? []).join("\n");
  const meta = (name: string) => {
    const at = pre.search(new RegExp(`\\\\${name}\\s*\\{`));
    if (at < 0) return undefined;
    const g = group(pre, pre.indexOf("{", at));
    return g?.text.replace(/\\\\/g, ", ").replace(/\\(and|thanks\{[^}]*\})/g, ", ").replace(/\s+/g, " ").trim() || undefined;
  };
  const title = meta("title");
  const author = meta("author");
  let date = meta("date");
  if (date && /\\today/.test(date)) date = new Date().toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
  if (author) style.author = inlineText(author);
  if (date) style.date = inlineText(date);
  const body = /\\begin\{document\}([\s\S]*?)(\\end\{document\}|$)/.exec(s);
  if (body) s = body[1];

  // Math is set aside so nothing below touches it.
  const kept: string[] = [];
  const keep = (m: string) => `\u0001${kept.push(m) - 1}\u0002`;
  // Display math kept on one line between $$ (TeX ignores line ends), so it also works inside list items.
  const display = (tex: string) => `\n\n${keep(`$$${tex.replace(/\s*\n\s*/g, " ").trim()}$$`)}\n\n`;
  s = s.replace(new RegExp(`\\\\begin\\{(${MATH_ENVS})(\\*?)\\}[\\s\\S]*?\\\\end\\{\\1\\2\\}`, "g"), (m) => display(m.replace(/\\(begin|end)\{displaymath\}/g, "")));
  s = s.replace(/\\\[([\s\S]*?)\\\]/g, (_, m: string) => display(m));
  s = s.replace(/\$\$([\s\S]*?)\$\$/g, (_, m: string) => display(m));
  s = s.replace(/\\\([\s\S]*?\\\)|(?<!\\)\$(?:\\.|[^$\\])+\$/g, (m) => keep(m));
  // Verbatim code too.
  s = s.replace(/\\begin\{(verbatim|lstlisting|minted)\}(?:\[[^\]]*\])?(?:\{[^}]*\})?\n?([\s\S]*?)\\end\{\1\}/g, (_, _env, code: string) => `\n\n${keep("```\n" + code.replace(/\n$/, "") + "\n```")}\n\n`);
  s = replaceCommand(s, "verb", (a) => keep("`" + a + "`"));
  s = s.replace(/\\verb([^A-Za-z\s])(.*?)\1/g, (_, _d, code: string) => keep("`" + code + "`"));

  if (/\\tableofcontents/.test(s)) style.toc = true;
  if (/\\section(?!\*)\s*[{[]/.test(s)) style.numberSections = true;
  s = s.replace(/\\(maketitle|tableofcontents|listoffigures|listoftables|noindent|centering|raggedright|raggedleft|small|footnotesize|large|Large|LARGE|huge|Huge|normalsize|indent|par\b|medskip|bigskip|smallskip|hfill|vfill|clearpage(?=\s)|protect)\b/g, "");
  s = s.replace(/\\(newpage|clearpage|pagebreak)\b/g, "\n\n<!-- pagebreak -->\n\n");
  s = replaceCommand(s, "(?:vspace|hspace|label|pagestyle|thispagestyle|setlength|addtolength|bibliographystyle|bibliography|input|include|graphicspath)", () => "");
  s = s.replace(/\\setlength\{[^}]*\}\{[^}]*\}/g, "");

  // Headings.
  const offset = title ? 1 : 0;
  const levels: [string, number][] = [["part", 1], ["chapter", 1], ["section", 1], ["subsection", 2], ["subsubsection", 3], ["paragraph", 4], ["subparagraph", 5]];
  for (const [name, lvl] of levels) {
    s = replaceCommand(s, name, (a) => (lvl >= 4 ? `\n\n**${a}** ` : `\n\n${"#".repeat(Math.min(6, lvl + offset))} ${a}\n\n`));
  }

  // Text styles and links.
  const wrap = (a: string, l: string, r = l) => (a.trim() ? `${l}${a}${r}` : a);
  s = replaceCommand(s, "textbf", (a) => wrap(a, "**"));
  s = replaceCommand(s, "(?:textit|emph|textsl)", (a) => wrap(a, "*"));
  s = replaceCommand(s, "texttt", (a) => wrap(a, "`"));
  s = replaceCommand(s, "underline", (a) => `<u>${a}</u>`);
  s = replaceCommand(s, "textsuperscript", (a) => `<sup>${a}</sup>`);
  s = replaceCommand(s, "textsubscript", (a) => `<sub>${a}</sub>`);
  s = replaceCommand(s, "(?:textsc|textrm|textsf|textup|textmd|mbox|text|hbox)", (a) => a);
  s = replaceCommand(s, "textcolor", (a) => {
    const [c, t] = a.split("\u0000");
    return `<span style="color:${c}">${t}</span>`;
  }, 2);
  s = replaceCommand(s, "href", (a) => {
    const [u, t] = a.split("\u0000");
    return `[${t}](${u})`;
  }, 2);
  s = replaceCommand(s, "url", (a) => `[${a}](${a})`);
  s = replaceCommand(s, "cite[pt]?", (a, opt) => `[${a.split(",").map((x) => x.trim()).join(", ")}${opt ? `, ${opt}` : ""}]`);
  s = s.replace(/\{\\(bf|bfseries)\s+([^{}]*)\}/g, "**$2**").replace(/\{\\(it|em|itshape|sl)\s+([^{}]*)\}/g, "*$2*").replace(/\{\\(tt|ttfamily)\s+([^{}]*)\}/g, "`$2`");

  // Footnotes become [^n] marks with their text at the end.
  const notes: string[] = [];
  s = replaceCommand(s, "footnote", (a) => {
    notes.push(a.replace(/\s+/g, " ").trim());
    return `[^${notes.length}]`;
  });

  // Environments.
  s = s.replace(/\\begin\{abstract\}([\s\S]*?)\\end\{abstract\}/g, (_, t: string) => `\n\n${quoteLines("[!abstract]\n" + t.trim())}\n\n`);
  s = s.replace(new RegExp(`\\\\begin\\{(${THEOREM_ENVS})\\*?\\}(\\[[^\\]]*\\])?([\\s\\S]*?)\\\\end\\{\\1\\*?\\}`, "g"), (_, env: string, opt: string | undefined, t: string) => {
    const kind = env === "note" ? "remark" : env;
    return `\n\n${quoteLines(`[!${kind}]${opt ? ` ${opt.slice(1, -1)}` : ""}\n${t.trim()}`)}\n\n`;
  });
  s = s.replace(/\\begin\{(quote|quotation|verse)\}([\s\S]*?)\\end\{\1\}/g, (_, _e, t: string) => `\n\n${quoteLines(t.trim())}\n\n`);
  s = s.replace(/\\begin\{(table|figure)\*?\}(?:\[[^\]]*\])?([\s\S]*?)\\end\{\1\*?\}/g, (_, env: string, t: string) => {
    const cap = /\\caption\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/.exec(t);
    const inner = t.replace(/\\caption\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/, "").replace(/\\includegraphics(\[[^\]]*\])?\{[^}]*\}/g, "");
    const label = env === "table" ? "Table" : "Figure";
    return `\n\n${inner.trim()}\n\n${cap ? `<p align="center">*${label}: ${cap[1].trim()}*</p>` : ""}\n\n`;
  });
  s = s.replace(/\\begin\{tabular[x*]?\}(\{[^}]*\})?(\{(?:[^{}]|\{[^{}]*\})*\})([\s\S]*?)\\end\{tabular[x*]?\}/g, (_, _w, _spec, t: string) => `\n\n${tabular(t)}\n\n`);
  s = s.replace(/\\begin\{(center|flushleft|flushright|minipage|document)\}(\{[^}]*\})?|\\end\{(center|flushleft|flushright|minipage)\}/g, "\n\n");
  s = lists(s);
  s = s.replace(/\\begin\{[A-Za-z*]+\}(\[[^\]]*\])?|\\end\{[A-Za-z*]+\}/g, "\n\n");

  // References stay whole for the PDF's label pass (which turns them into equation numbers).
  s = s.replace(/\\(eqref|ref|autoref|cref|Cref)\{([^{}]*)\}/g, (_, c: string, l: string) => keep(c === "eqref" ? `\\eqref{${l}}` : `\\ref{${l}}`));

  // Characters and small commands.
  s = s
    .replace(/\\\\(\[[^\]]*\])?/g, "<br>")
    .replace(/\\newline\b/g, "<br>")
    .replace(/``/g, "“")
    .replace(/''/g, "”")
    .replace(/\\(ldots|dots|textellipsis)\b(\{\})?/g, "…")
    .replace(/\\LaTeX\b(\{\})?/g, "LaTeX")
    .replace(/\\TeX\b(\{\})?/g, "TeX")
    .replace(/\\today\b/g, new Date().toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" }))
    .replace(/\\([%&#{}])/g, "$1")
    .replace(/\\textbackslash(\{\})?/g, "\\\\")
    .replace(/(?<!\\)~/g, " ")
    .replace(/\\,|\\;|\\:|\\ /g, " ")
    .replace(/\\(?:textbullet)\b/g, "•")
    .replace(/\\[A-Za-z]+\*?(\[[^\]]*\])?/g, (m) => (/^\\(eqref|ref)\b/.test(m) ? m : ""))
    .replace(/(?<!\\)[{}]/g, "");

  let md = s.replace(/\u0001(\d+)\u0002/g, (_, i) => kept[Number(i)]);
  md = md.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (title) md = `# ${inlineText(title)}\n\n${md}`;
  if (notes.length) md += `\n\n${notes.map((t, i) => `[^${i + 1}]: ${t}`).join("\n")}`;
  return { markdown: md, style, macros };
}

/** Title-ish text without its LaTeX commands. */
function inlineText(s: string): string {
  return s.replace(/\\(textbf|textit|emph|large|Large|LARGE|huge|bf|it)\b/g, "").replace(/[{}]/g, "").replace(/\s+/g, " ").trim();
}

const quoteLines = (t: string) =>
  t
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n");

/** A tabular's rows (\\) and cells (&) as a markdown table, its first row the header. */
function tabular(t: string): string {
  const rows = t
    .replace(/\\(hline|toprule|midrule|bottomrule|cline\{[^}]*\}|cmidrule(\([^)]*\))?\{[^}]*\})/g, "")
    .split(/\\\\(?:\[[^\]]*\])?/)
    .map((r) => r.trim())
    .filter(Boolean)
    .map((r) =>
      r
        .split(/(?<!\\)&/)
        .map((c) =>
          replaceCommand(c.trim(), "multicolumn", (a) => a.split("\u0000")[2] ?? "", 3)
            .replace(/\|/g, "\\|")
            .replace(/\n+/g, " ")
        )
    );
  if (!rows.length) return "";
  const cols = Math.max(...rows.map((r) => r.length));
  const line = (r: string[]) => `| ${Array.from({ length: cols }, (_, i) => r[i] ?? "").join(" | ")} |`;
  return [line(rows[0]), `| ${Array.from({ length: cols }, () => "---").join(" | ")} |`, ...rows.slice(1).map(line)].join("\n");
}

/** itemize / enumerate / description → markdown lists, nested by depth (an item's text kept on its line). */
function lists(s: string): string {
  const re = /\\begin\{(itemize|enumerate|description)\}(\[[^\]]*\])?|\\end\{(itemize|enumerate|description)\}|\\item\b(\s*\[[^\]]*\])?/g;
  const stack: string[] = [];
  let out = "";
  let last = 0;
  for (const m of s.matchAll(re)) {
    const between = s.slice(last, m.index);
    out += stack.length ? between.replace(/\s*\n\s*/g, " ") : between;
    last = m.index! + m[0].length;
    const [, open, , close, label] = m;
    if (open) {
      stack.push(open);
      out += "\n";
      continue;
    }
    if (close) {
      stack.pop();
      out += stack.length ? "" : "\n\n";
      continue;
    }
    const kind = stack[stack.length - 1] ?? "itemize";
    const pad = "  ".repeat(Math.max(0, stack.length - 1));
    const lab = label ? label.trim().slice(1, -1).trim() : "";
    if (kind === "description") out += `\n${pad}- **${lab}** `;
    else out += `\n${pad}${kind === "enumerate" ? "1." : "-"} ${lab ? `**${lab}** ` : ""}`;
  }
  // "\item  text" leaves a space after the marker.
  return (out + s.slice(last)).replace(/^(\s*(?:-|1\.)) {2,}/gm, "$1 ");
}
