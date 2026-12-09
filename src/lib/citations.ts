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

export interface CiteTarget {
  page?: number;
  slide?: number;
  /** Seconds into a recording or video. */
  time?: number;
}

/** Seconds in a timestamp as transcripts write them: m:ss or h:mm:ss. */
export function clockToSeconds(t: string): number {
  const p = t.split(":").map(Number);
  return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** What follows a title: ", p. 412", " pp. 40–42", ", slide 7", ", 1:05:00", " at 12:30". */
const LOCATION = String.raw`(?:,?\s*(?:(?:p\.|pp\.|page|pages)\s*(\d+)|slides?\s*(\d+)|(?:at\s+)?(\d{1,2}:\d{2}(?::\d{2})?)))`;

function targetOf(m: RegExpExecArray, at: number): CiteTarget {
  if (m[at]) return { page: Number(m[at]) };
  if (m[at + 1]) return { slide: Number(m[at + 1]) };
  if (m[at + 2]) return { time: clockToSeconds(m[at + 2]) };
  return {};
}

/**
 * The same HTML with citations of `sources` wrapped in
 * <a class="cite" data-cite-source="id" data-cite-page/slide/time>. Text in
 * code, links and existing citations is left alone.
 */
export function linkCitations(html: string, sources: { id: string; title: string }[]): string {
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
  const walker = document.createTreeWalker(tpl.content, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement?.closest("code, pre, a, .cite") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  const nodes: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text);
  let changed = false;
  for (const node of nodes) {
    const text = node.data;
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    let last = 0;
    const out: (string | HTMLElement)[] = [];
    while ((m = re.exec(text))) {
      const form = byText.get(m[1].toLowerCase());
      const target = targetOf(m, 2);
      if (!form || (form.needsLocation && !target.page && !target.slide && target.time === undefined)) continue;
      out.push(text.slice(last, m.index));
      const a = document.createElement("a");
      a.className = "cite";
      a.textContent = m[0];
      a.dataset.citeSource = form.id;
      if (target.page) a.dataset.citePage = String(target.page);
      if (target.slide) a.dataset.citeSlide = String(target.slide);
      if (target.time !== undefined) a.dataset.citeTime = String(target.time);
      a.title = "Open this source here";
      out.push(a);
      last = m.index + m[0].length;
    }
    if (out.length === 0) continue;
    out.push(text.slice(last));
    node.replaceWith(...out);
    changed = true;
  }
  return changed ? tpl.innerHTML : html;
}

/** The target a clicked citation names (from its data- attributes). */
export function citeTargetOf(el: HTMLElement): { sourceId: string; target: CiteTarget } | null {
  const id = el.dataset.citeSource;
  if (!id) return null;
  const n = (v?: string) => (v ? Number(v) : undefined);
  return { sourceId: id, target: { page: n(el.dataset.citePage), slide: n(el.dataset.citeSlide), time: n(el.dataset.citeTime) } };
}
