// @vitest-environment jsdom
/** Chat history trimmed in steps (ChatPanel selectChatHistory), so it starts the same way for several turns. */
import { describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "./types";

vi.mock("../platform", () => ({ platform: { kind: "desktop" } }));
vi.mock("./db", () => ({ sourceText: (s: { content: string }) => s.content }));

const { selectChatHistory } = await import("../components/ChatPanel");

const msgs = (n: number, chars = 300): ChatMessage[] =>
  Array.from({ length: n }, (_, i) => ({ id: `m${i}`, notebook_id: "nb", chat_id: "c", role: i % 2 ? "assistant" : "user", content: `${i} ${"w".repeat(chars)}`, created_at: i }));

/** The plain rule: the newest 16 messages within the budget. */
const plain = (all: ChatMessage[], max: number) => {
  const out: ChatMessage[] = [];
  let left = max;
  for (const m of all.slice(-16).reverse()) {
    if (out.length && m.content.length > left) break;
    out.unshift(m);
    left -= m.content.length;
  }
  return out;
};

describe("selectChatHistory", () => {
  it("never keeps less than the plain rule", () => {
    for (const n of [1, 10, 16, 17, 25, 40, 77]) {
      for (const chars of [100, 1500, 6000]) {
        const all = msgs(n, chars);
        const kept = selectChatHistory(all, 24_000).map((m) => m.id);
        for (const m of plain(all, 24_000)) expect(kept).toContain(m.id);
        expect(kept.at(-1)).toBe(all.at(-1)!.id);
      }
    }
  });

  it("starts at the same message for several turns in a row, where the plain rule moves every turn", () => {
    const firsts = (pick: (all: ChatMessage[]) => ChatMessage[]) =>
      Array.from({ length: 16 }, (_, t) => pick(msgs(30 + t * 2))[0].id);
    const stepped = firsts((all) => selectChatHistory(all, 24_000));
    const moving = firsts((all) => plain(all, 24_000));
    expect(new Set(moving).size).toBe(16);
    expect(new Set(stepped).size).toBeLessThanOrEqual(5);
  });

  it("keeps the plain rule for small local windows", () => {
    const all = msgs(40);
    expect(selectChatHistory(all, 6000).map((m) => m.id)).toEqual(plain(all, 6000).map((m) => m.id));
  });
});
