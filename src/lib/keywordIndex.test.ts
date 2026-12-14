import { describe, expect, it, vi } from "vitest";
import { buildKeywordIndex, decodeVector, encodeVector, tokenize } from "./keywordIndex";
import { ALL_NOTEBOOKS } from "./fixtures/notebooks";

vi.mock("../platform", () => ({ platform: {} }));
vi.mock("./db", () => ({ sourceText: (s: { content: string }) => s.content, uid: () => "id" }));
vi.mock("./media", () => ({ ensureMediaText: async () => {} }));
vi.mock("./settings", () => ({ activeKey: () => "", loadSettings: async () => ({}) }));

const { chunkText, retrievalOrder } = await import("./rag");

const cos = (a: ArrayLike<number>, b: ArrayLike<number>) => {
  let d = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    d += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return d / Math.sqrt(na * nb);
};

describe("keyword index", () => {
  const nb = ALL_NOTEBOOKS[2](); // bar prep: ~2.9M characters
  const rows = nb.sources.flatMap((s, si) =>
    chunkText(s.text).map((c) => ({ id: `${si}:${c.seq}`, source_id: s.title, notebook_id: "nb", seq: c.seq, page: c.page, text: c.text, has_embedding: 0 }))
  );
  const question = "When is a prior inconsistent statement admissible under the Calloway exception?";

  it("ranks exactly as searching every passage afresh did", () => {
    const index = buildKeywordIndex(rows.map((r) => r.text));
    const before = retrievalOrder(rows, null, question).scored.map((x) => [x.c.id, x.score]);
    const after = retrievalOrder(rows, null, question, index.score(question)).scored.map((x) => [x.c.id, x.score]);
    expect(after).toEqual(before);
  });

  it("answers a question many times faster once built", () => {
    const index = buildKeywordIndex(rows.map((r) => r.text));
    let t = performance.now();
    retrievalOrder(rows, null, question);
    const old = performance.now() - t;
    t = performance.now();
    retrievalOrder(rows, null, question, index.score(question));
    const now = performance.now() - t;
    console.info(`keyword search, ${rows.length} passages: ${old.toFixed(0)} ms before, ${now.toFixed(1)} ms with the kept index`);
    expect(now).toBeLessThan(old / 3);
  });
});

describe("words in any language", () => {
  it("keeps English as it was", () => {
    expect(tokenize("The Calloway rule, §4.2: don't a b")).toEqual(["the", "calloway", "rule", "don"]);
    expect(tokenize("The Calloway rule, 42")).toEqual(["the", "calloway", "rule", "42"]);
  });

  it("finds accented words with or without their accents, and other alphabets", () => {
    expect(tokenize("Le Résumé")).toEqual(["le", "resume"]);
    expect(tokenize("Ошибка первого рода")).toEqual(["ошибка", "первого", "рода"]);
    expect(tokenize("한국어 문법")).toEqual(["한국어", "문법"]);
    expect(tokenize("de\uFB01nition")).toEqual(["definition"]);
  });

  it("searches scripts written without spaces", () => {
    expect(tokenize("光合作用ATP")).toEqual(["atp", "光合", "合作", "作用"]);
    const index = buildKeywordIndex(["细胞呼吸发生在线粒体。", "光合作用发生在叶绿体。", "The mitochondrion."]);
    const s = index.score("什么是光合作用？");
    expect(s[1]).toBeGreaterThan(s[0]);
    expect(s[2]).toBe(0);
  });
});

describe("stored vectors", () => {
  it("are about 13× smaller and keep cosine similarity within 1%", () => {
    const rand = (seed: number) => Array.from({ length: 512 }, (_, i) => Math.sin(seed * 9.1 + i * 1.7) * Math.cos(i * seed));
    const a = rand(1);
    const b = rand(2).map((x, i) => x * 0.6 + a[i] * 0.4);
    const ea = encodeVector(a);
    expect(ea.length).toBe(691);
    expect(JSON.stringify(a).length / ea.length).toBeGreaterThan(10);
    const da = decodeVector(ea)!;
    const db = decodeVector(encodeVector(b))!;
    expect(Math.abs(cos(da, db) - cos(a, b))).toBeLessThan(0.01);
  });

  it("still reads the old JSON form, and nothing from garbage", () => {
    expect(Array.from(decodeVector("[0.5,-1,2]")!)).toEqual([0.5, -1, 2]);
    expect(decodeVector("not a vector")).toBeNull();
  });
});
