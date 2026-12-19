/**
 * Small edits to an Interactive page: the model answers a Fix or a revision
 * with SEARCH/REPLACE blocks instead of the whole 20–55 KB page, so a one-line
 * fix takes seconds instead of minutes. A block that can't be placed with
 * certainty (no match, or more than one) fails the whole edit, and the caller
 * falls back to a full rewrite — a half-applied edit would be worse than none.
 */

export interface Patch {
  search: string;
  replace: string;
}

const OPEN = /^<{5,}\s*SEARCH\s*$/;
const SPLIT = /^={5,}\s*$/;
const CLOSE = /^>{5,}\s*REPLACE\s*$/;

/** Whether a reply is (or starts out as) SEARCH/REPLACE blocks rather than a page. */
export const looksLikePatches = (reply: string) => /^\s*<{5,}\s*SEARCH\s*$/m.test(reply);

/**
 * The blocks in a reply, in order. Null when there are none or the reply was
 * cut off inside one — applying the blocks before it would leave the edit half done.
 */
export function parsePatches(reply: string): Patch[] | null {
  const out: Patch[] = [];
  let mode: "out" | "search" | "replace" = "out";
  let search: string[] = [];
  let replace: string[] = [];
  for (const line of reply.replace(/\r\n?/g, "\n").split("\n")) {
    const t = line.trim();
    if (mode === "out") {
      if (OPEN.test(t)) {
        mode = "search";
        search = [];
        replace = [];
      }
    } else if (mode === "search") {
      if (SPLIT.test(t)) mode = "replace";
      else search.push(line);
    } else if (CLOSE.test(t)) {
      out.push({ search: search.join("\n"), replace: replace.join("\n") });
      mode = "out";
    } else {
      replace.push(line);
    }
  }
  return mode === "out" && out.length > 0 ? out : null;
}

/**
 * Replace the one place `search` matches: exactly first, then line by line
 * ignoring each line's indentation and trailing spaces (models often re-indent
 * what they copy). Null when it matches nowhere or in more than one place.
 */
function replaceOnce(doc: string, search: string, replace: string): string | null {
  const at = doc.indexOf(search);
  if (at >= 0) {
    if (doc.indexOf(search, at + 1) >= 0) return null;
    return doc.slice(0, at) + replace + doc.slice(at + search.length);
  }
  const want = search.split("\n").map((l) => l.trim());
  while (want.length && !want[0]) want.shift();
  while (want.length && !want[want.length - 1]) want.pop();
  if (want.length === 0) return null;
  const lines = doc.split("\n");
  let found = -1;
  for (let k = 0; k + want.length <= lines.length; k++) {
    let ok = true;
    for (let j = 0; j < want.length; j++) {
      if (lines[k + j].trim() !== want[j]) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    if (found >= 0) return null;
    found = k;
  }
  if (found < 0) return null;
  return [...lines.slice(0, found), ...replace.split("\n"), ...lines.slice(found + want.length)].join("\n");
}

/** The page with every block applied in order, or null if any block can't be placed. */
export function applyPatches(doc: string, patches: Patch[]): string | null {
  let out = doc;
  for (const p of patches) {
    if (!p.search.trim()) return null;
    const next = replaceOnce(out, p.search, p.replace);
    if (next === null) return null;
    out = next;
  }
  return out;
}
