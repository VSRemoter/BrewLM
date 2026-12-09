// replaceChunks on the real schema (db.ts) and SQLite build the web app uses,
// with plugin-sql's `$n` placeholders bound as platform/webDbWorker.ts does.
import sqlite3InitModule, { type Database } from "@sqlite.org/sqlite-wasm";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { SqlDb } from "../platform/types";
import type { SourceChunk } from "./types";

let raw: Database;
/** Statements run, to count round trips. */
const executed: string[] = [];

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
    executed.push(sql);
    raw.exec({ sql, bind: binds(sql, bind) as never });
    return { rowsAffected: raw.changes(), lastInsertId: 0 } as never;
  },
  select: async <T,>(sql: string, bind?: unknown[]) => raw.selectObjects(sql, binds(sql, bind) as never) as T,
  close: async () => true,
};

vi.mock("../platform", () => ({
  platform: { kind: "desktop", openDb: async () => sqlDb, kv: { get: async () => null, set: async () => {}, delete: async () => {} } },
}));

const { getDb, replaceChunks } = await import("./db");

beforeAll(async () => {
  const sqlite3 = await sqlite3InitModule();
  raw = new sqlite3.oo1.DB(":memory:");
  await getDb();
});

const chunks = (source: string, count: number, tag: string): SourceChunk[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `${source}-${tag}-${i}`,
    source_id: source,
    notebook_id: "nb",
    seq: i,
    page: i % 3 === 0 ? null : i,
    text: `chunk ${i} of ${source} — it's "quoted" $1 text`,
    embedding: i % 2 ? JSON.stringify([i, 0.5]) : "",
  }));

const rows = (source: string) =>
  raw.selectObjects("SELECT * FROM source_chunks WHERE source_id = ? ORDER BY seq", [source]) as unknown as SourceChunk[];

describe("replaceChunks", () => {
  it("stores every chunk exactly, in a few statements rather than one per chunk", async () => {
    executed.length = 0;
    const set = chunks("s1", 123, "a");
    await replaceChunks(set);
    expect(rows("s1")).toEqual(set);
    // One delete, then 50 + 50 + 23.
    expect(executed.filter((s) => s.startsWith("INSERT"))).toHaveLength(3);
  });

  it("replaces the old set and leaves other sources alone", async () => {
    await replaceChunks(chunks("s2", 7, "a"));
    const next = chunks("s1", 50, "b");
    await replaceChunks(next);
    expect(rows("s1")).toEqual(next);
    expect(rows("s2")).toHaveLength(7);
  });
});
