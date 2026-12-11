/**
 * ⌘K library search: finds a word across every notebook's sources (titles and
 * passages), chats and Studio outputs, so "that term from last semester" lands
 * on the page, message or output where it was.
 *
 * Plain multi-word LIKE queries on the local database (every word must match),
 * text columns only: stored files (data URLs, `brewblob:` refs) are never
 * scanned. Notebooks in the Trash are left out.
 */
import { getDb } from "./db";
import { clockToSeconds, placeLabel, type CiteTarget } from "./citations";
import type { ArtifactKind, SourceType } from "./types";

/* ------------------------------- pure helpers ------------------------------- */

/** Search starts at this many typed characters; fewer stays the notebook list. */
export const MIN_SEARCH_CHARS = 3;

/** The query's words, lowercased, without repeats (at most 6). */
export function searchWords(q: string): string[] {
  return [...new Set(q.toLowerCase().split(/\s+/).filter(Boolean))].slice(0, 6);
}

/** A LIKE pattern that matches `w` anywhere, with `%`, `_` and `\` taken literally (ESCAPE '\'). */
export function likePattern(w: string): string {
  return `%${w.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

export interface SnipPart {
  text: string;
  /** One of the searched words: shown bold. */
  hit: boolean;
}

const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `text` split into runs, the searched words marked (case ignored, longest word first). */
export function highlightParts(text: string, words: string[]): SnipPart[] {
  const ws = words.filter(Boolean).sort((a, b) => b.length - a.length);
  if (!ws.length || !text) return text ? [{ text, hit: false }] : [];
  const re = new RegExp(`(${ws.map(reEscape).join("|")})`, "gi");
  const out: SnipPart[] = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    const at = m.index ?? 0;
    if (at > last) out.push({ text: text.slice(last, at), hit: false });
    out.push({ text: m[0], hit: true });
    last = at + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last), hit: false });
  return out;
}

/** Markdown and markers out of a passage, so it reads as a line of text. */
export function plainText(s: string): string {
  return s
    .replace(/\[(?:Page|Slide) \d+\]/g, " ")
    .replace(/^\[(?:\d+:)?\d{1,2}:\d{2}\]\s*/gm, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/(\*\*|__|`+|^#{1,6}\s|^>\s?|^\s*[-*+]\s)/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Where the snippet's match is: the longest word's first occurrence (case ignored), else -1. */
export function matchAt(text: string, words: string[]): number {
  const lower = text.toLowerCase();
  const byLength = [...words].sort((a, b) => b.length - a.length);
  for (const w of byLength) {
    const i = lower.indexOf(w);
    if (i >= 0) return i;
  }
  return -1;
}

/**
 * One line around the match: a little before it, more after, cut at word
 * breaks, "…" where it was cut. `at` is where the match is in `text`.
 */
export function snippetAround(text: string, words: string[], width = 150): { parts: SnipPart[]; at: number } | null {
  const at = matchAt(text, words);
  if (at < 0) return null;
  const before = Math.round(width * 0.25);
  let from = Math.max(0, at - before);
  let to = Math.min(text.length, from + width);
  if (from > 0) {
    const sp = text.lastIndexOf(" ", from + 1);
    from = sp > at - before - 20 && sp < at ? sp + 1 : from;
  }
  if (to < text.length) {
    const sp = text.indexOf(" ", to - 1);
    to = sp > 0 && sp - to < 20 ? sp : to;
  }
  const body = plainText(text.slice(from, to));
  if (!body) return null;
  const shown = `${from > 0 ? "…" : ""}${body}${to < text.length ? "…" : ""}`;
  return { parts: highlightParts(shown, words), at };
}

/**
 * The page, slide or recording time at `at` in a source's text: its last
 * `[Page N]` / `[Slide N]` marker or line-start `[m:ss]` timestamp before it.
 */
export function placeBefore(text: string, at: number): CiteTarget {
  const head = text.slice(0, at);
  let best: { pos: number; t: CiteTarget } | null = null;
  for (const m of head.matchAll(/\[(Page|Slide) (\d+)\]|^\[((?:\d+:)?\d{1,2}:\d{2})\]/gm)) {
    const t: CiteTarget = m[3] ? { time: clockToSeconds(m[3]) } : m[1] === "Page" ? { page: Number(m[2]) } : { slide: Number(m[2]) };
    best = { pos: m.index ?? 0, t };
  }
  return best?.t ?? {};
}

/**
 * At most `perKey` items per key (in order), then at most `max` in all; items
 * whose `same` text repeats one already kept are dropped (overlapping chunks
 * find the same passage twice).
 */
export function capPerKey<T>(items: T[], key: (t: T) => string, perKey: number, max: number, same?: (t: T) => string): T[] {
  const count = new Map<string, number>();
  const seen = new Set<string>();
  const out: T[] = [];
  for (const it of items) {
    if (out.length >= max) break;
    const k = key(it);
    const n = count.get(k) ?? 0;
    if (n >= perKey) continue;
    if (same) {
      const s = `${k}\u0000${same(it)}`;
      if (seen.has(s)) continue;
      seen.add(s);
    }
    count.set(k, n + 1);
    out.push(it);
  }
  return out;
}

/** A Studio output's readable text: the strings in its JSON (not ids, colors or files), or its text. */
export function artifactText(data: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return plainText(data);
  }
  const out: string[] = [];
  const skipKey = /^(id|ids|audio|color|colour|kind|type|mime|url|src|image|icon|usage|model|provider|created_at|updated_at)$/i;
  const walk = (v: unknown, key = "") => {
    if (out.length > 4000) return;
    if (typeof v === "string") {
      if (skipKey.test(key) || /^(data:|brewblob:|https?:\/\/|#[0-9a-f]{3,8}$)/i.test(v)) return;
      const t = plainText(v);
      if (t) out.push(t);
    } else if (Array.isArray(v)) v.forEach((x) => walk(x, key));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, k);
  };
  walk(parsed);
  return out.join(" · ");
}

/** Every word somewhere in `text` (case ignored). */
export function hasAll(text: string, words: string[]): boolean {
  const lower = text.toLowerCase();
  return words.every((w) => lower.includes(w));
}

/* --------------------------------- results --------------------------------- */

export interface SourceHit {
  kind: "source";
  key: string;
  notebookId: string;
  notebookTitle: string;
  sourceId: string;
  title: string;
  sourceType: SourceType;
  /** A passage's line, matched words marked; absent for a title match. */
  snippet?: SnipPart[];
  /** "p. 412", "Slide 7", "12:30", or "". */
  where: string;
  /** Opens the source viewer here (absent: open it at the start). */
  target?: CiteTarget;
}

export interface ChatHit {
  kind: "chat";
  key: string;
  notebookId: string;
  notebookTitle: string;
  chatId: string;
  chatTitle: string;
  /** The matched message (absent for a chat-title match). */
  messageId?: string;
  role?: "user" | "assistant";
  snippet?: SnipPart[];
}

export interface StudioHit {
  kind: "studio";
  key: string;
  notebookId: string;
  notebookTitle: string;
  artifactId: string;
  title: string;
  artifactKind: ArtifactKind;
  snippet?: SnipPart[];
}

export type LibraryHit = SourceHit | ChatHit | StudioHit;

export interface LibraryResults {
  sources: SourceHit[];
  chats: ChatHit[];
  studio: StudioHit[];
}

/** Hits kept per section (the "All" view shows the first few). */
export const SECTION_MAX = 25;
/** Passages kept per source, so one textbook can't fill the list. */
const PER_SOURCE = 2;
/** Matched messages kept per chat. */
const PER_CHAT = 2;
/** Text fetched around a match (each side), to cut the snippet from. */
const WINDOW = 400;

/* --------------------------------- queries --------------------------------- */

/** `col LIKE $n ESCAPE '\'` for every word, numbered from `first`. */
function allLike(col: string, n: number, first: number): string {
  return Array.from({ length: n }, (_, i) => `${col} LIKE $${first + i} ESCAPE '\\'`).join(" AND ");
}

/** substr of `col` around the first occurrence of $p (lowercased), and where it starts. */
function around(col: string, p: number): string {
  return `substr(${col}, max(1, instr(lower(${col}), $${p}) - ${WINDOW}), ${WINDOW * 2 + 200}) AS around,
    max(0, instr(lower(${col}), $${p}) - 1 - ${WINDOW}) AS around_from`;
}

type Row = Record<string, unknown>;

/** Search every notebook's sources, chats and Studio outputs. Empty for under 3 characters. */
export async function searchLibrary(query: string): Promise<LibraryResults> {
  const empty: LibraryResults = { sources: [], chats: [], studio: [] };
  if (query.trim().length < MIN_SEARCH_CHARS) return empty;
  const words = searchWords(query);
  if (!words.length) return empty;
  const d = await getDb();
  const pats = words.map(likePattern);
  const n = pats.length;
  /** The longest word: the snippet is cut around it. */
  const anchor = [...words].sort((a, b) => b.length - a.length)[0];
  const live = "n.trashed_at = 0";

  const [srcTitles, chunks, srcTexts, chatTitles, msgs, artTitles, artBodies] = await Promise.all([
    d.select<Row[]>(
      `SELECT s.id, s.notebook_id, s.title, s.type, n.title AS nb_title
       FROM sources s JOIN notebooks n ON n.id = s.notebook_id
       WHERE ${live} AND ${allLike("s.title", n, 1)}
       ORDER BY n.updated_at DESC, s.created_at DESC LIMIT ${SECTION_MAX}`,
      pats
    ),
    // Passages: the first two matching chunks of each source.
    d.select<Row[]>(
      `SELECT * FROM (
         SELECT c.source_id, c.notebook_id, c.page, c.text, s.title, s.type, n.title AS nb_title, n.updated_at AS nb_at, c.seq,
           ROW_NUMBER() OVER (PARTITION BY c.source_id ORDER BY c.seq) AS rn
         FROM source_chunks c
         JOIN sources s ON s.id = c.source_id
         JOIN notebooks n ON n.id = c.notebook_id
         WHERE ${live} AND ${allLike("c.text", n, 1)}
       ) WHERE rn <= 3 ORDER BY nb_at DESC, source_id, seq LIMIT 120`,
      pats
    ),
    // Transcripts and descriptions (media sources' text), and text sources not indexed yet.
    d.select<Row[]>(
      `SELECT s.id, s.notebook_id, s.title, s.type, n.title AS nb_title, ${around("b.body", n + 1)}
       FROM (SELECT id, CASE WHEN text != '' THEN text ELSE content END AS body FROM sources
             WHERE text != '' OR (content NOT LIKE 'data:%' AND content NOT LIKE 'brewblob:%'
               AND NOT EXISTS (SELECT 1 FROM source_chunks k WHERE k.source_id = sources.id))) b
       JOIN sources s ON s.id = b.id JOIN notebooks n ON n.id = s.notebook_id
       WHERE ${live} AND ${allLike("b.body", n, 1)}
       ORDER BY n.updated_at DESC LIMIT ${SECTION_MAX}`,
      [...pats, anchor]
    ),
    d.select<Row[]>(
      `SELECT ch.id, ch.notebook_id, ch.title, n.title AS nb_title
       FROM chats ch JOIN notebooks n ON n.id = ch.notebook_id
       WHERE ${live} AND ${allLike("ch.title", n, 1)}
       ORDER BY ch.updated_at DESC LIMIT ${SECTION_MAX}`,
      pats
    ),
    d.select<Row[]>(
      `SELECT * FROM (
         SELECT m.id, m.chat_id, m.role, m.notebook_id, ch.title AS chat_title, n.title AS nb_title, m.created_at,
           ${around("m.content", n + 1)},
           ROW_NUMBER() OVER (PARTITION BY m.chat_id ORDER BY m.created_at DESC) AS rn
         FROM messages m
         JOIN chats ch ON ch.id = m.chat_id
         JOIN notebooks n ON n.id = m.notebook_id
         WHERE ${live} AND ${allLike("m.content", n, 1)}
       ) WHERE rn <= ${PER_CHAT} ORDER BY created_at DESC LIMIT 60`,
      [...pats, anchor]
    ),
    d.select<Row[]>(
      `SELECT a.id, a.notebook_id, a.kind, a.title, n.title AS nb_title
       FROM artifacts a JOIN notebooks n ON n.id = a.notebook_id
       WHERE ${live} AND a.kind != 'drawing' AND ${allLike("a.title", n, 1)}
       ORDER BY a.created_at DESC LIMIT ${SECTION_MAX}`,
      pats
    ),
    // Outputs' contents: whole (their text is JSON), capped; checked word by word below.
    d.select<Row[]>(
      `SELECT a.id, a.notebook_id, a.kind, a.title, n.title AS nb_title, substr(a.data, 1, 400000) AS data
       FROM artifacts a JOIN notebooks n ON n.id = a.notebook_id
       WHERE ${live} AND a.kind != 'drawing' AND a.data NOT LIKE 'data:%' AND ${allLike("a.data", n, 1)}
       ORDER BY a.created_at DESC LIMIT 30`,
      pats
    ),
  ]);

  const s = (v: unknown) => (typeof v === "string" ? v : "");

  /* Sources: title matches first, then passages. */
  const sourceHits: SourceHit[] = [];
  for (const r of srcTitles) {
    sourceHits.push({
      kind: "source",
      key: `st:${s(r.id)}`,
      notebookId: s(r.notebook_id),
      notebookTitle: s(r.nb_title),
      sourceId: s(r.id),
      title: s(r.title),
      sourceType: s(r.type) as SourceType,
      where: "",
    });
  }
  const passage = (r: Row, id: string, text: string, page: number | null, keyTail: string) => {
    const snip = snippetAround(text, words);
    if (!snip) return;
    const at = placeBefore(text, snip.at);
    const place: CiteTarget = at.page !== undefined || at.slide !== undefined || at.time !== undefined ? at : page != null ? { page } : {};
    const quote = text.slice(Math.max(0, snip.at - 120), snip.at + 200);
    sourceHits.push({
      kind: "source",
      key: `sp:${id}:${keyTail}`,
      notebookId: s(r.notebook_id),
      notebookTitle: s(r.nb_title),
      sourceId: id,
      title: s(r.title),
      sourceType: s(r.type) as SourceType,
      snippet: snip.parts,
      where: placeLabel(place),
      target: { ...place, quote: plainText(quote), search: words.join(" ") },
    });
  };
  for (const r of chunks) passage(r, s(r.source_id), s(r.text), typeof r.page === "number" ? r.page : null, String(r.seq));
  for (const r of srcTexts) passage(r, s(r.id), s(r.around), null, `t${r.around_from}`);
  const snipKey = (h: SourceHit) => (h.snippet ? h.snippet.map((p) => p.text).join("") : "");
  const sources = capPerKey(sourceHits, (h) => h.sourceId, PER_SOURCE, SECTION_MAX, snipKey);

  /* Chats: title matches, then messages (newest first). */
  const chatHits: ChatHit[] = chatTitles.map((r) => ({
    kind: "chat",
    key: `ct:${s(r.id)}`,
    notebookId: s(r.notebook_id),
    notebookTitle: s(r.nb_title),
    chatId: s(r.id),
    chatTitle: s(r.title),
  }));
  for (const r of msgs) {
    const snip = snippetAround(s(r.around), words);
    if (!snip) continue;
    chatHits.push({
      kind: "chat",
      key: `cm:${s(r.id)}`,
      notebookId: s(r.notebook_id),
      notebookTitle: s(r.nb_title),
      chatId: s(r.chat_id),
      chatTitle: s(r.chat_title),
      messageId: s(r.id),
      role: s(r.role) === "user" ? "user" : "assistant",
      snippet: snip.parts,
    });
  }
  const chats = capPerKey(chatHits, (h) => h.chatId, PER_CHAT, SECTION_MAX);

  /* Studio: title matches, then outputs whose readable text has every word. */
  const studioHits: StudioHit[] = artTitles.map((r) => ({
    kind: "studio",
    key: `a:${s(r.id)}`,
    notebookId: s(r.notebook_id),
    notebookTitle: s(r.nb_title),
    artifactId: s(r.id),
    title: s(r.title),
    artifactKind: s(r.kind) as ArtifactKind,
  }));
  const titled = new Set(studioHits.map((h) => h.artifactId));
  for (const r of artBodies) {
    if (titled.has(s(r.id))) continue;
    const text = artifactText(s(r.data));
    if (!hasAll(`${s(r.title)} ${text}`, words)) continue;
    const snip = snippetAround(text, words);
    studioHits.push({
      kind: "studio",
      key: `a:${s(r.id)}`,
      notebookId: s(r.notebook_id),
      notebookTitle: s(r.nb_title),
      artifactId: s(r.id),
      title: s(r.title),
      artifactKind: s(r.kind) as ArtifactKind,
      snippet: snip?.parts,
    });
  }
  const studio = studioHits.slice(0, SECTION_MAX);

  return { sources, chats, studio };
}
