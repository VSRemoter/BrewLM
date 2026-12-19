/**
 * Where English words may break across lines, from TeX's own US English
 * hyphenation patterns (Liang's algorithm, the "hyphen" package). Used only
 * for English text: patterns for one language hyphenate another badly, and a
 * line without a break is better than a wrong one. Loaded on first use.
 */

type Hyphenate = (word: string) => string;

let loaded: Promise<Hyphenate> | null = null;

export function loadHyphenator(): Promise<Hyphenate> {
  loaded ??= import("hyphen/en-us").then((m) => {
    const mod = (m as unknown as { default?: { hyphenateSync: Hyphenate }; hyphenateSync?: Hyphenate });
    const fn = mod.hyphenateSync ?? mod.default?.hyphenateSync;
    if (!fn) throw new Error("hyphenation patterns didn't load");
    return fn;
  });
  return loaded;
}

/** Whether a sample of the text reads as English (common short words make up a good share of it). */
export function looksEnglish(text: string): boolean {
  const words = text.toLowerCase().match(/[a-zÀ-ɏ']+/g) ?? [];
  if (words.length < 20) return /^[\x00-\x7F]*$/.test(text);
  const common = new Set(["the", "and", "of", "to", "a", "in", "is", "that", "for", "it", "as", "with", "on", "are", "be", "this", "by", "or", "an", "from", "at", "which", "can", "not", "you", "your", "was", "has", "have"]);
  const hits = words.filter((w) => common.has(w)).length;
  return hits / words.length > 0.12;
}

/**
 * Code-point offsets where `word` may break, at least two letters from its
 * start and three from its end (TeX's \lefthyphenmin and \righthyphenmin).
 */
export function hyphenPoints(hyphenate: Hyphenate, word: string): number[] {
  if (word.length < 5 || !/^[A-Za-zÀ-ɏ]+$/.test(word)) return [];
  const marked = hyphenate(word);
  const points: number[] = [];
  let at = 0;
  for (const ch of marked) {
    if (ch === "­") points.push(at);
    else at++;
  }
  return points.filter((p) => p >= 2 && p <= at - 3);
}
