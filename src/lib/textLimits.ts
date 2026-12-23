/**
 * How long the text people (and web pages, files and models) give things can
 * be. Fields stop at these as you type; db.ts holds titles to them whoever
 * writes them, so one runaway title can't bloat the library or stall Sync.
 * Nothing already saved is shortened until it's edited.
 */

/** Names typed by hand: notebooks, folders, chats, sources, Studio outputs. */
export const TITLE_MAX = 200;
/** The longest title stored: room for any file name, extension included. */
export const STORED_TITLE_MAX = 255;
/** A notebook's or folder's description. */
export const DESCRIPTION_MAX = 1000;
/** Instructions for something to be made (a report, a revision, a research paper). */
export const INSTRUCTIONS_MAX = 10_000;
/** "What went wrong?" when asking for a refund (the server keeps as much, refunds.ts WHY_MAX). */
export const REFUND_WHY_MAX = 1000;
/** A notebook's constitution. */
export const CONSTITUTION_MAX = 50_000;
/** Links added at once. */
export const LINKS_MAX = 100;
/**
 * Text of one source (~2,500 pages). Chat never sends a whole source, only the
 * relevant parts, so full books are stored and searchable end to end.
 */
export const MAX_SOURCE_CHARS = 5_000_000;
export const TRUNCATED_NOTE = "\n\n[Truncated — the file is too large to embed in full.]";

/** Cut to `max`, never through the middle of an emoji. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const high = text.charCodeAt(max - 1);
  return text.slice(0, high >= 0xd800 && high <= 0xdbff ? max - 1 : max);
}

/** A title as it's stored. */
export const clipTitle = (title: string): string => (title.length > STORED_TITLE_MAX ? `${cut(title, STORED_TITLE_MAX - 1).trimEnd()}…` : title);

/** A source's text as it's stored: whole, or cut with a note saying so. */
export const clipSource = (text: string): string =>
  text.length > MAX_SOURCE_CHARS + TRUNCATED_NOTE.length ? cut(text, MAX_SOURCE_CHARS) + TRUNCATED_NOTE : text;
