// Erasing a device, end to end: the real schema (db.ts) and the real push,
// pull and apply on sqlite-wasm, against a small last-writer-wins server. What
// matters most: the account's copies survive it, even when it's cut short.
import sqlite3InitModule, { type Database } from "@sqlite.org/sqlite-wasm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SqlDb } from "../platform/types";

let raw: Database;
/** Throw at this statement, as if the app were closed there. */
let cutAt: string | null = null;

function binds(sql: string, bind?: unknown[]) {
  if (!bind?.length) return undefined;
  const named: Record<string, unknown> = {};
  bind.forEach((v, i) => {
    if (new RegExp(`\\$${i + 1}(?!\\d)`).test(sql)) named[`$${i + 1}`] = typeof v === "boolean" ? Number(v) : (v ?? null);
  });
  return Object.keys(named).length ? named : bind;
}
const conn = {
  all: <T,>(sql: string, bind?: unknown[]) => raw.selectObjects(sql, binds(sql, bind) as never) as T[],
  run: (sql: string, bind?: unknown[]) => void raw.exec({ sql, bind: binds(sql, bind) as never }),
};
const sqlDb: SqlDb = {
  execute: async (sql, bind) => {
    if (cutAt && sql.replaceAll('"', "").trim() === cutAt) throw new Error("closed");
    conn.run(sql, bind);
    return { rowsAffected: raw.changes(), lastInsertId: 0 } as never;
  },
  select: async <T,>(sql: string, bind?: unknown[]) => conn.all(sql, bind) as T,
  close: async () => true,
};

const server = new Map<string, { hlc: string; payload: string; seq: number }>();
let seq = 0;
const requests: string[] = [];
const gc = vi.fn(async () => ({ removed: 0, freed_bytes: 0 }));
const forgotten = vi.fn(async () => {});

vi.mock("./lectureRecorder", () => ({ unsavedRecordings: async () => 0, forgetAllRecordings: () => forgotten() }));
vi.mock("../platform", async () => {
  const apply = await import("./syncApply");
  return {
    platform: {
      kind: "desktop",
      openDb: async () => sqlDb,
      kv: { get: async () => null, set: async () => {}, delete: async () => {} },
      blobs: { missing: async () => [], gc: () => gc() },
      sync: {
        log: () => {},
        apply: async (device: string, changes: never) => apply.applyChanges(conn, device, changes),
        markPushed: async (pushed: never) => apply.markPushed(conn, pushed),
      },
      fetch: async (url: string, init: { body?: string }) => {
        const path = url.replace(/^.*\/v1\/vaults\/[^/]+\//, "");
        requests.push(path);
        if (path === "push") {
          const { changes } = JSON.parse(init.body!) as { changes: { key: string; hlc: string; payload: string }[] };
          for (const c of changes) server.set(c.key, { ...c, seq: ++seq });
          return Response.json({ accepted: changes.length, stale: [] });
        }
        if (path.startsWith("pull")) {
          const since = Number(new URL(url).searchParams.get("since"));
          const changes = [...server.entries()].filter(([, r]) => r.seq > since).map(([key, r]) => ({ ...r, key }));
          return Response.json({ changes, cursor: seq, more: false });
        }
        return Response.json({ missing: [] });
      },
    },
  };
});

import { clearAllData, closeDb, createNotebook, getDb } from "./db";
import { eraseDevice, onlyOnThisDevice } from "./eraseDevice";
import { setLocalOnly } from "./localOnly";
import { haltSync, syncTesting } from "./sync";
import { decryptRecord, deriveKeys, hiddenId, newVaultKey, type VaultKeys } from "./vaultCrypto";

const ME = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const cfg = { url: "https://sync.test", token: "t", vault: "v" };
let keys: VaultKeys;
let clk = syncTesting.newClock(ME);
const sync = async () => {
  await syncTesting.pull(cfg, keys, ME, clk, { tables: new Set(), notebookIds: new Set(), chatIds: new Set() });
  await syncTesting.push(cfg, keys, ME, clk);
};
const deletedOnServer = async (tbl: string, id: string) => {
  const key = await hiddenId(keys, `${tbl}:${id}`);
  return (JSON.parse(await decryptRecord(keys, key, server.get(key)!.payload)) as { deleted: boolean }).deleted;
};
const tables = () =>
  conn.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite%'").map((r) => r.name);
const titles = () => conn.all<{ title: string }>("SELECT title FROM notebooks ORDER BY title").map((r) => r.title);
/** Closing the app and opening it again. */
const relaunch = async () => {
  await closeDb();
  await getDb();
  clk = syncTesting.newClock(ME);
};

beforeAll(async () => {
  raw = new (await sqlite3InitModule()).oo1.DB(":memory:");
  keys = await deriveKeys(newVaultKey());
});

const reload = vi.fn();
beforeEach(async () => {
  cutAt = null;
  vi.stubGlobal("window", { location: { reload } });
  reload.mockClear();
  forgotten.mockClear();
  syncTesting.setRunning(null);
  syncTesting.unhalt();
  syncTesting.media.scanned = true;
  syncTesting.media.toUpload.clear();
  syncTesting.media.tooLarge.clear();
  await getDb();
  await clearAllData();
  await relaunch();
  server.clear();
  requests.length = 0;
});

describe("erasing this device", () => {
  it("empties every table, and the account's copies come back on the next sync", async () => {
    const nb = await createNotebook("Anatomy");
    const d = await getDb();
    await d.execute("INSERT INTO message_reasoning (message_id, text) VALUES ('m1', 'private')");
    await d.execute("INSERT INTO settings (key, value) VALUES ('openrouterKey', 'k')");
    await sync();

    await eraseDevice({ signOut: false });

    for (const t of tables()) expect([t, conn.all(`SELECT * FROM "${t}"`).length]).toEqual([t, 0]);
    expect(gc).toHaveBeenCalled();
    expect(forgotten).toHaveBeenCalled();
    expect(reload).toHaveBeenCalled();

    syncTesting.unhalt();
    await relaunch();
    await sync();
    expect(await deletedOnServer("notebooks", nb.id)).toBe(false);
    expect(titles()).toEqual(["Anatomy"]);
  });

  it.each(["DELETE FROM notebooks", "DELETE FROM sources", "DELETE FROM sync_local", "DELETE FROM folders"])(
    "cut short at %s, it never deletes anything from the account",
    async (at) => {
      const a = await createNotebook("Anatomy");
      const b = await createNotebook("Biochem");
      await sync();
      cutAt = at;
      await expect(eraseDevice({ signOut: false })).rejects.toThrow(/Factory reset/);
      expect(reload).not.toHaveBeenCalled();
      cutAt = null;
      syncTesting.unhalt();
      await relaunch();
      await sync();
      for (const nb of [a, b]) expect(await deletedOnServer("notebooks", nb.id)).toBe(false);
      expect(titles()).toEqual(["Anatomy", "Biochem"]);
      // Edits are tracked again.
      await createNotebook("Cells");
      expect(conn.all("SELECT * FROM sync_outbox WHERE tbl = 'notebooks'")).toHaveLength(1);
    }
  );

  it("erases notebooks opened from a shared link too", async () => {
    const nb = await createNotebook("Shared");
    const d = await getDb();
    await d.execute(
      "INSERT INTO sources (id, notebook_id, title, type, content, created_at) VALUES ('s1', $1, 'S', 'text', '', 1)",
      [nb.id]
    );
    await d.execute("UPDATE notebooks SET share_id = 'x' WHERE id = $1", [nb.id]);
    await eraseDevice({ signOut: false });
    expect(conn.all("SELECT * FROM sources")).toHaveLength(0);
  });

  it("waits for the sync cycle under way, and sends nothing after", async () => {
    await createNotebook("Anatomy");
    let finish = () => {};
    syncTesting.setRunning(new Promise<void>((r) => (finish = r)));
    const erased = eraseDevice({ signOut: false });
    await new Promise((r) => setTimeout(r, 20));
    expect(titles()).toEqual(["Anatomy"]); // not yet
    await expect(sync()).rejects.toThrow(/stopped/);
    expect(requests).toEqual([]);
    finish();
    await erased;
    expect(titles()).toEqual([]);
  });

  it("gives up with nothing erased when that cycle doesn't end", async () => {
    await createNotebook("Anatomy");
    syncTesting.setRunning(new Promise<void>(() => {}));
    await expect(haltSync(10)).rejects.toThrow(/nothing was removed/);
    expect(titles()).toEqual(["Anatomy"]);
    await sync(); // carries on as before
    expect(requests).toContain("push");
  });
});

describe("what's only on this device", () => {
  it("is nothing once everything synced", async () => {
    await createNotebook("Anatomy");
    expect((await onlyOnThisDevice()).unsynced).toBe(true);
    await sync();
    expect(await onlyOnThisDevice()).toEqual({ unsynced: false, kept: [] });
  });

  it("lists what's kept here, each thing once", async () => {
    const a = await createNotebook("Private");
    const b = await createNotebook("Anatomy");
    const d = await getDb();
    for (const [id, nb] of [["c1", a.id], ["c2", b.id]])
      await d.execute("INSERT INTO chats (id, notebook_id, title, created_at, updated_at) VALUES ($1, $2, $3, 1, 1)", [id, nb, `Chat ${id}`]);
    await setLocalOnly("notebooks", a.id, true);
    await setLocalOnly("chats", "c1", true);
    await setLocalOnly("chats", "c2", true);
    await sync();
    expect((await onlyOnThisDevice()).unsynced).toBe(true); // until the files are looked at again
    syncTesting.media.scanned = true;
    expect(await onlyOnThisDevice()).toEqual({ unsynced: false, kept: ["Notebook “Private”", "Chat “Chat c2”"] });
  });

  it("counts files that haven't gone up", async () => {
    syncTesting.media.toUpload.add("a.pdf");
    await sync().catch(() => {});
    syncTesting.media.onServer.delete("a.pdf");
    syncTesting.media.toUpload.add("a.pdf");
    expect((await onlyOnThisDevice()).unsynced).toBe(true);
  });
});
