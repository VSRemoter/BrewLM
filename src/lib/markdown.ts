/** Minimal, safe markdown → HTML for chat bubbles. */

import DOMPurify, { type DOMPurify as Purifier } from "dompurify";
import katex from "katex";
import { guardDrawingCss } from "./cssGuard";
import "katex/dist/katex.min.css";

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/* ----------------------------- pictures from the web ----------------------------- */

/**
 * Web addresses the user chose to load this session: they render as pictures
 * from then on. Everything else shows as a button naming the site, because
 * loading a picture sends its address to that site, and a source that steers
 * the AI could put the notebook's text in the address. One click is the
 * user's say-so for that one address.
 */
const loadedImages = new Set<string>();

const unescapeAttr = (s: string) =>
  s.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** `url` and `alt` arrive HTML-escaped (the markdown pass escapes first). */
function remoteImage(url: string, alt: string): string {
  const address = unescapeAttr(url);
  if (loadedImages.has(address)) return `<img src="${url}" alt="${alt}" loading="lazy" referrerpolicy="no-referrer"/>`;
  let host = "";
  try {
    host = new URL(address).hostname;
  } catch {
    return escapeHtml(`![${unescapeAttr(alt)}](${address})`);
  }
  listenForImageClicks();
  return `<button type="button" class="remote-img" data-remote-img="${url}" data-alt="${alt}" title="${alt || "Picture"} — loads from ${escapeHtml(host)}">Load image from ${escapeHtml(host)}</button>`;
}

let listening = false;
/** One delegated listener for every picture button, wherever markdown is shown. */
function listenForImageClicks(): void {
  if (listening || typeof document === "undefined") return;
  listening = true;
  document.addEventListener("click", (e) => {
    const btn = (e.target as Element | null)?.closest?.<HTMLButtonElement>("button[data-remote-img]");
    if (!btn) return;
    const address = btn.dataset.remoteImg ?? "";
    if (!/^https?:\/\//i.test(address)) return;
    e.preventDefault();
    loadedImages.add(address);
    const img = document.createElement("img");
    img.alt = btn.dataset.alt ?? "";
    img.loading = "lazy";
    img.referrerPolicy = "no-referrer";
    img.src = address;
    btn.replaceWith(img);
  });
}

function inline(s: string): string {
  return s
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>")
    // images must run before links (![alt](url) contains [alt](url))
    .replace(/!\[([^\]]*)\]\((data:image\/[a-zA-Z0-9.+-]+;base64,[^)\s]+)\)/g, '<img src="$2" alt="$1" loading="lazy"/>')
    // A picture from the web loads only when the user asks (remoteImage).
    .replace(/!\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g, (_m, alt: string, url: string) => remoteImage(url, alt))
    // image-library references; ChatPanel hydrates src from the DB
    .replace(/!\[([^\]]*)\]\(brewimg:([a-zA-Z0-9-]+)\)/g, '<img data-brewimg="$2" alt="$1"/>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
}

/* ------------------------------ svg drawings ------------------------------ */

/**
 * The SVG cleaner: DOMPurify (what mermaid uses too), in an instance of its
 * own so this hook doesn't touch mermaid's. Null where there's no DOM to
 * parse with (unit tests in Node), and then drawings show as code instead.
 */
let purifier: Purifier | null | undefined;

function svgPurifier(): Purifier | null {
  if (purifier !== undefined) return purifier;
  purifier = typeof window === "undefined" ? null : DOMPurify(window);
  if (purifier && !purifier.isSupported) purifier = null;
  // Only #refs survive (gradients, markers, <use> by id), and no CSS that loads anything: nothing phones home.
  if (purifier) guardDrawingCss(purifier as unknown as Parameters<typeof guardDrawingCss>[0]);
  return purifier;
}

/**
 * Keep the drawing, drop anything active. AI answers (steered by sources) and
 * shared notebooks (written by someone else) both reach this, so it must hold
 * against hostile input: a hand-rolled filter here was bypassed before.
 * Null if it isn't a drawing (or can't be cleaned here): show it as code.
 */
export function sanitizeSvg(raw: string): string | null {
  const svg = raw.trim().replace(/^<\?xml[^?]*\?>\s*/, "");
  if (!svg.toLowerCase().startsWith("<svg")) return null;
  const purify = svgPurifier();
  if (!purify) return null;
  const clean = purify.sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true },
    // <use> repeats a shape by id; the hook above keeps it to #refs in this page.
    ADD_TAGS: ["use"],
    FORBID_TAGS: ["a", "foreignObject"],
  });
  return clean.trimStart().toLowerCase().startsWith("<svg") ? clean : null;
}

let diagramPurifier: Purifier | null | undefined;

/**
 * A rendered Mermaid diagram, cleaned the same way before it goes in the page.
 * Mermaid's strict mode already escapes labels, but the diagram's source comes
 * from the AI (and so from its sources), and its styles (`style`, `classDef`,
 * theme settings) reach the SVG's CSS: this is the backstop. Labels are HTML
 * inside <foreignObject>, so that stays; links, pictures and outside CSS go.
 * Null when it can't be cleaned here: the caller shows the source instead.
 */
export function sanitizeDiagram(svg: string): string | null {
  if (diagramPurifier === undefined) {
    diagramPurifier = typeof window === "undefined" ? null : DOMPurify(window);
    if (diagramPurifier && !diagramPurifier.isSupported) diagramPurifier = null;
    if (diagramPurifier) guardDrawingCss(diagramPurifier as unknown as Parameters<typeof guardDrawingCss>[0]);
  }
  if (!diagramPurifier) return null;
  const clean = diagramPurifier.sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true, html: true },
    ADD_TAGS: ["use", "foreignObject"],
    // Mermaid writes its labels as HTML inside foreignObject; DOMPurify drops
    // that unless told to (the forbidden tags and the CSS guard still apply in it).
    HTML_INTEGRATION_POINTS: { foreignobject: true },
    FORBID_TAGS: ["a", "img", "image", "feImage", "picture", "source", "video", "audio", "iframe", "object", "embed", "link", "form", "input", "button"],
  });
  return clean.trimStart().toLowerCase().startsWith("<svg") ? clean : null;
}

/**
 * Cleaned drawings go into the page last, after the math pass, so nothing
 * substitutes text inside them. Their placeholders use a private-use
 * character, removed from the source first so none can be forged.
 */
const SVG_MARK = "";
const SVG_SLOT_RE = /(\d+)/g;

/* ------------------------------- LaTeX math ------------------------------- */

/**
 * Recognised delimiters, longest first: $$…$$ / \[…\] are display blocks,
 * \(…\) / $…$ are inline. Delimiters preceded by a backslash (\$) are literal.
 */
const MATH_RE =
  /(?<!\\)\$\$([\s\S]+?)(?<!\\)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|(?<!\\)\$([^$\n]+?)(?<!\\)\$/g;

/** Placeholders that survive escapeHtml + the inline markdown regexes untouched. */
const DOLLAR_SENTINEL = "%%BREWDLR%%";

/** Pull math segments out of raw markdown, rendering each to KaTeX HTML. */
function extractMath(raw: string, rendered: string[]): string {
  const out = raw.replace(
    MATH_RE,
    (whole, dd: string | undefined, bracket: string | undefined, paren: string | undefined, dollar: string | undefined) => {
      const tex = dd ?? bracket ?? paren ?? dollar ?? "";
      const display = dd !== undefined || bracket !== undefined;
      // "$5 and $10" currency guard: $-delimited math never touches spaces
      // (\( \) has no currency collision, so spaces are fine there).
      if (dollar !== undefined && /^\s|\s$/.test(tex)) return whole;
      const idx = rendered.length;
      try {
        rendered.push(katex.renderToString(tex, { displayMode: display, throwOnError: false, strict: "ignore" }));
      } catch {
        rendered.push(escapeHtml(whole));
      }
      return `%%MATH${idx}%%`;
    }
  );
  // literal \$ sequences shielded from the maths pass become a plain $ again at the end
  return out.replace(/\\\$/g, DOLLAR_SENTINEL);
}

function restoreMath(html: string, rendered: string[]): string {
  return html
    .replace(/%%MATH(\d+)%%/g, (whole, n) => rendered[Number(n)] ?? whole)
    .split(DOLLAR_SENTINEL).join("$");
}

/* ------------------------------ markdown pass ----------------------------- */

export function renderMarkdown(src: string): string {
  // Split fences on the RAW source so math inside code stays literal.
  const blocks = src.split(SVG_MARK).join("").split(/```/);
  const rendered: string[] = [];
  const svgs: string[] = [];
  let html = "";

  blocks.forEach((block, i) => {
    if (i % 2 === 1) {
      // code fence: first line may be a language label
      const nl = block.indexOf("\n");
      const lang = (nl === -1 ? block : block.slice(0, nl)).trim().toLowerCase();
      const raw = (nl === -1 ? "" : block.slice(nl + 1)).replace(/\n$/, "");
      const code = escapeHtml(raw);
      // mermaid diagrams: placeholder div, hydrated into an svg on the client
      if (lang === "mermaid") {
        html += `<div class="mermaid-block">${code}</div>`;
        return;
      }
      // svg fences: render the drawing inline (scripts/handlers stripped)
      if (lang === "svg" || lang === "xml") {
        const svg = sanitizeSvg(raw);
        if (svg) {
          html += `<div class="svg-embed">${SVG_MARK}${svgs.push(svg) - 1}${SVG_MARK}</div>`;
          return;
        }
      }
      html += `<pre><code>${code.replace(/\n$/, "")}</code></pre>`;
      return;
    }

    // Math goes first: KaTeX needs the raw LaTeX, and its placeholders
    // shield formula characters (_, *, |) from the markdown rules below.
    const escaped = escapeHtml(extractMath(block, rendered));
    const lines = escaped.split("\n");
    let listType: "ul" | "ol" | null = null;
    let para: string[] = [];
    let li = 0;
    // Inside an open list: the current item's own paragraph lines, a nested
    // list under it, and whether a blank line came since the last item line.
    let itemOpen = false;
    let itemTail = false; // the item's first line can still run on
    let itemPara: string[] = [];
    let subType: "ul" | "ol" | null = null;
    let blankSince = false;

    const flushPara = () => {
      if (para.length) {
        html += `<p>${inline(para.join(" "))}</p>`;
        para = [];
      }
    };
    const flushSub = () => {
      if (subType) {
        html += `</${subType}>`;
        subType = null;
      }
    };
    const flushItemPara = () => {
      if (itemPara.length) {
        html += `<p>${inline(itemPara.join(" "))}</p>`;
        itemPara = [];
      }
    };
    const closeItem = () => {
      if (!itemOpen) return;
      flushItemPara();
      flushSub();
      html += "</li>";
      itemOpen = false;
      itemTail = false;
    };
    /** More text for the open item: runs on from its first line, else a paragraph in it. */
    const continueItem = (body: string) => {
      flushSub();
      if (itemTail && !blankSince) {
        html += ` ${inline(body)}`;
      } else {
        itemTail = false;
        itemPara.push(body);
      }
    };
    const flushList = () => {
      closeItem();
      if (listType) {
        html += `</${listType}>`;
        listType = null;
      }
      blankSince = false;
    };
    /** Open a list item, keeping the number the model wrote ("3." starts at 3). */
    const openItem = (type: "ul" | "ol", text: string, num?: string) => {
      flushPara();
      closeItem();
      if (listType !== type) {
        flushList();
        const start = type === "ol" && num && Number(num) !== 1 ? ` start="${Number(num)}"` : "";
        html += `<${type}${start}>`;
        listType = type;
      }
      html += `<li>${inline(text)}`;
      itemOpen = true;
      itemTail = true;
      blankSince = false;
    };

    for (; li < lines.length; li++) {
      const line = lines[li];
      const t = line.trimEnd();
      if (!t.trim()) {
        flushPara();
        // A blank line ends the item's paragraph but not the list: the next
        // item, or an indented line belonging to this one, may follow it.
        if (listType) {
          flushItemPara();
          blankSince = true;
        }
        continue;
      }
      // Indented lines under a list item belong to it: a nested list or more
      // of its text (models indent the explanation under a numbered heading).
      if (listType && itemOpen && /^(?: {2,}|\t)/.test(t)) {
        const body = t.trim();
        const subUl = body.match(/^[-*•]\s+(.*)$/);
        const subOl = body.match(/^\d+[.)]\s+(.*)$/);
        if (subUl || subOl) {
          flushItemPara();
          const type = subUl ? "ul" : "ol";
          if (subType !== type) {
            flushSub();
            const num = subOl ? Number(body.match(/^\d+/)![0]) : 1;
            html += `<${type}${num !== 1 ? ` start="${num}"` : ""}>`;
            subType = type;
          }
          html += `<li>${inline((subUl ?? subOl)![1])}</li>`;
          itemTail = false;
        } else {
          continueItem(body);
        }
        blankSince = false;
        continue;
      }
      // An unindented list marker after a blank keeps going; anything else
      // unindented after a blank ends the list.
      if (listType && blankSince && !/^(?:[-*•]|\d+[.)])\s+/.test(t)) flushList();
      if (/^-{3,}$/.test(t.trim())) {
        flushPara();
        flushList();
        html += "<hr/>";
        continue;
      }
      // pipe table: current row + separator row (---)
      if (
        t.trim().startsWith("|") &&
        t.trim().endsWith("|") &&
        li + 1 < lines.length &&
        /^\|?[\s:|-]+\|[\s:|-]*\|?$/.test(lines[li + 1].trim()) &&
        /-{2,}/.test(lines[li + 1])
      ) {
        flushPara();
        flushList();
        const rows: string[][] = [];
        while (li < lines.length) {
          const r = lines[li].trim();
          if (!r.startsWith("|") || !r.endsWith("|")) break;
          rows.push(r.slice(1, -1).split("|").map((c) => c.trim()));
          li++;
        }
        li--; // outer loop re-increments
        const head = rows[0] ?? [];
        const body = rows.slice(2);
        html += '<div class="md-table"><table><thead><tr>';
        for (const c of head) html += `<th>${inline(c)}</th>`;
        html += "</tr></thead><tbody>";
        for (const r of body) {
          html += "<tr>";
          for (const c of r) html += `<td>${inline(c)}</td>`;
          html += "</tr>";
        }
        html += "</tbody></table></div>";
        continue;
      }
      const h = t.match(/^(#{1,6})\s+(.*?)(?:\s+#+)?$/);
      if (h) {
        flushPara();
        flushList();
        html += `<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`;
        continue;
      }
      const ul = t.match(/^[-*•]\s+(.*)$/);
      const ol = t.match(/^(\d+)[.)]\s+(.*)$/);
      if (ul) {
        openItem("ul", ul[1]);
        continue;
      }
      if (ol) {
        openItem("ol", ol[2], ol[1]);
        continue;
      }
      if (t.startsWith("&gt;")) {
        flushPara();
        flushList();
        html += `<blockquote>${inline(t.replace(/^&gt;\s?/, ""))}</blockquote>`;
        continue;
      }
      // Unindented text right under an item (no blank line) still belongs to it.
      if (listType && itemOpen && !blankSince) {
        continueItem(t.trim());
        continue;
      }
      flushList();
      para.push(t);
    }
    flushPara();
    flushList();
  });

  return restoreMath(html, rendered).replace(SVG_SLOT_RE, (_, n) => svgs[Number(n)] ?? "");
}
