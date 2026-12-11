// Temporary chats save nothing: db.ts on the real schema and the SQLite build
// the web app uses (as in chunkStore.test.ts).
import sqlite3InitModule, { type Database } from "@sqlite.org/sqlite-wasm";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { SqlDb } from "../platform/types";

let raw: Database;
function binds(sql: string, bind?: unknown[]) {
  if (!bind?.length) return undefined;
  const values = bind.map((v) => (typeof v === "boolean" ? (v ? 1 : 0) : v === undefined ? null : v));
  if (!/\$\d/.test(sql)) return values;
  const named: Record<string, unknown> = {};
  values.forEach((v, i) => {
    if (new RegExp(`\\$${i + 1}(?!\\d)`).test(sql)) named[`$${i + 1}`] = v;
  });
  return named;
}
const sqlDb: SqlDb = {
  execute: async (sql, bind) => {
    raw.exec({ sql, bind: binds(sql, bind) as never });
    return { rowsAffected: raw.changes(), lastInsertId: 0 } as never;
  },
  select: async <T,>(sql: string, bind?: unknown[]) => raw.selectObjects(sql, binds(sql, bind) as never) as T,
  close: async () => true,
};
vi.mock("../platform", () => ({
  platform: { kind: "desktop", openDb: async () => sqlDb, kv: { get: async () => null, set: async () => {}, delete: async () => {} } },
}));

const db = await import("./db");
const { isTempId, newTempId } = await import("./tempChat");

const count = (table: string) => (raw.selectObjects(`SELECT COUNT(*) AS n FROM ${table}`)[0].n as number);

describe("temporary chats", () => {
  beforeAll(async () => {
    const sqlite3 = await sqlite3InitModule();
    raw = new sqlite3.oo1.DB(":memory:");
    await db.getDb();
  });

  it("tells temporary ids apart", () => {
    expect(isTempId(newTempId())).toBe(true);
    expect(isTempId(crypto.randomUUID())).toBe(false);
    expect(isTempId(null)).toBe(false);
  });

  it("keeps nothing: no messages, reasoning, look-ups or notebook changes", async () => {
    const nb = await db.createNotebook("Bio");
    const before = raw.selectObjects("SELECT updated_at FROM notebooks")[0].updated_at;
    const outbox = count("sync_outbox");
    const chat = newTempId();
    const user = await db.addMessage(chat, nb.id, "user", "secret question");
    const reply = await db.addMessage(chat, nb.id, "assistant", "secret answer");
    expect(user).toMatchObject({ chat_id: chat, role: "user", content: "secret question" });
    expect(isTempId(reply.id)).toBe(true);
    await db.setMessageReasoning(reply.id, "thinking");
    await db.setMessageSteps(reply.id, [{ label: "Searched", ok: true }]);
    await db.touchChat(chat);
    await db.renameChat(chat, "x");
    expect(count("messages")).toBe(0);
    expect(count("message_reasoning")).toBe(0);
    expect(count("message_steps")).toBe(0);
    expect(count("sync_outbox")).toBe(outbox);
    expect(raw.selectObjects("SELECT updated_at FROM notebooks")[0].updated_at).toBe(before);
    expect(await db.listMessages(chat)).toEqual([]);
    expect(await db.listReasoning(chat)).toEqual({});
    expect(await db.listSteps(chat)).toEqual({});
  });

  it("keeps a chat's compaction summary, but never a temporary one's", async () => {
    const nb = await db.createNotebook("Law");
    const chat = await db.createChat(nb.id);
    const before = raw.selectObjects("SELECT updated_at FROM chats WHERE id = '" + chat.id + "'")[0].updated_at;
    expect(await db.getChatSummary(chat.id)).toEqual({ text: "", upto: 0 });
    await db.setChatSummary(chat.id, { text: "- consideration", upto: 42 });
    expect(await db.getChatSummary(chat.id)).toEqual({ text: "- consideration", upto: 42 });
    // Housekeeping: the chat doesn't jump to the top of Recent chats.
    expect(raw.selectObjects("SELECT updated_at FROM chats WHERE id = '" + chat.id + "'")[0].updated_at).toBe(before);
    const temp = newTempId();
    await db.setChatSummary(temp, { text: "secret", upto: 1 });
    expect(await db.getChatSummary(temp)).toEqual({ text: "", upto: 0 });
    expect(raw.selectObjects("SELECT COUNT(*) AS n FROM chats WHERE summary = 'secret'")[0].n).toBe(0);
  });

  it("still saves ordinary chats", async () => {
    const nb = await db.createNotebook("Chem");
    const chat = await db.createChat(nb.id);
    await db.addMessage(chat.id, nb.id, "user", "kept");
    expect((await db.listMessages(chat.id)).map((m) => m.content)).toEqual(["kept"]);
  });
});
