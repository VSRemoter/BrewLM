/**
 * The quotes an empty chat shows, one picked at random each time a new chat
 * opens. Users edit the list in Settings → Appearance → New chat quotes, or
 * add one with `/quote add`. The list is stored as the `chatQuotes` setting
 * (synced like other settings); empty means "the built-in list", so people
 * who never edit theirs get any quotes a later release adds.
 */

export interface ChatQuote {
  text: string;
  /** May be empty: an unattributed quote shows no "— author" line. */
  author: string;
}

/** Most quotes one list holds. */
export const QUOTE_LIMIT = 50;
/** Longest quote, in characters: about four lines on the empty-chat screen. */
export const QUOTE_TEXT_MAX = 200;
/** Longest author line, in characters. */
export const QUOTE_AUTHOR_MAX = 60;

export const DEFAULT_QUOTES: readonly ChatQuote[] = [
  { text: "The mind is not a vessel to be filled, but a fire to be kindled.", author: "Plutarch" },
  { text: "Somewhere, something incredible is waiting to be known.", author: "Carl Sagan" },
  { text: "I am still learning.", author: "Michelangelo" },
  { text: "The important thing is not to stop questioning.", author: "Albert Einstein" },
  { text: "Real knowledge is to know the extent of one's ignorance.", author: "Confucius" },
  { text: "He who learns but does not think, is lost; he who thinks but does not learn is in great danger.", author: "Confucius" },
  { text: "Wonder is the beginning of wisdom.", author: "Socrates" },
  { text: "It is not that I'm so smart. But I stay with the questions much longer.", author: "Albert Einstein" },
  { text: "We are a way for the cosmos to know itself.", author: "Carl Sagan" },
  { text: "The more I learn, the more I realize how much I don't know.", author: "Albert Einstein (attributed)" },
];

/** Outer quote marks people paste or type: straight, curly, guillemets. */
const OUTER_QUOTES = /^["'“”‘’«»„]+|["'“”‘’«»„]+$/g;

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * A quote as it's stored: one line each, no wrapping quote marks (the screen
 * adds its own), no leading dash on the author, cut to the limits. Null when
 * there's no quote text left.
 */
export function cleanQuote(q: { text?: unknown; author?: unknown }): ChatQuote | null {
  const text = oneLine(typeof q.text === "string" ? q.text : "").replace(OUTER_QUOTES, "").trim().slice(0, QUOTE_TEXT_MAX).trim();
  if (!text) return null;
  const author = oneLine(typeof q.author === "string" ? q.author : "").replace(/^[-–—~]+\s*/, "").slice(0, QUOTE_AUTHOR_MAX).trim();
  return { text, author };
}

/** Same quote text, ignoring case, spacing and quote marks. */
export function sameQuoteText(a: string, b: string): boolean {
  const norm = (s: string) => oneLine(s).replace(OUTER_QUOTES, "").toLowerCase();
  return norm(a) === norm(b);
}

export function isDefaultQuotes(list: readonly ChatQuote[]): boolean {
  return (
    list.length === DEFAULT_QUOTES.length &&
    list.every((q, i) => q.text === DEFAULT_QUOTES[i].text && q.author === DEFAULT_QUOTES[i].author)
  );
}

/** Stored setting → the list. "" (never edited) or unreadable → the built-in quotes. */
export function parseQuotes(raw: string): ChatQuote[] {
  if (!raw) return DEFAULT_QUOTES.map((q) => ({ ...q }));
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return DEFAULT_QUOTES.map((q) => ({ ...q }));
  }
  if (!Array.isArray(parsed)) return DEFAULT_QUOTES.map((q) => ({ ...q }));
  const out: ChatQuote[] = [];
  for (const item of parsed) {
    if (out.length >= QUOTE_LIMIT) break;
    const q = item && typeof item === "object" ? cleanQuote(item as Record<string, unknown>) : null;
    if (q && !out.some((x) => sameQuoteText(x.text, q.text))) out.push(q);
  }
  return out;
}

/** The list → stored setting. The built-in list is stored as "" (see the top of this file). */
export function serializeQuotes(list: readonly ChatQuote[]): string {
  return isDefaultQuotes(list) ? "" : JSON.stringify(list.slice(0, QUOTE_LIMIT).map(({ text, author }) => ({ text, author })));
}

/** One quote at random, avoiding `previous` when there's another to show. */
export function pickQuote(list: readonly ChatQuote[], previous?: ChatQuote | null): ChatQuote | null {
  if (list.length === 0) return null;
  const pool = list.length > 1 && previous ? list.filter((q) => q.text !== previous.text) : list;
  return pool[Math.floor(Math.random() * pool.length)] ?? list[0];
}

export type AddQuoteResult = { ok: true; list: ChatQuote[]; quote: ChatQuote } | { ok: false; error: string };

/** Add a quote to the end of the list, or say why it can't be added. */
export function addQuote(list: readonly ChatQuote[], draft: { text: string; author: string }): AddQuoteResult {
  const quote = cleanQuote(draft);
  if (!quote) return { ok: false, error: "Write the quote first." };
  if (list.length >= QUOTE_LIMIT) return { ok: false, error: `Your list is full (${QUOTE_LIMIT} quotes). Remove one to add another.` };
  if (list.some((q) => sameQuoteText(q.text, quote.text))) return { ok: false, error: "That quote is already in your list." };
  return { ok: true, list: [...list, quote], quote };
}

/** Replace the quote at `index`, or say why the edit can't be saved. */
export function editQuote(list: readonly ChatQuote[], index: number, draft: { text: string; author: string }): AddQuoteResult {
  const quote = cleanQuote(draft);
  if (!quote) return { ok: false, error: "A quote can't be empty. Delete it instead." };
  if (list.some((q, i) => i !== index && sameQuoteText(q.text, quote.text))) return { ok: false, error: "That quote is already in your list." };
  return { ok: true, list: list.map((q, i) => (i === index ? quote : q)), quote };
}

/**
 * `/quote add` argument → a draft quote. Takes `"Quote" — Author`, `"Quote" - Author`,
 * `Quote — Author` or just the quote. A dash inside quote marks stays in the quote.
 */
export function parseQuoteArg(arg: string): { text: string; author: string } {
  const s = arg.trim();
  const quoted = /^(["“«„])(.+)(["”»])\s*(?:[-–—~]+\s*(.*))?$/s.exec(s);
  if (quoted) return { text: quoted[2], author: quoted[4] ?? "" };
  // Unquoted: the last spaced dash splits quote from author.
  const dash = /^(.*\S)\s+[-–—~]+\s+(\S.*)$/s.exec(s);
  if (dash) return { text: dash[1], author: dash[2] };
  return { text: s, author: "" };
}
