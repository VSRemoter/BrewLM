import { describe, expect, it } from "vitest";
import { applyPatches, looksLikePatches, parsePatches } from "./pagePatch";

const PAGE = `<!DOCTYPE html>
<html><head><style>
  .a { color: red; }
</style></head>
<body>
<script>
  (function () {
    const el = document.getElementById("x");
    el.textContent = "hi";
  })();
</script>
</body></html>`;

const block = (search: string, replace: string) => `<<<<<<< SEARCH\n${search}\n=======\n${replace}\n>>>>>>> REPLACE`;

describe("parsePatches", () => {
  it("reads blocks in order and ignores text around them", () => {
    const reply = `Here's the fix:\n${block("a", "b")}\n\n${block("c\nd", "")}\nDone.`;
    expect(parsePatches(reply)).toEqual([
      { search: "a", replace: "b" },
      { search: "c\nd", replace: "" },
    ]);
    expect(looksLikePatches(reply)).toBe(true);
  });

  it("gives nothing for a page, or a reply cut off inside a block", () => {
    expect(parsePatches(PAGE)).toBeNull();
    expect(looksLikePatches(PAGE)).toBe(false);
    expect(parsePatches(`${block("a", "b")}\n<<<<<<< SEARCH\nc\n=======\nd`)).toBeNull();
  });
});

describe("applyPatches", () => {
  it("replaces an exact match", () => {
    const out = applyPatches(PAGE, [{ search: "color: red;", replace: "color: var(--ink);" }]);
    expect(out).toContain(".a { color: var(--ink); }");
  });

  it("matches lines copied with different indentation", () => {
    const search = `const el = document.getElementById("x");\nel.textContent = "hi";`;
    const replace = `    const el = document.getElementById("x");\n    if (el) el.textContent = "hi";`;
    const out = applyPatches(PAGE, [{ search, replace }]);
    expect(out).toContain(`    if (el) el.textContent = "hi";`);
    expect(out).not.toContain(`    el.textContent = "hi";`);
  });

  it("applies blocks in order, each to the result of the last", () => {
    const out = applyPatches(PAGE, [
      { search: `"hi"`, replace: `"hello"` },
      { search: `"hello"`, replace: `"hey"` },
    ]);
    expect(out).toContain(`"hey"`);
  });

  it("refuses the whole edit when a block matches nowhere, twice, or is empty", () => {
    expect(applyPatches(PAGE, [{ search: `"hi"`, replace: "1" }, { search: "nope", replace: "2" }])).toBeNull();
    expect(applyPatches(PAGE, [{ search: "html", replace: "x" }])).toBeNull();
    expect(applyPatches(PAGE, [{ search: "  \n ", replace: "x" }])).toBeNull();
  });
});
