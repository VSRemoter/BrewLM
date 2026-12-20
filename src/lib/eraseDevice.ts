/**
 * Erasing what BrewLM keeps on this device: Factory reset, and signing out
 * with "Remove everything". What has synced stays in the account.
 */
import { clearAllData, getDb } from "./db";
import { clearLinks } from "./linkQueue";
import { FILES_HERE } from "./localOnly";
import { haltSync, hasUnsynced, signOutOfSync } from "./sync";

/** What would be gone for good if this device were erased now. */
export interface OnlyHere {
  /** Changes or files that may not have reached the account yet (they may still be on their way). */
  unsynced: boolean;
  /** What's kept on this device on purpose, worded for a list. */
  kept: string[];
}

const quoted = (title: string) => `“${title.trim() || "Untitled"}”`;
const count = (n: number, one: string, many: string) => (n === 1 ? one : `${n} ${many}`);

export async function onlyOnThisDevice(): Promise<OnlyHere> {
  const d = await getDb();
  const titles = async (sql: string) => (await d.select<{ title: string }[]>(sql)).map((r) => r.title);
  const marked = (tbl: string) => `SELECT row_id FROM sync_local WHERE tbl = '${tbl}'`;
  const localNotebooks = `SELECT id FROM notebooks WHERE share_id != '' OR id IN (${marked("notebooks")})`;
  const kept = (await titles(`SELECT title FROM notebooks WHERE id IN (${localNotebooks}) ORDER BY updated_at DESC`)).map(
    (t) => `Notebook ${quoted(t)}`
  );
  for (const [tbl, what] of [
    ["sources", "Source"],
    ["chats", "Chat"],
    ["artifacts", "Studio item"],
  ])
    kept.push(
      ...(
        await titles(`SELECT title FROM ${tbl} WHERE id IN (${marked(tbl)}) AND notebook_id NOT IN (${localNotebooks})`)
      ).map((t) => `${what} ${quoted(t)}`)
    );
  kept.push(
    ...(await titles(`SELECT title FROM notebooks WHERE id IN (${marked(FILES_HERE)}) AND id NOT IN (${localNotebooks})`)).map(
      (t) => `Files in ${quoted(t)}`
    )
  );
  const originals = (await d.select<{ n: number }[]>("SELECT COUNT(*) AS n FROM source_originals"))[0]?.n ?? 0;
  if (originals > 0) kept.push(count(originals, "1 original recording", "original recordings"));
  const { unsavedRecordings } = await import("./lectureRecorder");
  const unsaved = await unsavedRecordings().catch(() => 0);
  if (unsaved > 0) kept.push(count(unsaved, "1 recording not added to a notebook yet", "recordings not added to a notebook yet"));
  return { unsynced: await hasUnsynced(), kept };
}

/**
 * Erase everything BrewLM keeps here, then start fresh. Sync stops first; if
 * it can't, this throws and nothing is erased. With `signOut`, the account and
 * its key are forgotten before anything goes.
 */
export async function eraseDevice({ signOut }: { signOut: boolean }): Promise<void> {
  await haltSync();
  try {
    if (signOut) await signOutOfSync();
    await clearAllData();
    clearLinks();
    const { forgetAllRecordings } = await import("./lectureRecorder");
    await forgetAllRecordings();
  } catch (e) {
    // Sync stays stopped until BrewLM opens again, so a half-erased library never syncs from here.
    throw new Error(
      `Couldn't remove everything (${e instanceof Error ? e.message : e}). Close and reopen BrewLM, then use Settings → Data & Storage → Factory reset.`
    );
  }
  window.location.reload();
}
