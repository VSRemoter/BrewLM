/**
 * Retrieval over notebook sources ("local RAG").
 *
 * Instead of feeding each source's first ~6k chars to the model (and silently
 * dropping everything past a global cap), sources are split into ~1.2k-char
 * chunks stored in SQLite (`source_chunks`). At prompt time the chunks most
 * relevant to the user's message fill the same context budget, so a 400-page
 * PDF is searchable end-to-end while token costs stay flat.
 *
 * Ranking: embedding cosine similarity when an embeddings API is reachable
 * (OpenAI direct, or `openai/text-embedding-3-small` via OpenRouter — both
 * cost fractions of a cent per source); otherwise a pure-JS BM25 fallback
 * keeps retrieval working for Anthropic-only users and offline sessions.
 */

import { platform } from "../platform";
import {
  chunkEmbeddings,
  chunkRowsForNotebook,
  chunkSignature,
  chunksForSource,
  getSetting,
  indexedSourceIds,
  jsonEmbeddingBatch,
  replaceChunks,
  setChunkEmbeddings,
  setSetting,
  sourceIndexed,
  sourceText,
  unembeddedSourceIds,
  uid,
} from "./db";
import { complete } from "./llm";
import { ensureMediaText } from "./media";
import { contextBudget, localHeaders, normalizeBaseUrl } from "./local";
import { activeKey, loadSettings } from "./settings";
import { aiConfigNow, brewlmSession, openRouterApi, planHasAi } from "./brewlmAi";
import type { ChunkRow } from "./db";
import type { Settings, Source, SourceChunk } from "./types";
import { addUsage, newUsageAccumulator, recordAccumulated } from "./usage";
import { withRetry } from "./retry";
import { setSourceStatus, sourceStatus } from "./sourceStatus";
import { buildKeywordIndex, decodeVector, encodeVector, type KeywordIndex, tokenize } from "./keywordIndex";

const CHUNK_SIZE = 1200;
const CHUNK_OVERLAP = 150;
const EMBED_BATCH = 64;
const EMBED_MODEL_OR = "openai/text-embedding-3-small";
const EMBED_MODEL_OAI = "text-embedding-3-small";
const EMBED_DIMS = 512;

/** True for sources that carry prompt-usable text (not constitutions or media still lacking a description/transcript). */
export const isRetrievable = (s: Source) => {
  if (s.type === "context") return false;
  const text = sourceText(s);
  return text.length > 0 && !text.startsWith("data:");
};

/* ----------------------------- whole notebook ----------------------------- */

/** What one source costs in a whole-notebook prompt: its text plus its heading. */
const wholeCost = (s: Source) => sourceText(s).length + s.title.length + 32;

/**
 * Whether every source's full text fits the sources budget. Then the chat
 * prompt carries the whole notebook in a fixed order instead of excerpts picked
 * per message: nothing to rank (no embedding call, no index read), and the
 * prompt stays byte-identical across messages and new chats, so the provider's
 * prompt cache serves it from the second request on.
 */
export function wholeNotebookFits(sources: Source[], maxChars: number): boolean {
  const textual = sources.filter(isRetrievable);
  return textual.length > 0 && textual.reduce((n, s) => n + wholeCost(s), 0) <= maxChars;
}

/** Sources in a stable order (oldest first), independent of how the UI sorts them. */
export function inDocumentOrder(sources: Source[]): Source[] {
  return [...sources].sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/* -------------------------------- chunking -------------------------------- */

export interface RawChunk {
  seq: number;
  page: number | null;
  text: string;
}

/** Split source text into overlapping chunks, tracking `[Page N]` markers. */
export function chunkText(text: string): RawChunk[] {
  const markers: { pos: number; page: number }[] = [];
  for (const m of text.matchAll(/\[Page (\d+)\]/g)) {
    markers.push({ pos: m.index ?? 0, page: Number(m[1]) });
  }
  const pageAt = (pos: number): number | null => {
    let page: number | null = null;
    for (const mk of markers) {
      if (mk.pos <= pos) page = mk.page;
      else break;
    }
    return page;
  };

  const out: RawChunk[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + CHUNK_SIZE, text.length);
    if (end < text.length) {
      // End on a paragraph/sentence/word boundary when one is nearby.
      const window = text.slice(start, end);
      const cut = Math.max(
        window.lastIndexOf("\n\n"),
        window.lastIndexOf(". "),
        window.lastIndexOf(" ")
      );
      if (cut > CHUNK_SIZE * 0.5) end = start + cut + 1;
    }
    const body = text.slice(start, end).trim();
    if (body) out.push({ seq: out.length, page: pageAt(start), text: body });
    if (end >= text.length) break;
    start = Math.max(end - CHUNK_OVERLAP, start + 1);
  }
  return out;
}

/* ------------------------------- embeddings ------------------------------- */

interface EmbedTarget {
  url: string;
  key: string;
  model: string;
  /** Local servers: no `dimensions` param (most ignore or reject it). */
  local?: boolean;
}

/** Candidate embeddings providers, best first; returns null when none work. */
export function embedTargets(s: Settings): EmbedTarget[] {
  // Local provider: embed on the user's own server or not at all — source text
  // never goes to a cloud API just because a cloud key happens to be saved.
  if (s.provider === "local") {
    // Its own embedding server when one is set (chat engines like Strata serve none), else the chat server.
    const own = !!s.localEmbedBaseUrl?.trim();
    const base = normalizeBaseUrl(own ? s.localEmbedBaseUrl : s.localBaseUrl);
    return base && s.localEmbedModel
      ? [{ url: `${base}/embeddings`, key: own ? s.localEmbedKey : s.localKey, model: s.localEmbedModel, local: true }]
      : [];
  }
  const targets: EmbedTarget[] = [];
  // BrewLM AI embeds with the same model and size as an OpenRouter or OpenAI
  // key (EMBED_MODEL_OR), so chunks stay comparable whichever one made them.
  const brewlm = planHasAi() && brewlmSession() && aiConfigNow().roles.embedding.model === EMBED_MODEL_OR
    ? (() => {
        const api = openRouterApi("brewlm", "");
        return { url: `${api.base}/embeddings`, key: api.key, model: EMBED_MODEL_OR };
      })()
    : null;
  if (s.provider === "brewlm" && brewlm) targets.push(brewlm);
  if (s.provider === "openai" && s.openaiKey)
    targets.push({
      url: "https://api.openai.com/v1/embeddings",
      key: s.openaiKey,
      model: EMBED_MODEL_OAI,
    });
  if (s.openrouterKey)
    targets.push({
      url: "https://openrouter.ai/api/v1/embeddings",
      key: s.openrouterKey,
      model: EMBED_MODEL_OR,
    });
  if (s.provider === "anthropic" && s.openaiKey)
    targets.push({
      url: "https://api.openai.com/v1/embeddings",
      key: s.openaiKey,
      model: EMBED_MODEL_OAI,
    });
  if (s.provider !== "brewlm" && brewlm) targets.push(brewlm);
  return targets;
}

/** The vectors in an embeddings reply, or null when it isn't one per text. */
function readVectors(json: unknown, count: number): number[][] | null {
  const data = (json as { data?: { embedding?: unknown }[] } | null)?.data;
  return Array.isArray(data) && data.length === count && data.every((d) => Array.isArray(d?.embedding))
    ? data.map((d) => d.embedding as number[])
    : null;
}

/** Most texts one request to a local embedding server may carry, learned when it turned down more (url|model). */
const localBatch = new Map<string, number>();
/** A refusal that's about how much was sent, in the words servers use. */
const TOO_MUCH = /batch|too (?:large|long|many)|maximum|exceed|context (?:length|size|window)|\btokens?\b/i;

/**
 * Embed on a local server. Servers and models differ in how much they take:
 * Text Embeddings Inference allows 32 texts a request, and BERT-style models
 * read 512 tokens, less than a passage in many languages. So a request turned
 * down for its size is sent in halves, and a single text that's still too
 * long is embedded by its opening part, rather than giving up on search by
 * meaning altogether.
 */
async function embedLocal(texts: string[], t: EmbedTarget): Promise<number[][]> {
  const id = `${t.url}|${t.model}`;
  const most = localBatch.get(id) ?? texts.length;
  if (texts.length > most) {
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += most) out.push(...(await embedLocal(texts.slice(i, i + most), t)));
    return out;
  }
  const res = await platform.fetch(t.url, {
    method: "POST",
    headers: localHeaders(t.key),
    body: JSON.stringify({ model: t.model, input: texts }),
    connectTimeout: 30000,
  });
  if (res.ok) {
    const vectors = readVectors(await res.json(), texts.length);
    if (vectors) return vectors;
    throw new Error("the embeddings service sent an unexpected answer");
  }
  const why = await res.text().catch(() => "");
  if ([400, 413, 422, 500].includes(res.status) && (res.status === 413 || TOO_MUCH.test(why))) {
    if (texts.length > 1) {
      const half = Math.ceil(texts.length / 2);
      const out = [...(await embedLocal(texts.slice(0, half), t)), ...(await embedLocal(texts.slice(half), t))];
      // Only a limit on the number of texts is worth remembering; one long text says nothing about the rest.
      if (/batch/i.test(why) && !/physical batch/i.test(why)) localBatch.set(id, Math.min(localBatch.get(id) ?? half, half));
      return out;
    }
    if (texts[0].length > 400) return embedLocal([texts[0].slice(0, Math.floor(texts[0].length * 0.6))], t);
  }
  throw new Error(`HTTP ${res.status}`);
}

/**
 * Embed a batch of texts with the first target that answers. Throws the last
 * failure ("HTTP 429", a network error…) when none does, so the caller can
 * tell a blip worth retrying from a key that will never work.
 */
async function embedBatch(texts: string[], targets: EmbedTarget[]): Promise<number[][]> {
  let last: unknown = null;
  for (const t of targets) {
    try {
      if (t.local) return await embedLocal(texts, t);
      const url = t.url;
      const res = await platform.fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${t.key}` },
        body: JSON.stringify({ model: t.model, input: texts, dimensions: EMBED_DIMS }),
        connectTimeout: 30000,
      });
      if (!res.ok) {
        last = new Error(`HTTP ${res.status}`);
        continue;
      }
      const vectors = readVectors(await res.json(), texts.length);
      if (vectors) return vectors;
      last = new Error("the embeddings service sent an unexpected answer");
    } catch (e) {
      last = e; // try the next target
    }
  }
  throw last ?? new Error("no embeddings service is set up");
}

/**
 * Batches embedded by an attempt that later failed, so the next attempt for
 * the same text (a retry, the next launch's backfill) picks up where it
 * stopped instead of paying for them again. Bounded: about one big book.
 */
const finishedBatches = new Map<string, number[][]>();
const FINISHED_BATCHES_KEPT = 100;

function keepBatch(key: string, vectors: number[][]) {
  finishedBatches.set(key, vectors);
  for (const old of finishedBatches.keys()) {
    if (finishedBatches.size <= FINISHED_BATCHES_KEPT) break;
    finishedBatches.delete(old);
  }
}

/**
 * Embed every text, a batch at a time, each batch retried through rate limits
 * and dropped connections. null → the caller uses BM25 (partial embeddings
 * are worse than none). `onProgress` hears the share done (0–1).
 */
async function embedAll(
  texts: string[],
  settings: Settings,
  opts: { onProgress?: (done: number) => void; delays?: number[] } = {}
): Promise<number[][] | null> {
  const targets = embedTargets(settings);
  if (targets.length === 0) return null;
  const fingerprint = targets.map((t) => t.model).join(",");
  const out: number[][] = [];
  const keys: string[] = [];
  for (let i = 0; i < texts.length; i += EMBED_BATCH) {
    const slice = texts.slice(i, i + EMBED_BATCH);
    const key = `${fingerprint}:${textSig(slice.join("\u0000"))}`;
    let batch = finishedBatches.get(key);
    if (!batch) {
      batch = (await withRetry(() => embedBatch(slice, targets), { delays: opts.delays }).catch(() => null)) ?? undefined;
      if (!batch) return null;
      if (texts.length > EMBED_BATCH) keepBatch(key, batch);
    }
    keys.push(key);
    out.push(...batch);
    opts.onProgress?.(Math.min(1, (i + EMBED_BATCH) / texts.length));
  }
  // Done: the whole set is about to be stored, so the kept pieces aren't needed.
  for (const k of keys) finishedBatches.delete(k);
  return out;
}

function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

/* ------------------------------ BM25 fallback ----------------------------- */

function bm25Scores(docs: string[], query: string): number[] {
  const qTerms = [...new Set(tokenize(query))];
  const dToks = docs.map(tokenize);
  const N = docs.length;
  const avgdl = dToks.reduce((s, t) => s + t.length, 0) / Math.max(1, N);
  const df = new Map<string, number>();
  for (const toks of dToks) {
    for (const t of new Set(toks)) df.set(t, (df.get(t) ?? 0) + 1);
  }
  const k1 = 1.5;
  const b = 0.75;
  return dToks.map((toks) => {
    const tf = new Map<string, number>();
    for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
    let score = 0;
    for (const term of qTerms) {
      const f = tf.get(term);
      if (!f) continue;
      const n = df.get(term) ?? 0;
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      score += (idf * (f * (k1 + 1))) / (f + k1 * (1 - b + (b * toks.length) / avgdl));
    }
    return score;
  });
}

/**
 * The parts of `docs` most relevant to `query`, within `maxChars` — for text
 * that isn't in the retrieval index (saved outputs) or when the index can't
 * help. In-memory BM25 over the same chunks the index uses. Each document's
 * opening chunk goes first (it usually says what the document is), then the
 * best matches; with no matching words at all, the documents read from the
 * start. Returned in reading order: by document, then position.
 */
export function excerptByRelevance(
  docs: { label: string; text: string }[],
  query: string,
  maxChars: number
): { label: string; seq: number; page: number | null; text: string }[] {
  const chunks = docs.flatMap((d, doc) => chunkText(d.text).map((c) => ({ ...c, doc, label: d.label })));
  if (chunks.length === 0) return [];
  const scores = bm25Scores(chunks.map((c) => c.text), query);
  const idx = chunks.map((_, i) => i);
  const openings = idx.filter((i) => chunks[i].seq === 0).slice(0, 4);
  const byScore = idx.filter((i) => scores[i] > 0).sort((a, b) => scores[b] - scores[a]);
  const inOrder = idx; // reading order fills whatever room is left
  const picked = new Set<number>();
  let used = 0;
  for (const i of [...openings, ...byScore, ...inOrder]) {
    if (picked.has(i)) continue;
    const cost = chunks[i].text.length + 8;
    if (used + cost > maxChars) {
      if (used === 0 && maxChars > 200) {
        picked.add(i); // one oversized first chunk: trimmed below rather than nothing
        used = maxChars;
      }
      continue;
    }
    picked.add(i);
    used += cost;
    if (used >= maxChars) break;
  }
  return [...picked]
    .sort((a, b) => chunks[a].doc - chunks[b].doc || chunks[a].seq - chunks[b].seq)
    .map((i) => ({
      label: chunks[i].label,
      seq: chunks[i].seq,
      page: chunks[i].page,
      text: chunks[i].text.length > maxChars ? chunks[i].text.slice(0, Math.max(0, maxChars - 8)) : chunks[i].text,
    }));
}

/* -------------------------------- helpers --------------------------------- */

/** Run `fn` over `items` with at most `size` in flight; order-preserving. */
async function mapPool<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    })
  );
  return out;
}

/* -------------------------------- indexing -------------------------------- */

/** Indexing under way, by source id: a second request for the same source waits for it. */
const inFlight = new Map<string, Promise<void>>();
/** Backfill attempts: `sourceId:providerFingerprint` — once per key per session. */
const backfillAttempts = new Set<string>();

/**
 * Chunk + embed one source into `source_chunks`. Failures log and move on.
 * With `onlyIfEmbeddable` (backfill mode): requires a configured embeddings
 * provider, and a failed embed leaves any existing BM25 chunks untouched.
 */
export function indexSource(
  source: Source,
  settings?: Settings,
  opts: { onlyIfEmbeddable?: boolean } = {}
): Promise<void> {
  if (!isRetrievable(source)) return Promise.resolve();
  // Already being indexed (e.g. from the background queue): a prompt waiting
  // on it gets the finished index rather than none.
  const running = inFlight.get(source.id);
  if (running) return running;
  const job: Promise<void> = indexNow(source, settings, opts).finally(() => {
    if (inFlight.get(source.id) === job) inFlight.delete(source.id);
  });
  inFlight.set(source.id, job);
  return job;
}

/** Sources this long show their indexing progress in the Sources list (shorter ones finish in a moment). */
const SHOW_INDEXING_CHUNKS = EMBED_BATCH * 3;

const KEYWORD_ONLY =
  "Keyword search only: the search service didn't answer, so questions worded differently from the text may miss it. BrewLM tries again next launch.";

async function indexNow(source: Source, settings: Settings | undefined, opts: { onlyIfEmbeddable?: boolean }): Promise<void> {
  const s = settings ?? (await loadSettings());
  const canEmbed = embedTargets(s).length > 0;
  // Backfill is pointless with no provider — and a storm guard relies on it.
  if (opts.onlyIfEmbeddable && !canEmbed) return;
  try {
    const raw = chunkText(sourceText(source));
    if (raw.length === 0) return;
    const showProgress = raw.length >= SHOW_INDEXING_CHUNKS && canEmbed;
    if (showProgress) setSourceStatus(source.id, { kind: "working", label: "Indexing for search", progress: 0 });
    const embeddings = await embedAll(
      raw.map((c) => c.text),
      s,
      {
        onProgress: showProgress
          ? (done) => setSourceStatus(source.id, { kind: "working", label: "Indexing for search", progress: done })
          : undefined,
      }
    );
    setSourceStatus(source.id, canEmbed && !embeddings ? { kind: "note", message: KEYWORD_ONLY, retry: "index" } : null);
    // Backfill with a still-broken provider: keep today's BM25 rows as-is.
    if (opts.onlyIfEmbeddable && !embeddings) return;
    const chunks: SourceChunk[] = raw.map((c, i) => ({
      id: uid(),
      source_id: source.id,
      notebook_id: source.notebook_id,
      seq: c.seq,
      page: c.page,
      text: c.text,
      embedding: embeddings ? encodeVector(embeddings[i]) : "",
    }));
    await replaceChunks(chunks);
  } catch (e) {
    console.warn("rag: failed to index", source.title, e);
    setSourceStatus(source.id, {
      kind: "failed",
      message: `Couldn't index it for search (${e instanceof Error ? e.message : String(e)}).`,
      retry: "index",
    });
  }
}

/**
 * The Sources list's Retry: index this source again now, embeddings and all
 * (also lifts the once-per-session limit on its backfill).
 */
export function retryIndex(source: Source): Promise<void> {
  for (const k of backfillAttempts) if (k.startsWith(`${source.id}:`)) backfillAttempts.delete(k);
  setSourceStatus(source.id, { kind: "working", label: "Indexing for search", progress: 0 });
  return indexSource(source).finally(() => {
    // indexNow sets its own outcome; a source too short to show progress just clears.
    if (sourceStatus(source.id)?.kind === "working") setSourceStatus(source.id, null);
  });
}

/** New sources waiting to be indexed, one after another. */
let indexQueue: Promise<void> = Promise.resolve();

/**
 * Chunk + embed newly added sources in the background, one at a time: twenty
 * files dropped at once would otherwise all embed and write together, into
 * the embedding provider's rate limits. A source a prompt has indexed in the
 * meantime (ensureIndexed) is skipped.
 */
export function indexInBackground(sources: Source[]): void {
  for (const src of sources) {
    indexQueue = indexQueue
      .then(async () => {
        if (!isRetrievable(src) || (await sourceIndexed(src.id))) return;
        await indexSource(src);
      })
      .catch(() => {});
  }
}

/**
 * Index any retrievable source that lacks chunks (new sources and, for
 * existing users, anything saved before retrieval existed). Sequential on
 * purpose — gentle on rate limits. Then, when an embeddings provider is
 * configured, upgrade stale BM25-only chunks to real embeddings — at most
 * once per key per app session, so a broken key never storms.
 */
export async function ensureIndexed(sources: Source[], settings?: Settings): Promise<void> {
  const s = settings ?? (await loadSettings());
  // Media without a description/transcript (and queued YouTube links) get
  // their text first, so they're retrievable in this very prompt.
  await ensureMediaText(sources, s);
  const textual = sources.filter(isRetrievable);
  if (textual.length === 0) return;
  const notebookId = textual[0].notebook_id;

  const indexed = await indexedSourceIds(notebookId);
  for (const src of textual.filter((x) => !indexed.has(x.id))) {
    await indexSource(src, s);
  }

  // Stale-embedding backfill, in the background: the prompt being sent ranks
  // with today's BM25 chunks rather than wait for every source to re-embed
  // (on a session's first message that wait could be many seconds).
  const targets = embedTargets(s);
  if (targets.length === 0) return;
  const fingerprint = `${s.provider}:${targets.map((t) => `${t.model}/${t.key.slice(-4)}`).join(",")}`;
  const stale = await unembeddedSourceIds(notebookId);
  const todo = textual.filter((src) => stale.has(src.id) && !backfillAttempts.has(`${src.id}:${fingerprint}`));
  for (const src of todo) backfillAttempts.add(`${src.id}:${fingerprint}`);
  if (todo.length === 0) return;
  void (async () => {
    for (const src of todo) await indexSource(src, s, { onlyIfEmbeddable: true });
  })();
}

/* ------------------------------ vector cache ------------------------------ */

/**
 * Parsed embeddings per notebook, by chunk id. Each message used to read every
 * chunk's embedding JSON from the database and parse it again (megabytes for a
 * big book); now only chunks not seen before are read. Chunk ids change on
 * re-index, so a stale entry can't be served for new text.
 */
const vectorCache = new Map<string, Map<string, Float32Array | null>>();
/** Notebooks whose vectors stay parsed (a big one is a few MB): the most recently used. */
const VECTOR_CACHE_NOTEBOOKS = 4;

async function vectorsFor(notebookId: string, rows: ChunkRow[]): Promise<Map<string, Float32Array | null>> {
  const known = vectorCache.get(notebookId) ?? new Map<string, Float32Array | null>();
  const missing = rows.filter((r) => r.has_embedding && !known.has(r.id)).map((r) => r.id);
  if (missing.length > 0) {
    const fetched = await chunkEmbeddings(notebookId, missing.length > rows.length / 2 ? undefined : missing);
    // Compact or old JSON form; unreadable rows count as missing (BM25 covers them).
    for (const { id, embedding } of fetched) known.set(id, decodeVector(embedding));
  }
  // Keep only live chunks, so deleted sources and old index versions don't pile up.
  const next = new Map<string, Float32Array | null>();
  for (const r of rows) next.set(r.id, r.has_embedding ? known.get(r.id) ?? null : null);
  // Most recently used last; the oldest notebooks beyond the cap are dropped.
  vectorCache.delete(notebookId);
  vectorCache.set(notebookId, next);
  for (const old of vectorCache.keys()) {
    if (vectorCache.size <= VECTOR_CACHE_NOTEBOOKS) break;
    vectorCache.delete(old);
  }
  return next;
}

/* ------------------------------- chunk cache ------------------------------- */

/**
 * A notebook's chunks with their text, and the keyword index over them, kept
 * while its chunk set stays the same (db.chunkSignature, a cheap check each
 * message). A ten-textbook notebook used to be read out of the database and
 * tokenized again on every message.
 */
const chunkCache = new Map<string, { sig: string; rows: ChunkRow[]; index: KeywordIndex }>();
/** Notebooks kept (a big one is tens of MB of text): the most recently used. */
const CHUNK_CACHE_NOTEBOOKS = 3;

export async function notebookChunks(notebookId: string): Promise<{ rows: ChunkRow[]; index: KeywordIndex }> {
  const sig = await chunkSignature(notebookId);
  let hit = chunkCache.get(notebookId);
  if (!hit || hit.sig !== sig) {
    const rows = await chunkRowsForNotebook(notebookId);
    hit = { sig, rows, index: buildKeywordIndex(rows.map((r) => r.text)) };
  }
  // Most recently used last; the oldest beyond the cap are let go.
  chunkCache.delete(notebookId);
  chunkCache.set(notebookId, hit);
  for (const old of chunkCache.keys()) {
    if (chunkCache.size <= CHUNK_CACHE_NOTEBOOKS) break;
    chunkCache.delete(old);
  }
  return hit;
}

/**
 * Rewrite search vectors still stored as JSON in the compact form
 * (keywordIndex.ts encodeVector), a batch at a time, pausing between batches
 * so the app stays responsive. Run once after start-up; a big library's
 * index shrinks to about a thirteenth.
 */
export async function compactStoredEmbeddings(): Promise<number> {
  let done = 0;
  for (;;) {
    const batch = await jsonEmbeddingBatch(100);
    if (batch.length === 0) return done;
    const rows = batch.map((r) => {
      const v = decodeVector(r.embedding);
      return { id: r.id, embedding: v ? encodeVector(v) : "" };
    });
    await setChunkEmbeddings(rows);
    done += rows.length;
    await new Promise((r) => setTimeout(r, 30));
  }
}

/* -------------------------------- retrieval ------------------------------- */

export interface RetrievedChunk {
  id: string;
  sourceId: string;
  sourceTitle: string;
  sourceType: string;
  page: number | null;
  text: string;
  score: number;
}

/* ----------------- positional (head/tail) safety net ------------------ */

/**
 * Positional questions ("what's the LAST sentence?", "how does it END?")
 * are invisible to relevance scoring — the final page shares no words or
 * embedding-neighborhood with the words "last sentence". When the query
 * asks about a document boundary, always include the boundary chunks of the
 * source(s) in play, alongside whatever relevance retrieval found.
 */
const TAIL_RE =
  /\b(last|final|finally|latest|end|ending|conclusion|concluding|epilogue|afterword)\b/i;
const HEAD_RE =
  /\b(first|begin|beginning|start|starting|opening|introduction|preface|prologue)\b/i;

function boundaryChunks(
  live: ChunkRow[],
  rankedSourceIds: string[],
  query: string
): ChunkRow[] {
  const tail = TAIL_RE.test(query);
  const head = HEAD_RE.test(query);
  if (!tail && !head) return [];

  const bySource = new Map<string, ChunkRow[]>();
  for (const c of live) {
    const arr = bySource.get(c.source_id) ?? [];
    arr.push(c);
    bySource.set(c.source_id, arr);
  }
  // Focus on the sources the user is most likely asking about (top-ranked);
  // with no signal at all, the biggest indexed source (e.g. the one big book).
  const seen = new Set<string>();
  const focus = rankedSourceIds
    .filter((id) => bySource.has(id) && !seen.has(id) && seen.add(id))
    .slice(0, 2);
  if (focus.length === 0) {
    const largest = [...bySource.entries()].sort((a, b) => b[1].length - a[1].length)[0];
    if (largest) focus.push(largest[0]);
  }

  const out: ChunkRow[] = [];
  for (const id of focus) {
    const sorted = [...(bySource.get(id) ?? [])].sort((a, b) => a.seq - b.seq);
    if (head) out.push(...sorted.slice(0, 2));
    if (tail) out.push(...sorted.slice(-2));
  }
  return out;
}

/* ----------------------- just-added sources safety net ---------------------- */

/** A source this new is likely what the user is asking about ("what does the link say?"). */
const FRESH_SOURCE_MS = 30 * 60_000;

/**
 * The opening chunks of the one or two newest sources, when they were added
 * in the last half hour. "What's in the link I just added?" shares no words
 * with the page itself, so relevance scoring alone would leave it out.
 */
function freshChunks(live: ChunkRow[], sources: Source[]): ChunkRow[] {
  const now = Date.now();
  const fresh = sources
    .filter((s) => now - s.created_at < FRESH_SOURCE_MS)
    .sort((a, b) => b.created_at - a.created_at)
    .slice(0, 2);
  return fresh.flatMap((s) =>
    live
      .filter((c) => c.source_id === s.id)
      .sort((a, b) => a.seq - b.seq)
      .slice(0, 2)
  );
}

/** Reciprocal-rank fusion constant: the usual 60, so neither list's top hit drowns the other's. */
const RRF_K = 60;

/**
 * Chunks ranked for `query`, best first, and the boundary chunks a
 * positional question needs.
 *
 * With embeddings on at least half the chunks, meaning (vectors) and exact
 * words (BM25) are fused by reciprocal rank: embeddings blur rare terms (a
 * drug, a gene, a statute number) that BM25 ranks first, and BM25 misses
 * paraphrase. Otherwise BM25 alone. `vectorScores[i]` is live[i]'s cosine,
 * null when it has no comparable vector.
 *
 * The boundary chunks come from the TOP-ranked sources, so this runs after
 * ranking: chunk rows arrive ordered by source id, not relevance.
 */
export function retrievalOrder(
  live: ChunkRow[],
  vectorScores: (number | null)[] | null,
  query: string,
  /** BM25 scores already worked out for `live` (the notebook's kept index); computed here when absent. */
  keyword?: ArrayLike<number>
): { boundary: ChunkRow[]; scored: { c: ChunkRow; score: number }[] } {
  const bm25 = keyword ? Array.from(keyword) : bm25Scores(live.map((c) => c.text), query);
  const withVector = vectorScores ? vectorScores.filter((v) => v !== null).length : 0;
  const score = new Array<number>(live.length).fill(0);
  const ranked = new Array<boolean>(live.length).fill(false);
  /** Adds 1/(k + rank) for each index in `order` (best first). */
  const fuse = (order: number[]) =>
    order.forEach((i, rank) => {
      score[i] += 1 / (RRF_K + rank + 1);
      ranked[i] = true;
    });
  const byScore = (values: (number | null)[]) =>
    values
      .map((v, i) => ({ v, i }))
      .filter((x): x is { v: number; i: number } => x.v !== null)
      .sort((a, b) => b.v - a.v)
      .map((x) => x.i);

  const keywordHits = byScore(bm25.map((v) => (v > 0 ? v : null)));
  if (vectorScores && withVector >= live.length * 0.5) {
    fuse(byScore(vectorScores));
    fuse(keywordHits);
  } else {
    // Too few embeddings (none yet, or another model's): BM25 alone.
    keywordHits.forEach((i) => {
      score[i] = bm25[i];
      ranked[i] = true;
    });
  }
  const scored = live
    .map((c, i) => ({ c, score: score[i], i }))
    .filter((x) => ranked[x.i])
    .sort((a, b) => b.score - a.score)
    .map(({ c, score }) => ({ c, score }));
  const boundary = boundaryChunks(
    live,
    scored.map((x) => x.c.source_id),
    query
  );
  return { boundary, scored };
}

/**
 * The most relevant chunks for `query`, capped by total characters.
 * Positional queries (last/first/end…) additionally get the document's
 * boundary chunks, and sources added in the last half hour their opening
 * chunks, packed before relevance fill so they can't be starved.
 * Empty result = no usable signal (caller falls back to legacy truncation).
 */
export async function rankChunks(
  sources: Source[],
  query: string,
  settings: Settings | undefined,
  maxChars: number
): Promise<RetrievedChunk[]> {
  const notebookId = sources[0]?.notebook_id;
  if (!notebookId || !query.trim()) return [];
  const { rows: chunks, index } = await notebookChunks(notebookId);
  if (chunks.length === 0) return [];
  const byId = new Map(sources.map((s) => [s.id, s]));
  const at: number[] = [];
  chunks.forEach((c, i) => {
    if (byId.has(c.source_id)) at.push(i);
  });
  const live = at.map((i) => chunks[i]);
  if (live.length === 0) return [];
  const all = index.score(query);
  const keyword = at.map((i) => all[i]);

  const s = settings ?? (await loadSettings());

  // Vector scores — only when both sides can be embedded. The query embedding
  // and the stored vectors load in parallel.
  let vectorScores: (number | null)[] | null = null;
  if (live.some((c) => c.has_embedding)) {
    const [qv, vectors] = await Promise.all([
      // One quick retry: a message shouldn't wait long on a blip (BM25 still answers).
      embedAll([query.slice(0, 2000)], s, { delays: [600] }).then((v) => v?.[0]),
      vectorsFor(notebookId, live),
    ]);
    if (qv) {
      // Vectors from a different embedding model (e.g. cloud vs local) aren't
      // comparable; they count as missing.
      vectorScores = live.map((c) => {
        const v = vectors.get(c.id);
        return v && v.length === qv.length ? cosine(qv, v) : null;
      });
    }
  }

  const { boundary, scored } = retrievalOrder(live, vectorScores, query, keyword);
  // Boundary chunks FIRST: they must be packed before the ranked fill can
  // consume the whole budget — a positional question needs the document's
  // actual end/beginning, not whatever remains after relevance spending.
  const ordered = [
    ...boundary.map((c) => ({ c, score: 0 })),
    ...freshChunks(live, sources).map((c) => ({ c, score: 0 })),
    ...scored,
  ];
  const picked = new Set<string>();
  const out: RetrievedChunk[] = [];
  let used = 0;
  for (const { c, score } of ordered) {
    if (picked.has(c.id)) continue;
    const cost = c.text.length + 48;
    if (out.length > 0 && used + cost > maxChars) continue; // smaller chunks may still fit
    const src = byId.get(c.source_id);
    if (!src) continue;
    picked.add(c.id);
    out.push({
      id: c.id,
      sourceId: c.source_id,
      sourceTitle: src.title,
      sourceType: src.type,
      page: c.page,
      text: c.text,
      score,
    });
    used += cost;
    if (used >= maxChars) break;
  }
  return out;
}

/* ------------------------- notes on every source ------------------------- */
/*
 * For notebooks too big to send whole, Studio tools get notes on EVERY
 * source plus the passages most relevant to what they're making
 * (studioGrounding.ts). Each source's notes are written once and kept until
 * that source changes, so adding a source costs one source's worth of calls,
 * not a pass over the whole notebook.
 */

const MAX_GROUPS_PER_LEVEL = 60;
/** Parallel note calls within one source. */
const CONDENSE_POOL = 4;
/** Sources taking notes at once (cloud): with CONDENSE_POOL, at most 8 calls in flight. */
const SOURCE_POOL = 2;
/** A source this short goes into the notes as it is: a summary would save nothing. */
const VERBATIM_NOTE_CHARS = 3000;
/**
 * Longest one source's notes get: about 6,000 words, so an 800-page book's
 * notes carry its chapters' substance rather than a page of headlines, while
 * a notebook of many sources still shares the room (shareNotes).
 */
const MAX_SOURCE_NOTES = 40_000;
/** Output cap for one note call: notes are short, but a reasoning model thinks first. */
const NOTE_MAX_TOKENS = 16_000;
/** Thinking for one note call: it's transcription, not reasoning. */
const NOTE_THINKING_BUDGET = 2000;
/** Words per note never go below this, however many groups share the target. */
const MIN_NOTE_WORDS = 150;
/** Notes squeezed below this are just cut, not condensed again: too short to be worth a call. */
const MIN_CONDENSED_NOTES = 600;

/**
 * The model that writes notes. On BrewLM AI it's the config's background
 * model, cheap whatever tier chat runs on: a big notebook takes hundreds of
 * note calls, which on Best would spend much of a month's allowance at once.
 * Otherwise the user's own model (their key, their choice).
 */
export function noteModel(settings: Settings): string {
  return settings.provider === "brewlm" ? aiConfigNow().roles.background : settings.model;
}

/** Note calls in flight at once: a local server runs one at a time anyway. */
const condensePool = (settings: Settings) => (settings.provider === "local" ? 1 : CONDENSE_POOL);

interface CondenseItem {
  label: string;
  text: string;
}

/** How long one source's notes may be: about a seventh of it, within bounds. */
export function sourceNoteTarget(chars: number): number {
  return Math.min(MAX_SOURCE_NOTES, Math.max(VERBATIM_NOTE_CHARS, Math.round(chars * 0.15)));
}

/** Content fingerprint (length + FNV-1a): changes whenever a source's text does. */
function textSig(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${text.length}:${(h >>> 0).toString(36)}`;
}

/**
 * Notes already written for a group of text, by model, length and content.
 * A note pass that fails part-way (one call out of sixty) keeps the rest:
 * the next try writes only what's missing. Bounded; notes are small.
 */
const finishedNotes = new Map<string, string>();
const FINISHED_NOTES_KEPT = 2000;

function keepNote(key: string, note: string) {
  finishedNotes.set(key, note);
  for (const old of finishedNotes.keys()) {
    if (finishedNotes.size <= FINISHED_NOTES_KEPT) break;
    finishedNotes.delete(old);
  }
}

/**
 * Reduce `items` to ≤ targetChars of dense notes via repeated LLM passes.
 * Each pass groups items up to the budget's condenseGroup and condenses each
 * group, asking for its share of the target, so large material converges
 * without collapsing (a 400-page source: ~30 groups → one more pass → done).
 */
async function condenseTo(
  items: CondenseItem[],
  settings: Settings,
  targetChars: number,
  acc: ReturnType<typeof newUsageAccumulator>,
  signal?: AbortSignal
): Promise<string> {
  let notes = items;
  const joinNotes = (list: CondenseItem[]) => list.map((n) => n.text).join("\n\n");
  // Notes this run wrote: kept only while the run might fail, dropped when it's done.
  const memos: string[] = [];
  try {
    for (let pass = 0; pass < 4; pass++) {
      throwIfAborted(signal);
      const joined = joinNotes(notes);
      if (joined.length <= targetChars) return joined;

      // Huge material gets bigger groups rather than a dropped tail: every
      // pass covers ALL of the text in roughly MAX_GROUPS_PER_LEVEL calls.
      const total = notes.reduce((n, item) => n + item.text.length, 0);
      // Local models: groups must fit the window, even if that means more calls.
      const groupCap = contextBudget(settings).condenseGroup;
      const groupChars =
        settings.provider === "local" ? groupCap : Math.max(groupCap, Math.ceil(total / MAX_GROUPS_PER_LEVEL));
      const groups: CondenseItem[] = [];
      let cur: CondenseItem | null = null;
      for (const item of notes) {
        if (cur && cur.text.length + item.text.length > groupChars) {
          groups.push(cur);
          cur = { label: item.label, text: item.text };
        } else if (cur) {
          cur = { label: cur.label, text: `${cur.text}\n\n${item.text}` };
        } else {
          cur = { label: item.label, text: item.text };
        }
      }
      if (cur) groups.push(cur);
      // ~6.5 characters a word: each note gets its share of the target.
      const words = Math.max(MIN_NOTE_WORDS, Math.min(1200, Math.floor(targetChars / groups.length / 6.5)));

      const next = await mapPool(groups, condensePool(settings), async (g) => {
        // A note written by an attempt that failed elsewhere: kept, not paid for twice.
        const memo = `${noteModel(settings)}:${words}:${textSig(`${g.label}\n${g.text}`)}`;
        memos.push(memo);
        const done = finishedNotes.get(memo);
        if (done !== undefined) return { label: g.label, text: done };
        const note = (
          await withRetry(() => complete({
            provider: settings.provider,
            apiKey: activeKey(settings),
            model: noteModel(settings),
            thinking: settings.thinking,
            thinkingBudget: NOTE_THINKING_BUDGET,
            maxOutput: settings.maxOutput,
            maxTokens: NOTE_MAX_TOKENS,
            signal,
            onUsage: (u) => addUsage(acc, u),
            messages: [
              {
                role: "user",
                content:
                  `Below is an excerpt from "${g.label}". Write dense bullet notes on everything in it ` +
                  `(max ${words} words): key facts, arguments, figures, dates, names, definitions, ` +
                  `formulas, examples and caveats. Quote specifics exactly; write nothing that isn't in the excerpt.\n\n${g.text}`,
              },
            ],
          }), { signal })
        ).trim();
        keepNote(memo, note);
        return { label: g.label, text: note };
      });
      if (next.length === 0) return joined.slice(0, targetChars);
      notes = next;
    }
    return joinNotes(notes).slice(0, targetChars);
  } catch (e) {
    memos.length = 0; // failed or cancelled: keep what was written for the next try
    throw e;
  } finally {
    for (const m of memos) finishedNotes.delete(m);
  }
}

/** The source's text in pieces of about `cap` characters, from its index when it has one. */
async function sourcePieces(src: Source, cap: number): Promise<string[]> {
  const chunks = await chunksForSource(src.id);
  const bodies: string[] = [];
  if (chunks.length > 0) bodies.push(...chunks.map((c) => c.text));
  else {
    const text = sourceText(src);
    for (let i = 0; i < text.length; i += cap) bodies.push(text.slice(i, i + cap));
  }
  const pieces: string[] = [];
  let cur = "";
  for (const b of bodies) {
    if (cur && cur.length + b.length > cap) {
      pieces.push(cur);
      cur = b;
    } else {
      cur = cur ? `${cur}\n\n${b}` : b;
    }
  }
  if (cur) pieces.push(cur);
  return pieces;
}

/**
 * One source's notes if they're already written and current (no AI call):
 * its own text when short, the kept notes when its text hasn't changed since,
 * else null.
 */
export async function cachedSourceNotes(src: Source): Promise<string | null> {
  const text = sourceText(src);
  if (text.length <= sourceNoteTarget(text.length)) return text;
  try {
    const raw = await getSetting(`condense.src.${src.id}`);
    if (!raw) return null;
    const cached = JSON.parse(raw) as { sig?: string; notes?: string };
    return cached.sig === textSig(text) && typeof cached.notes === "string" && cached.notes.length > 0 ? cached.notes : null;
  } catch {
    return null;
  }
}

/** One source's notes: its own text when short, else read in full and kept until the text changes. */
async function sourceNotes(
  src: Source,
  settings: Settings,
  acc: ReturnType<typeof newUsageAccumulator>,
  signal?: AbortSignal
): Promise<string> {
  const text = sourceText(src);
  const target = sourceNoteTarget(text.length);
  if (text.length <= target) return text;
  const key = `condense.src.${src.id}`;
  const sig = textSig(text);
  try {
    const raw = await getSetting(key);
    if (raw) {
      const cached = JSON.parse(raw) as { sig?: string; notes?: string };
      if (cached.sig === sig && typeof cached.notes === "string" && cached.notes.length > 0) return cached.notes;
    }
  } catch {
    /* cache miss or corrupt entry — recompute */
  }
  const pieces = await sourcePieces(src, contextBudget(settings).condenseGroup);
  const notes = await condenseTo(
    pieces.map((p) => ({ label: src.title, text: p })),
    settings,
    target,
    acc,
    signal
  );
  try {
    await setSetting(key, JSON.stringify({ sig, notes }));
  } catch {
    /* caching is best-effort */
  }
  return notes;
}

/**
 * How many characters each source's notes get when they must share `target`:
 * short ones keep everything, the rest split what's left evenly.
 */
export function shareNotes(lengths: number[], target: number): number[] {
  const out = new Array<number>(lengths.length).fill(0);
  const order = lengths.map((len, i) => ({ len, i })).sort((a, b) => a.len - b.len);
  let left = Math.max(0, target);
  order.forEach(({ len, i }, k) => {
    const fair = Math.floor(left / (order.length - k));
    out[i] = Math.min(len, fair);
    left -= out[i];
  });
  return out;
}

/** Changes whenever a source is added, removed, or its content edited. */
function notebookSignature(sources: Source[]): string {
  return sources
    .filter(isRetrievable)
    .map((s) => `${s.id}:${sourceText(s).length}`)
    .sort()
    .join("|");
}

/** Heading for one source's notes. */
const notesHeading = (title: string) => `### ${title}\n`;

async function notebookNotesOnce(
  notebookId: string,
  sources: Source[],
  settings: Settings,
  targetChars: number,
  onPhase?: (phase: string) => void,
  signal?: AbortSignal
): Promise<string> {
  const textual = inDocumentOrder(sources.filter(isRetrievable));
  const sig = `${notebookSignature(textual)}#${targetChars}`;
  const cacheKey = `condense.${notebookId}`;
  try {
    const raw = await getSetting(cacheKey);
    if (raw) {
      const cached = JSON.parse(raw) as { sig?: string; notes?: string };
      if (cached.sig === sig && typeof cached.notes === "string" && cached.notes.length > 0) return cached.notes;
    }
  } catch {
    /* cache miss or corrupt entry — recompute */
  }
  // Fold every note call into one usage event: a big notebook fires dozens of
  // completions, and the dashboard should show the true total — without
  // dozens of phantom generations.
  const acc = newUsageAccumulator();
  try {
    // Room each source's notes will get once they're all together, judged from
    // the longest its notes can be. A source whose share is too small for
    // notes worth writing (a small local window over a big notebook: a few
    // dozen characters each) gets its opening instead: reading all of it
    // would cost hundreds of calls for notes cut to that length anyway.
    const room = targetChars - textual.reduce((n, s) => n + notesHeading(s.title).length + 2, 0);
    const planned = shareNotes(
      textual.map((src) => Math.min(sourceText(src).length, sourceNoteTarget(sourceText(src).length))),
      room
    );
    let done = 0;
    const phase = () =>
      onPhase?.(`Taking notes on every source — ${done} of ${textual.length}…`);
    phase();
    const perSource = await mapPool(
      textual.map((src, i) => ({ src, i })),
      settings.provider === "local" ? 1 : SOURCE_POOL,
      async ({ src, i }) => {
        const text = sourceText(src);
        const skip = text.length > planned[i] && planned[i] < MIN_CONDENSED_NOTES;
        const notes = skip ? text.slice(0, planned[i]) : await sourceNotes(src, settings, acc, signal);
        done++;
        phase();
        return notes;
      }
    );
    // Too long together (a very big notebook, or a small local window):
    // shorten the longest sources' notes to their share; every source stays in.
    const shares = shareNotes(perSource.map((t) => t.length), room);
    const fitted = await mapPool(
      perSource.map((text, i) => ({ text, i })),
      condensePool(settings),
      async ({ text, i }) => {
        const share = shares[i];
        if (text.length <= share) return text;
        if (share < MIN_CONDENSED_NOTES) return text.slice(0, share);
        return (await condenseTo([{ label: textual[i].title, text }], settings, share, acc, signal)).slice(0, share);
      }
    );
    const notes = textual.map((s, i) => `${notesHeading(s.title)}${fitted[i]}`).join("\n\n");
    try {
      await setSetting(cacheKey, JSON.stringify({ sig, notes }));
    } catch {
      /* caching is best-effort */
    }
    return notes;
  } finally {
    void recordAccumulated("studio", settings.provider, noteModel(settings), acc);
  }
}

/**
 * Notes in progress, so parallel Studio jobs share one pass instead of each
 * running it. `waiters` counts the jobs still wanting it: the pass stops
 * only when the last of them is cancelled. (Notes already finished for a
 * source are kept either way.)
 */
const condensing = new Map<string, { work: Promise<string>; ctrl: AbortController; waiters: number }>();

/**
 * Notes on every source of the notebook, under its title, at most
 * `targetChars` long. `signal` cancels this caller's wait; the shared pass
 * stops once no caller is left.
 */
export async function notebookNotes(
  notebookId: string,
  sources: Source[],
  settings: Settings,
  targetChars: number,
  onPhase?: (phase: string) => void,
  signal?: AbortSignal
): Promise<string> {
  throwIfAborted(signal);
  const key = `${notebookId}:${notebookSignature(sources)}#${targetChars}`;
  let run = condensing.get(key);
  if (run) {
    onPhase?.("Waiting for the source notes another tool is writing…");
  } else {
    const ctrl = new AbortController();
    const started = {
      work: notebookNotesOnce(notebookId, sources, settings, targetChars, onPhase, ctrl.signal),
      ctrl,
      waiters: 0,
    };
    condensing.set(key, started);
    void started.work
      .catch(() => {})
      .finally(() => {
        if (condensing.get(key) === started) condensing.delete(key);
      });
    run = started;
  }
  const mine = run;
  mine.waiters++;
  try {
    return await untilAborted(mine.work, signal);
  } finally {
    // Nobody left to use it: stop paying for it, and let the next job start fresh.
    if (--mine.waiters === 0) {
      mine.ctrl.abort();
      if (condensing.get(key) === mine) condensing.delete(key);
    }
  }
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
}

/** `work`, or an AbortError as soon as `signal` fires (the work itself carries on). */
function untilAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
