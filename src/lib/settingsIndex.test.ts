import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { markMatches, searchSettings, SETTINGS_INDEX } from "./settingsIndex";

const DIR = join(__dirname, "../components/settings");
const sources = readdirSync(DIR)
  .filter((f) => f.endsWith(".tsx"))
  .map((f) => ({ file: f, text: readFileSync(join(DIR, f), "utf8") }));

/** Each `<Row …>` opening tag, read up to its closing `>` outside any `{…}`. */
function rowTags(text: string): string[] {
  const tags: string[] = [];
  for (const m of text.matchAll(/<Row\s/g)) {
    let depth = 0;
    let i = m.index!;
    for (; i < text.length; i++) {
      const c = text[i];
      if (c === "{") depth++;
      else if (c === "}") depth--;
      else if (c === ">" && depth === 0) break;
    }
    tags.push(text.slice(m.index!, i + 1));
  }
  return tags;
}

const anchors = new Set(
  sources.flatMap(({ text }) => [...text.matchAll(/\b(?:data-)?setting="([a-z0-9.-]+)"/g)].map((m) => m[1]))
);
const ids = SETTINGS_INDEX.map((e) => e.id);

describe("settings search index", () => {
  it("has an entry for every setting row, and a row for every entry", () => {
    expect([...anchors].filter((a) => !ids.includes(a)), "rows with no index entry").toEqual([]);
    expect(ids.filter((id) => !anchors.has(id)), "index entries with no row").toEqual([]);
  });

  it("anchors every Row that has a label", () => {
    const bare = sources.flatMap(({ file, text }) =>
      rowTags(text)
        .filter((t) => !/\bsetting=/.test(t) && !/\blabel=""/.test(t))
        .map((t) => `${file}: ${t.replace(/\s+/g, " ").slice(0, 80)}`)
    );
    expect(bare).toEqual([]);
  });

  it("has unique ids, and groups and fallbacks that exist", () => {
    expect(new Set(ids).size).toBe(ids.length);
    const groups = new Set(
      sources.flatMap(({ text }) => [...text.matchAll(/<Disclosure\s+id="([^"]+)"|<Disclosure\s[^>]*?\bid="([^"]+)"/gs)].map((m) => m[1] ?? m[2]))
    );
    for (const e of SETTINGS_INDEX) {
      if (e.within) expect(groups, `${e.id} within`).toContain(e.within);
      if (e.fallback) expect(ids, `${e.id} fallback`).toContain(e.fallback);
    }
  });
});

describe("searchSettings", () => {
  const top = (q: string, n = 3) => searchSettings(q).slice(0, n).map((h) => h.entry.id);
  const all = (q: string) => searchSettings(q).map((h) => h.entry.id);

  it("finds settings by label, synonyms and section", () => {
    expect(top("text size", 1)).toEqual(["text-size"]);
    expect(all("dark")).toContain("theme");
    expect(all("dark")).toContain("match-system");
    expect(all("mic")).toContain("keep-recordings");
    expect(all("microphone")).toContain("keep-recordings");
    expect(all("delete")).toEqual(expect.arrayContaining(["auto-empty-trash", "factory-reset"]));
    expect(all("storage")).toEqual(expect.arrayContaining(["keep-recordings", "database", "largest-items"]));
    expect(top("api key", 1)).toEqual(["ai-api-key"]);
    expect(all("data & storage").length).toBeGreaterThan(5);
  });

  it("needs every word to match, at the start of a word", () => {
    expect(all("zzzz")).toEqual([]);
    expect(all("theme zzzz")).toEqual([]);
    // "mic" is in "dynamic" and "academic", but those don't count.
    expect(all("mic").every((id) => SETTINGS_INDEX.find((e) => e.id === id)!.keywords?.includes("mic"))).toBe(true);
  });

  it("leaves out settings the caller hides", () => {
    expect(all("database")).toContain("database");
    expect(searchSettings("database", (e) => !e.desktop).map((h) => h.entry.id)).not.toContain("database");
  });

  it("returns nothing for an empty query", () => {
    expect(searchSettings("   ")).toEqual([]);
  });
});

describe("markMatches", () => {
  it("bolds query words at the start of words", () => {
    expect(markMatches("Keep audio & video recordings", ["rec", "aud"])).toEqual([
      { text: "Keep ", hit: false },
      { text: "aud", hit: true },
      { text: "io & video ", hit: false },
      { text: "rec", hit: true },
      { text: "ordings", hit: false },
    ]);
    expect(markMatches("Dynamic", ["mic"])).toEqual([{ text: "Dynamic", hit: false }]);
  });
});
