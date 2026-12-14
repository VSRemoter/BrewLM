/**
 * Keyword search (BM25) over a notebook's passages, built once and reused.
 *
 * Ranking used to tokenize every passage of the notebook on every message:
 * about half a second on the app's main thread for a ten-textbook notebook,
 * plus reading all of their text out of the database first. Now a notebook's
 * passages are read and indexed once, kept while the notebook's passages
 * stay the same (rag.ts notebookChunks), and each message only looks up the
 * words it uses. Scores are the same as before, to the last digit.
 *
 * Also: the compact form search vectors are stored in (encodeVector), about
 * 13× smaller than the JSON they used to be kept as.
 */

/** Scripts written without spaces between words. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]+/u;
const UNSPACED_RUNS = new RegExp(UNSPACED, "gu");

/**
 * Words of two or more letters or digits, lowercased, in any alphabet.
 * Accents are dropped, so “resume” finds “résumé” (and a PDF's ﬁ ligature
 * reads as “fi”). Chinese, Japanese, Thai and other scripts written without
 * spaces become overlapping pairs of characters, the usual way to search them
 * without a dictionary. Keyword search is all a local setup with no embedding
 * model has, so it can't only work for English.
 */
export function tokenize(t: string): string[] {
  // eslint-disable-next-line no-control-regex
  if (!/[^\x00-\x7f]/.test(t)) return t.toLowerCase().match(/[a-z0-9]{2,}/g) ?? [];
  const folded = t.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").normalize("NFC").toLowerCase();
  const out: string[] = [];
  for (const word of folded.match(/[\p{L}\p{N}\p{M}]+/gu) ?? []) {
    if (!UNSPACED.test(word)) {
      if (word.length > 1) out.push(word);
      continue;
    }
    for (const part of word.split(UNSPACED)) if (part.length > 1) out.push(part);
    for (const [run] of word.matchAll(UNSPACED_RUNS)) {
      const chars = [...run];
      if (chars.length === 1) out.push(run);
      for (let i = 0; i + 1 < chars.length; i++) out.push(chars[i] + chars[i + 1]);
    }
  }
  return out;
}

const K1 = 1.5;
const B = 0.75;

export interface KeywordIndex {
  /** Documents indexed. */
  size: number;
  /** BM25 score of every document for `query`, by position (0 where no word matches). */
  score(query: string): Float64Array;
}

/** Index `docs` for BM25. Postings are kept flat: [doc, count, doc, count…] per word. */
export function buildKeywordIndex(docs: string[]): KeywordIndex {
  const n = docs.length;
  const lengths = new Uint32Array(n);
  const postings = new Map<string, number[]>();
  let total = 0;
  for (let d = 0; d < n; d++) {
    const toks = tokenize(docs[d]);
    lengths[d] = toks.length;
    total += toks.length;
    const tf = new Map<string, number>();
    for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
    for (const [t, f] of tf) {
      const list = postings.get(t);
      if (list) list.push(d, f);
      else postings.set(t, [d, f]);
    }
  }
  const avgdl = total / Math.max(1, n);
  return {
    size: n,
    score(query: string): Float64Array {
      const out = new Float64Array(n);
      for (const term of new Set(tokenize(query))) {
        const list = postings.get(term);
        if (!list) continue;
        const df = list.length / 2;
        const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
        for (let i = 0; i < list.length; i += 2) {
          const d = list[i];
          const f = list[i + 1];
          out[d] += (idf * (f * (K1 + 1))) / (f + K1 * (1 - B + (B * lengths[d]) / avgdl));
        }
      }
      return out;
    },
  };
}

/* ------------------------------ stored vectors ----------------------------- */

const PREFIX = "q8:";

/**
 * A search vector as stored text: "q8:" and base64 of its scale (a 32-bit
 * float) followed by one signed byte per dimension. 512 dimensions take 688
 * characters instead of about 10,000 as JSON, and ranking is unchanged in
 * practice (cosine similarity moves by well under 1%).
 */
export function encodeVector(v: ArrayLike<number>): string {
  let max = 0;
  for (let i = 0; i < v.length; i++) max = Math.max(max, Math.abs(v[i]));
  const scale = max / 127 || 1;
  const bytes = new Uint8Array(4 + v.length);
  new DataView(bytes.buffer).setFloat32(0, scale, true);
  for (let i = 0; i < v.length; i++) bytes[4 + i] = Math.round(v[i] / scale) & 0xff;
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return PREFIX + btoa(bin);
}

/** A stored search vector, compact or JSON (older rows); null when it can't be read. */
export function decodeVector(s: string): Float32Array | null {
  try {
    if (s.startsWith(PREFIX)) {
      const bin = atob(s.slice(PREFIX.length));
      if (bin.length < 5) return null;
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const scale = new DataView(bytes.buffer).getFloat32(0, true);
      const q = new Int8Array(bytes.buffer, 4);
      const out = new Float32Array(q.length);
      for (let i = 0; i < q.length; i++) out[i] = q[i] * scale;
      return out;
    }
    const arr = JSON.parse(s) as unknown;
    return Array.isArray(arr) ? Float32Array.from(arr as number[]) : null;
  } catch {
    return null;
  }
}

/** Whether a stored vector is still in the old JSON form (compactStoredEmbeddings rewrites those). */
export const isJsonVector = (s: string) => s.startsWith("[");
