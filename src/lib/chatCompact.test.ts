// @vitest-environment jsdom
/** Chat compaction: what gets folded and when, the summarizer's input, and a long chat simulated turn by turn. */
import { describe, expect, it, vi } from "vitest";
import type { ChatMessage, Settings } from "./types";

vi.mock("../platform", () => ({ platform: { kind: "desktop" } }));
vi.mock("./db", () => ({ sourceText: (s: { content: string }) => s.content }));
const calls: { content: string }[][] = [];
vi.mock("./llm", async (orig) => ({
  ...(await orig<typeof import("./llm")>()),
  complete: vi.fn(async (opts: { messages: { content: string }[] }) => {
    calls.push(opts.messages);
    return `summary #${calls.length}`;
  }),
}));

const { afterSummary, compactNote, compactRequest, foldBatches, foldIntoSummary, foldText, MIN_FOLD, summaryPrompt, toFold } = await import(
  "./chatCompact"
);
const { selectChatHistory } = await import("../components/ChatPanel");

const msg = (i: number, content = `message ${i} ${"w".repeat(300)}`): ChatMessage => ({
  id: `m${i}`,
  notebook_id: "nb",
  chat_id: "c",
  role: i % 2 ? "assistant" : "user",
  content,
  created_at: 1000 + i,
});

describe("afterSummary / toFold", () => {
  const all = Array.from({ length: 10 }, (_, i) => msg(i));
  it("keeps the messages newer than the summary", () => {
    expect(afterSummary(all, 0)).toHaveLength(10);
    expect(afterSummary(all, 1004).map((m) => m.id)).toEqual(["m5", "m6", "m7", "m8", "m9"]);
  });
  it("folds what left the window, once enough has", () => {
    expect(toFold(all, 3).map((m) => m.id)).toEqual(["m0", "m1", "m2", "m3", "m4", "m5", "m6"]);
    expect(toFold(all, 10 - (MIN_FOLD - 1))).toEqual([]);
    expect(toFold(all, 10)).toEqual([]);
  });
});

describe("what the summarizer reads", () => {
  it("labels speakers and drops pictures", () => {
    const t = foldText(msg(0, "What is ![x](data:image/png;base64,AAAA) this?"));
    expect(t.startsWith("Student: What is")).toBe(true);
    expect(t).not.toContain("base64");
    expect(foldText(msg(1, "It's a cell."))).toBe("BrewLM: It's a cell.");
  });
  it("cuts a very long message in the middle, keeping both ends", () => {
    const t = foldText(msg(1, `START ${"x".repeat(20_000)} END`));
    expect(t.length).toBeLessThan(6_100);
    expect(t).toContain("START");
    expect(t).toContain("END");
    expect(t).toContain("[…]");
  });
  it("splits into calls and keeps only the newest part of a huge backlog", () => {
    const long = Array.from({ length: 60 }, (_, i) => msg(i, `m${i} ${"y".repeat(5_000)}`));
    const batches = foldBatches(long);
    const flat = batches.flat();
    expect(batches.length).toBeGreaterThan(1);
    for (const b of batches) expect(b.join("").length).toBeLessThanOrEqual(40_000 + 6_000);
    // The newest message is in; the oldest ones aren't.
    expect(flat[flat.length - 1]).toContain("m59 ");
    expect(flat.some((t) => t.includes("m0 "))).toBe(false);
    expect(flat.join("").length).toBeLessThanOrEqual(80_000);
  });
  it("asks for a merged summary that keeps standing instructions", () => {
    const [sys, user] = compactRequest("- Covered: mitosis", ["Student: explain meiosis", "BrewLM: Meiosis is…"]);
    expect(sys.content).toMatch(/standing instructions/);
    expect(user.content).toContain("- Covered: mitosis");
    expect(user.content).toContain("Student: explain meiosis");
    expect(compactRequest("", ["Student: hi"])[1].content).toContain("(none yet)");
  });
  it("labels the summary for the chat model and quotes it in /compact's note", () => {
    expect(summaryPrompt("- a")).toMatch(/^Summary of the earlier part of this conversation/);
    expect(compactNote("- a\n- b", 12)).toContain("12 earlier messages");
    expect(compactNote("- a\n- b", 12)).toContain("> - a\n> - b");
    expect(compactNote("- a", 1)).toContain("1 earlier message stay");
  });
});

describe("foldIntoSummary", () => {
  it("runs one call per batch, each building on the last summary", async () => {
    calls.length = 0;
    const settings = { provider: "openai", model: "gpt-x", openaiKey: "k", thinking: "off", maxOutput: null } as unknown as Settings;
    const msgs = Array.from({ length: 20 }, (_, i) => msg(i, `m${i} ${"z".repeat(5_000)}`));
    const out = await foldIntoSummary(settings, "old summary", msgs);
    expect(calls.length).toBe(foldBatches(msgs).length);
    expect(calls[0][1].content).toContain("old summary");
    expect(calls[1][1].content).toContain("summary #1");
    expect(out).toBe(`summary #${calls.length}`);
  });
});

describe("a long chat, turn by turn", () => {
  it("never loses a message, folds in groups, and keeps the history's start stable between folds", () => {
    let upto = 0;
    const all: ChatMessage[] = [];
    const folds: number[] = [];
    const starts: string[] = [];
    for (let i = 0; i < 120; i += 2) {
      // Send: the summary covers up to `upto`, the window the rest.
      all.push(msg(i));
      const visible = afterSummary(all, upto);
      const sent = selectChatHistory(visible);
      // Everything not in the window is in the summary: no gap.
      const first = sent[0];
      expect(visible.indexOf(first)).toBe(0 + (visible.length - sent.length));
      if (visible.length !== sent.length) throw new Error(`message ${visible[0].id} was dropped without being summarized`);
      starts.push(first.id);
      // The reply lands, then compaction runs for the next message.
      all.push(msg(i + 1));
      const after = afterSummary(all, upto);
      const keep = selectChatHistory([...after, msg(9999)]).length - 1;
      const fold = toFold(after, keep);
      if (fold.length) {
        folds.push(fold.length);
        upto = fold[fold.length - 1].created_at;
      }
    }
    expect(folds.length).toBeGreaterThan(3);
    for (const n of folds) expect(n).toBeGreaterThanOrEqual(MIN_FOLD);
    // The history starts at the same message for several sends in a row.
    let runs = 0;
    for (let i = 1; i < starts.length; i++) if (starts[i] !== starts[i - 1]) runs++;
    expect(runs).toBeLessThanOrEqual(folds.length);
    expect(starts.length / (runs + 1)).toBeGreaterThanOrEqual(3);
  });
});
