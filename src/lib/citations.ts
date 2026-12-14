/**
 * Citations in a reply, made clickable: "(Source: Robbins.pdf, p. 412)" opens
 * that source at page 412; "(Lecture 3.m4a, 1:05:00)" opens the recording and
 * plays it from there. The model is asked to cite with a page, slide or time
 * when its excerpt shows one (ChatPanel's rules); this finds them.
 *
 * A source's full title is linked wherever it appears; its title without the
 * extension only when a page, slide or time follows it (a bare word like
 * "Notes" in a sentence is left alone).
 */

import { truePlace, type Places } from "./citePlaces";

export interface CiteTarget {
  page?: number;
  slide?: number;
  /** Seconds into a recording or video. */
  time?: number;
  /** A chapter or heading the citation names instead ("Introduction", "Chapter 3"). */
  section?: string;
  /** The reply's words the citation backs (citeClaim), to find and highlight the passage. */
  quote?: string;
  /** Opened from a ⌘K search for these words (the viewer says so instead of "the reply cites"). */
  search?: string;
}

/** A source a reply may cite; `places` (citePlaces.ts) drops a page, slide or time it can't have. */
type Citable = { id: string; title: string; places?: Places };

/** Seconds in a timestamp as transcripts write them: m:ss or h:mm:ss. */
export function clockToSeconds(t: string): number {
  const p = t.split(":").map(Number);
  return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * What follows a title: ", p. 412", " pp. 40–42", ", slide 7", ", 1:05:00",
 * " at 12:30", or the source's own markers: " [Page 317]", " [Slide 14]", " [42:15]".
 */
const LOCATION = String.raw`(?:,?\s*(?:(?:p\.|pp\.|page|pages)\s*(\d+)|slides?\s*(\d+)|(?:at\s+)?(\d{1,2}:\d{2}(?::\d{2})?)|\[(?:page\s+(\d+)|slide\s+(\d+)|(\d{1,2}:\d{2}(?::\d{2})?))\]))`;

function targetOf(m: RegExpExecArray, at: number): CiteTarget {
  const page = m[at] ?? m[at + 3];
  const slide = m[at + 1] ?? m[at + 4];
  const time = m[at + 2] ?? m[at + 5];
  if (page) return { page: Number(page) };
  if (slide) return { slide: Number(slide) };
  if (time) return { time: clockToSeconds(time) };
  return {};
}

/** "1:05:00" from seconds. */
function clock(t: number): string {
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = String(Math.floor(t % 60)).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

/** A pill's short label: "Week 4 lecture · p. 12". */
export function pillLabel(title: string, target: CiteTarget): string {
  let name = title.trim().replace(/\.[a-z0-9]{2,4}$/i, "");
  if (name.length > 34) name = `${name.slice(0, 32).trimEnd()}…`;
  const where = placeLabel(target);
  return where ? `${name} · ${where}` : name;
}

/** The place alone: "p. 12", "Slide 4", "1:05:00", or "". */
export function placeLabel(target: CiteTarget): string {
  return target.page !== undefined
    ? `p. ${target.page}`
    : target.slide !== undefined
      ? `Slide ${target.slide}`
      : target.time !== undefined
        ? clock(target.time)
        : "";
}

/** Inline icon in a pill: a page, or a clock for a moment in a recording. */
const ICON_PAGE =
  '<svg class="cite-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M8 13h8M8 17h5"/></svg>';
const ICON_TIME =
  '<svg class="cite-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>';

/** Text between grouped citations: "; ", ", ", " and ". */
const BETWEEN = /^\s*(?:[;,]|and|&)\s*(?:and\s+)?$|^\s+and\s+$/i;
/** Opens a parenthetical that holds only citations: "(", "(Source: ", "(Sources: ", "(see ". */
const OPENS = /\((?:\s*(?:sources?|see|cf\.)\s*:?\s*)?$/i;

/**
 * The same HTML with citations of `sources` wrapped in
 * <a class="cite" data-cite-source="id" data-cite-page/slide/time>. Text in
 * code, links and existing citations is left alone.
 */
export function linkCitations(html: string, sources: Citable[]): string {
  const named = sources.filter((s) => s.title.trim().length >= 3);
  if (named.length === 0 || typeof document === "undefined") return html;
  // Longest first, so "Lecture 12.pdf" wins over "Lecture 1".
  const forms: { text: string; id: string; needsLocation: boolean }[] = [];
  for (const s of named) {
    forms.push({ text: s.title.trim(), id: s.id, needsLocation: false });
    const stem = s.title.trim().replace(/\.[a-z0-9]{2,4}$/i, "");
    if (stem !== s.title.trim() && stem.length >= 3) forms.push({ text: stem, id: s.id, needsLocation: true });
  }
  forms.sort((a, b) => b.text.length - a.text.length);
  const byText = new Map(forms.map((f) => [f.text.toLowerCase(), f]));
  const re = new RegExp(`(${forms.map((f) => escape(f.text)).join("|")})${LOCATION}?`, "gi");

  const tpl = document.createElement("template");
  tpl.innerHTML = html;
  let changed = linkSourceParens(tpl.content, named);
  const walker = document.createTreeWalker(tpl.content, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement?.closest("code, pre, a, .cite") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  const nodes: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text);
  const titleOf = new Map(named.map((s) => [s.id, s.title]));
  const placesOf = new Map(named.map((s) => [s.id, s.places]));
  for (const node of nodes) {
    const text = node.data;
    re.lastIndex = 0;
    const found: { start: number; end: number; id: string; target: CiteTarget; text: string }[] = [];
    for (let m = re.exec(text); m; m = re.exec(text)) {
      const form = byText.get(m[1].toLowerCase());
      const target = targetOf(m, 2);
      if (!form || (form.needsLocation && !target.page && !target.slide && target.time === undefined)) continue;
      const real = truePlace(target, placesOf.get(form.id));
      found.push({ start: m.index, end: m.index + m[0].length, id: form.id, target: real, text: real === target ? m[0] : m[1] });
    }
    if (found.length === 0) continue;

    const pill = (f: (typeof found)[number], compact: boolean) =>
      makePill(f.id, f.target, compact ? pillLabel(titleOf.get(f.id) ?? f.text, f.target) : f.text, f.text);

    const out: (string | HTMLElement)[] = [];
    let last = 0;
    for (let i = 0; i < found.length; i++) {
      // "(Source: A.pdf, p. 3; B.pdf, p. 9)": the whole parenthetical becomes pills.
      const before = text.slice(last, found[i].start);
      const open = OPENS.exec(before);
      let j = i;
      while (j + 1 < found.length && BETWEEN.test(text.slice(found[j].end, found[j + 1].start))) j++;
      const close = /^\s*\)/.exec(text.slice(found[j].end));
      if (open && close) {
        out.push(before.slice(0, open.index).replace(/\s+$/, " "));
        for (let k = i; k <= j; k++) {
          if (k > i) out.push(" ");
          out.push(pill(found[k], true));
        }
        last = found[j].end + close[0].length;
        i = j;
        continue;
      }
      out.push(before, pill(found[i], false));
      last = found[i].end;
    }
    out.push(text.slice(last));
    node.replaceWith(...out.filter((x) => x !== ""));
    changed = true;
  }
  return changed ? tpl.innerHTML : html;
}

/**
 * The reply's words a clicked citation backs: the sentence or two before it
 * in its paragraph, list item or table row (other citations left out); when
 * the citation opens its paragraph, the words after it.
 */
export function citeClaim(a: HTMLElement): string {
  const block = a.closest("p, li, td, th, blockquote, h1, h2, h3, h4, h5, h6, dd, dt") ?? a.parentElement;
  if (!block) return "";
  const textOf = (r: Range) => {
    const frag = r.cloneContents();
    frag.querySelectorAll(".cite, ul, ol").forEach((el) => el.remove());
    return (frag.textContent ?? "").replace(/\s+/g, " ").trim();
  };
  const r = document.createRange();
  r.setStart(block, 0);
  r.setEndBefore(a);
  const before = textOf(r).replace(/[\s(\[–—:-]+$/, "");
  const sentences = before.split(/(?<=[.!?])\s+(?=[A-Z0-9"“(])/);
  let claim = sentences.pop() ?? "";
  if (claim.length < 60 && sentences.length) claim = `${sentences.pop()} ${claim}`;
  if (claim.length >= 25) return claim.slice(-600);
  // Nothing much before it: what follows, or (a "Source" table cell) its row.
  const after = document.createRange();
  after.setStartAfter(a);
  after.setEnd(block, block.childNodes.length);
  const rest = textOf(after);
  if (rest.length >= 25) return `${claim} ${rest}`.trim().slice(0, 600);
  const row = a.closest("tr");
  if (row) {
    const all = document.createRange();
    all.selectNodeContents(row);
    return textOf(all).slice(0, 600);
  }
  return `${claim} ${rest}`.trim();
}

/** A citation pill: <a class="cite" data-cite-…>icon label</a>. */
function makePill(id: string, target: CiteTarget, label: string, cited: string): HTMLElement {
  const a = document.createElement("a");
  a.className = "cite";
  a.innerHTML = target.time !== undefined ? ICON_TIME : ICON_PAGE;
  const span = document.createElement("span");
  span.textContent = label;
  a.append(span);
  a.dataset.citeSource = id;
  if (target.page) a.dataset.citePage = String(target.page);
  if (target.slide) a.dataset.citeSlide = String(target.slide);
  if (target.time !== undefined) a.dataset.citeTime = String(target.time);
  if (target.section) a.dataset.citeSection = target.section;
  a.title = `${cited.trim()} — open the cited passage`;
  return a;
}

/** Lower-case words only: "Modern Poker Theory_ Building…" → "modern poker theory building…". */
const norm = (t: string) =>
  t
    .toLowerCase()
    .replace(/\.[a-z0-9]{2,4}$/i, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/** A source's names a reply may use: its title, without the extension, and its short name ("Modern Poker Theory"). */
function namesOf(title: string): string[] {
  const t = title.trim();
  const short = t.split(/\s+--\s+|\s+[-–—|]\s+|[_:(\[]/)[0];
  return [...new Set([t, short].map(norm).filter((n) => n.length >= 4))];
}

/** "p. 12" / "slide 3" / "1:05:00" / "[Page 3]" alone, or null. */
function placeOf(rest: string): CiteTarget | null {
  const m = new RegExp(`^${LOCATION}$`, "i").exec(` ${rest}`);
  if (!m) return null;
  const t = targetOf(m, 1);
  return t.page || t.slide || t.time !== undefined ? t : null;
}

/** Which source a "(Source: …)" item names, and the place after the name. */
export function resolveItem(item: string, sources: Citable[]): { id: string; name: string; target: CiteTarget } | null {
  const titleOf = new Map(sources.map((s) => [s.id, s.title]));
  const text = item.trim().replace(/^["“'‘*_]+|["”'’*_.]+$/g, "");
  const n = norm(text);
  if (!n) return null;
  let best: { id: string; len: number; exact: boolean } | null = null;
  let ties = 0;
  for (const s of sources) {
    for (const name of namesOf(s.title)) {
      // The item starts with one of the source's names.
      if ((n === name || n.startsWith(`${name} `)) && (!best || name.length > best.len)) {
        best = { id: s.id, len: name.length, exact: true };
        ties = 0;
      } else if (best && best.exact && name.length === best.len && best.id !== s.id && (n === name || n.startsWith(`${name} `))) ties++;
    }
  }
  // Or the name before the first comma starts the source's title (a shortened title).
  if (!best) {
    const head = norm(text.split(",")[0]);
    if (head.length >= 8 && head.includes(" ")) {
      const hits = sources.filter((s) => `${norm(s.title)} `.startsWith(`${head} `));
      if (hits.length === 1) best = { id: hits[0].id, len: head.length, exact: false };
    }
  }
  if (!best || ties) return null;
  // What follows the name in the original text: the words of the name, then ", Introduction" etc.
  const words = norm(text).slice(0, best.len).split(" ").length;
  const re = new RegExp(String.raw`^(?:[^\p{L}\p{N}]*[\p{L}\p{N}]+){${words}}`, "u");
  const lead = re.exec(text)?.[0] ?? text;
  let rest = text.slice(lead.length).replace(/^[)\]"”']*/, "").replace(/^\.[a-z0-9]{2,4}\b/i, "").trim();
  // Cited by its whole title: the title itself (tidy); by a short one: as written.
  const title = titleOf.get(best.id) ?? "";
  const name = best.len === norm(title).length ? title.replace(/\.[a-z0-9]{2,4}$/i, "") : lead.replace(/^[^\p{L}\p{N}]+/u, "").trim();
  rest = rest.replace(/^[,:–—-]\s*/, "").trim();
  if (!rest) return { id: best.id, name, target: {} };
  const place = placeOf(rest);
  if (place) return { id: best.id, name, target: place };
  const section = rest.replace(/^["“'‘]+|["”'’]+$/g, "").replace(/^(?:chapter|section|ch\.)\s*(?=\d)/i, (m) => (/^ch\./i.test(m) ? "Chapter " : m)).trim();
  return section && section.length <= 120 ? { id: best.id, name, target: { section } } : { id: best.id, name, target: {} };
}

/**
 * "(Source: Modern Poker Theory, Introduction)" and "(Sources: A; B, p. 3)":
 * each item naming a source, even by a shortened title, becomes a pill. The
 * whole parenthetical is replaced only when every item resolves.
 */
function linkSourceParens(root: DocumentFragment, sources: Citable[]): boolean {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement?.closest("code, pre, a, .cite") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  const nodes: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text);
  const re = /\(\s*sources?\s*:\s*((?:[^()]|\([^()]*\))+)\)/gi;
  let changed = false;
  for (const node of nodes) {
    const text = node.data;
    const out: (string | HTMLElement)[] = [];
    let last = 0;
    for (const m of text.matchAll(re)) {
      const items = m[1].split(/\s*;\s*/).filter(Boolean);
      const resolved = items.map((it) => {
        const r = resolveItem(it, sources);
        if (!r) return null;
        const target = truePlace(r.target, sources.find((s) => s.id === r.id)?.places);
        return { ...r, target, cited: target === r.target ? it : r.name };
      });
      if (resolved.some((r) => !r)) continue;
      out.push(text.slice(last, m.index).replace(/\s+$/, " "));
      resolved.forEach((r, k) => {
        if (k) out.push(" ");
        const where = r!.target.section ? `${r!.name} · ${r!.target.section}` : pillLabel(r!.name, r!.target);
        const label = where.length > 60 ? `${where.slice(0, 58).trimEnd()}…` : where;
        out.push(makePill(r!.id, r!.target, label, r!.cited));
      });
      last = (m.index ?? 0) + m[0].length;
    }
    if (out.length === 0) continue;
    out.push(text.slice(last));
    node.replaceWith(...out.filter((x) => x !== ""));
    changed = true;
  }
  return changed;
}

/** The target a clicked citation names (from its data- attributes). */
export function citeTargetOf(el: HTMLElement): { sourceId: string; target: CiteTarget } | null {
  const id = el.dataset.citeSource;
  if (!id) return null;
  const n = (v?: string) => (v ? Number(v) : undefined);
  const target: CiteTarget = { page: n(el.dataset.citePage), slide: n(el.dataset.citeSlide), time: n(el.dataset.citeTime) };
  if (el.dataset.citeSection) target.section = el.dataset.citeSection;
  const quote = citeClaim(el);
  if (quote) target.quote = quote;
  return { sourceId: id, target };
}
