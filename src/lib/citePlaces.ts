/**
 * Which places (pages, slides, times) a source really has, so citations stay
 * true. Small local models copy whatever example the rules give ("p. 412")
 * onto sources with no pages at all; so the rules only ask for places the
 * notebook has, shown as placeholders with its own titles, and a place the
 * source can't have is taken off a study card or a reply's citation.
 */
import { resolveItem, type CiteTarget } from "./citations";
import type { DeckItem } from "./studyDeck";

/** No sample page here: small models copy it onto sources that have no pages. */
export const SOURCE_FIELD = `"source": "the source's title, with the page, slide or time only if the text is marked with one"`;
/** The same for sources with no such marks at all. */
export const SOURCE_FIELD_PLAIN = `"source": "the source's title"`;

export interface Places {
  page: boolean;
  slide: boolean;
  time: boolean;
}

/** Places the source's text mentions at all, its author's own "p. 45" included: only a place it can't have is doubted. */
export function placesIn(text: string): Places {
  return {
    page: /\[page \d|\b(?:pages?|pp?\.)\s*\d/i.test(text),
    slide: /\bslides?\s*\d/i.test(text),
    time: /\b\d{1,2}:\d{2}\b/.test(text),
  };
}

const seen = new Map<string, Places>();

/** placesIn, kept per source until its text changes (a big library isn't rescanned each time the list reloads). */
export function placesOfSource(id: string, text: string): Places {
  const key = `${id}:${text.length}`;
  let p = seen.get(key);
  if (!p) {
    if (seen.size > 2000) seen.clear();
    seen.set(key, (p = placesIn(text)));
  }
  return p;
}

/** The citation's place when the source can have one like it, else none (a named heading stays). */
export function truePlace(target: CiteTarget, places?: Places): CiteTarget {
  if (!places) return target;
  if (target.page !== undefined && !places.page) return {};
  if (target.slide !== undefined && !places.slide) return {};
  if (target.time !== undefined && !places.time) return {};
  return target;
}

/** The markers BrewLM puts in a source's text: [Page 3], [Slide 4], [12:30]. */
const MARKS = { page: /\[Page \d+\]/, slide: /\[Slide \d+\]/, time: /\[\d{1,2}:\d{2}(?::\d{2})?\]/ };

/** Whether any of these sources is marked with pages, slides or times. */
export const isMarked = (sources: { text: string }[]): boolean => sources.some((s) => Object.values(MARKS).some((re) => re.test(s.text)));

const quoteTitle = (t: string) => t.trim().replace(/\s+/g, " ").slice(0, 120);

/**
 * The chat rule on citing, for these sources: how to write one, with a page,
 * slide or time only when some source is marked with them. The same for every
 * message while the sources stay the same (it sits in the cached prefix).
 */
export function citeRule(sources: { title: string; text: string }[]): string {
  const having = (re: RegExp) => sources.find((s) => re.test(s.text));
  const page = having(MARKS.page);
  const slide = having(MARKS.slide);
  const time = having(MARKS.time);
  if (sources.length === 0) return "Cite sources in parentheses by title. One citation per claim, right after it.";
  const first = quoteTitle(sources[0].title) || "title";
  const base = `Cite sources in parentheses by title, e.g. (Source: ${first}). One citation per claim, right after it.`;
  const marked = [
    page && `the page from the nearest [Page N] or [p. N] marker above it (Source: ${quoteTitle(page.title)}, p. N)`,
    slide && `the slide from the nearest [Slide N] marker (Source: ${quoteTitle(slide.title)}, slide N)`,
    time && `the time from the nearest [m:ss] marker (Source: ${quoteTitle(time.title)}, m:ss)`,
  ].filter(Boolean);
  return marked.length
    ? `${base} Where the passage shows one, add ${marked.join("; or ")}. Otherwise add the chapter or heading, or cite the title alone. Never guess a page, slide or time.`
    : `${base} These sources aren't marked with page numbers, so cite the title alone, or the title and a heading from the text. Never add a page the text doesn't show.`;
}

/** "(Source: …)" in a card's own text. */
const INLINE = /\s*\(\s*sources?\s*:\s*((?:[^()]|\([^()]*\))+)\)/gi;

/**
 * Study cards with citations that can be true: a page, slide or time the
 * source doesn't have is dropped, and a source that isn't in the notebook is
 * named as the only one there is, or left out.
 */
export function trueSources(items: DeckItem[], sources: { title: string; text: string }[]): DeckItem[] {
  if (sources.length === 0) return items;
  const known = sources.map((s, i) => ({ id: String(i), title: s.title, places: placesIn(s.text) }));
  /** The citation as it should read; null when it names nothing real. */
  const fix = (cited: string): string | null => {
    const parts = cited.split(/\s*;\s*/).filter(Boolean).map((part) => {
      const r = resolveItem(part, known);
      if (!r) {
        if (known.length === 1) return known[0].title;
        // A title written some other way: kept, unless its place is one no source has.
        const named = /\b(?:pages?|pp?\.)\s*\d/i.test(part) ? "page" : /\bslides?\s*\d/i.test(part) ? "slide" : /\b\d{1,2}:\d{2}\b/.test(part) ? "time" : null;
        return named && !known.some((k) => k.places[named]) ? null : part;
      }
      const s = known[Number(r.id)];
      const hadPlace = r.target.page !== undefined || r.target.slide !== undefined || r.target.time !== undefined;
      return hadPlace && Object.keys(truePlace(r.target, s.places)).length === 0 ? s.title : part;
    });
    const kept = [...new Set(parts.filter((p): p is string => !!p))];
    return kept.length ? kept.join("; ") : null;
  };
  /** Card text: a citation that doesn't hold is taken out (the card shows its source underneath). */
  const clean = (t: string) => t.replace(INLINE, (whole, cited: string) => (fix(cited) === cited.split(/\s*;\s*/).filter(Boolean).join("; ") ? whole : "")).trim() || t;
  return items.map((it) => {
    const { source, ...rest } = it;
    const real = source ? fix(source) : null;
    const out = { ...rest, ...(real ? { source: real } : {}) } as DeckItem;
    if ("back" in out) out.back = clean(out.back);
    else if (out.explanation) out.explanation = clean(out.explanation);
    return out;
  });
}
