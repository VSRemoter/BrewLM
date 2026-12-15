/**
 * "Choose what syncs": for a library bigger than the Sync plan. Every
 * notebook's notes, chats and source text sync (they're small); the user
 * picks which notebooks' files (PDFs, recordings, pictures) go up too, and
 * the others' files stay on this computer (localOnly.ts FILES_HERE). The most
 * recently used notebooks are ticked first, up to what the plan holds.
 *
 * Opens by itself once per account when the library is bigger than the plan
 * or the storage fills up (useSyncFitPrompt), and from Settings → Sync.
 */
import { useEffect, useMemo, useState } from "react";
import { MAX_SYNC_FILE_BYTES, mediaFileSize } from "../lib/blobs";
import { getDb } from "../lib/db";
import { notebooksWithFilesHere, setFilesHere, syncFootprint } from "../lib/localOnly";
import { formatBytes } from "../lib/storage";
import { getSyncStatus, onSyncStatus, syncReserve, type SyncStatus } from "../lib/sync";
import { platform } from "../platform";
import { GhostButton, Modal, PrimaryButton } from "./ui";

interface Item {
  id: string;
  title: string;
  usedAt: number;
  /** Bytes of files counted for this notebook (a file in several counts once, in the newest). */
  fileBytes: number;
}

/** Records grow by about this much on the server (encryption, base64). */
const RECORD_GROWTH = 1.4;

async function measure(): Promise<{ items: Item[]; textBytes: number; chosen: boolean; here: Set<string> }> {
  const d = await getDb();
  // Synced notebooks only: ones kept wholly on this device, or opened from a shared link, aren't offered.
  const rows = await d.select<{ id: string; title: string; updated_at: number }[]>(
    `SELECT id, title, updated_at FROM notebooks
     WHERE share_id = '' AND id NOT IN (SELECT row_id FROM sync_local WHERE tbl = 'notebooks')
     ORDER BY updated_at DESC`
  );
  const seen = new Set<string>();
  const items: Item[] = [];
  let textChars = 0;
  for (const r of rows) {
    const fp = await syncFootprint("notebooks", r.id);
    textChars += fp.recordChars;
    let fileBytes = 0;
    for (const f of fp.files) {
      if (seen.has(f)) continue;
      seen.add(f);
      const size = await mediaFileSize(f);
      if (size > 0 && size <= MAX_SYNC_FILE_BYTES) fileBytes += size;
    }
    items.push({ id: r.id, title: r.title || "Untitled notebook", usedAt: r.updated_at, fileBytes });
  }
  const here = await notebooksWithFilesHere();
  const chosen = (await d.select<{ n: number }[]>("SELECT count(*) AS n FROM sync_state WHERE key = 'fit_chosen'"))[0]?.n > 0;
  return { items, textBytes: Math.ceil(textChars * RECORD_GROWTH), chosen: chosen || here.size > 0, here };
}

/** Newest first, until the next one wouldn't fit. Notebooks without files always sync theirs (nothing to send). */
function pickRecent(items: Item[], room: number): Set<string> {
  const out = new Set<string>();
  let used = 0;
  for (const it of items) {
    if (it.fileBytes === 0 || used + it.fileBytes <= room) {
      out.add(it.id);
      used += it.fileBytes;
    }
  }
  return out;
}

const ago = (t: number) => {
  const days = Math.floor((Date.now() - t) / 86_400_000);
  if (days < 1) return "used today";
  if (days < 2) return "used yesterday";
  if (days < 60) return `used ${days} days ago`;
  return `used ${Math.round(days / 30)} months ago`;
};

export default function SyncFitDialog({ onClose, onSeePlans }: { onClose: () => void; onSeePlans: () => void }) {
  const limit = getSyncStatus().account?.limitBytes ?? 0;
  const [data, setData] = useState<{ items: Item[]; textBytes: number } | null>(null);
  const [synced, setSynced] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // What the plan holds for files: its size, less the room kept free and what the text takes.
  const room = data ? Math.max(0, limit - syncReserve(limit) - data.textBytes) : 0;

  useEffect(() => {
    let live = true;
    measure()
      .then((m) => {
        if (!live) return;
        const r = Math.max(0, limit - syncReserve(limit) - m.textBytes);
        setData(m);
        setSynced(m.chosen ? new Set(m.items.filter((i) => !m.here.has(i.id)).map((i) => i.id)) : pickRecent(m.items, r));
      })
      .catch((e) => live && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      live = false;
    };
  }, [limit]);

  const total = useMemo(() => (data?.items ?? []).reduce((n, i) => n + i.fileBytes, 0), [data]);
  const chosenBytes = useMemo(
    () => (data?.items ?? []).filter((i) => synced.has(i.id)).reduce((n, i) => n + i.fileBytes, 0),
    [data, synced]
  );
  const over = chosenBytes > room;

  const save = async () => {
    if (!data) return;
    setSaving(true);
    try {
      const ids = data.items.map((i) => i.id);
      await setFilesHere(
        ids.filter((id) => !synced.has(id)),
        ids.filter((id) => synced.has(id))
      );
      await (await getDb()).execute(
        "INSERT INTO sync_state (key, value) VALUES ('fit_chosen', '1') ON CONFLICT (key) DO UPDATE SET value = '1'"
      );
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setSaving(false);
    }
  };

  const toggle = (id: string) =>
    setSynced((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <Modal
      title="Choose what syncs"
      size="lg"
      onClose={onClose}
      footer={
        <div className="flex items-center justify-between gap-2">
          <GhostButton onClick={onSeePlans}>Get more space…</GhostButton>
          <PrimaryButton onClick={() => void save()} disabled={!data || saving}>
            {saving ? "Saving…" : "Save"}
          </PrimaryButton>
        </div>
      }
    >
      <div className="flex flex-col gap-3 text-[13px] text-ink-2">
        <p>
          {data && total > room
            ? `Your notebooks' files take ${formatBytes(total)}, and your plan has room for about ${formatBytes(room)}. `
            : ""}
          Notes, chats, flashcards and source text sync for every notebook. Choose which notebooks' files (PDFs,
          recordings, pictures) sync too; the rest stay on this computer, and your other devices show those notebooks
          without them.
        </p>
        {error && <p className="text-danger">{error}</p>}
        {!data && !error && <p className="text-ink-3">Measuring your library…</p>}
        {data && (
          <>
            <div>
              <div className="mb-1 flex justify-between text-[12px]">
                <span>
                  Files syncing: {formatBytes(chosenBytes)} of about {formatBytes(room)}
                </span>
                {over && <span className="text-danger">More than your plan holds</span>}
              </div>
              <div className="h-2 overflow-hidden rounded-full bg-edge">
                <div
                  className={`h-full rounded-full ${over ? "bg-danger" : "bg-accent"}`}
                  style={{ width: `${Math.min(100, Math.max(2, (chosenBytes / Math.max(1, room)) * 100))}%` }}
                />
              </div>
              {over && (
                <p className="mt-1 text-[12px] text-ink-3">
                  What doesn't fit waits on this computer until there's room. Untick a notebook, or get more space.
                </p>
              )}
            </div>
            <ul className="flex max-h-[45vh] flex-col overflow-y-auto rounded-lg border border-edge">
              {data.items.map((it) => (
                <li key={it.id} className="border-b border-edge last:border-b-0">
                  <label className="flex cursor-pointer items-center gap-3 px-3 py-2 hover:bg-hover-soft">
                    <input
                      type="checkbox"
                      checked={synced.has(it.id)}
                      disabled={it.fileBytes === 0}
                      onChange={() => toggle(it.id)}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-ink">{it.title}</span>
                      <span className="text-[11.5px] text-ink-3">{ago(it.usedAt)}</span>
                    </span>
                    <span className="shrink-0 text-[12px] tabular-nums text-ink-3">
                      {it.fileBytes === 0 ? "no files" : formatBytes(it.fileBytes)}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </Modal>
  );
}

/** Whether the library is bigger than the plan (or the plan is full), so the picker should be offered. */
export function libraryOverPlan(s: SyncStatus): boolean {
  const a = s.account;
  if (platform.kind !== "desktop" || s.state !== "on" || !a?.canSync || !a.limitBytes) return false;
  return !!s.storageFull || (s.libraryBytes ?? 0) > a.limitBytes - syncReserve(a.limitBytes);
}

/**
 * Opens the picker once per account and plan size, the first time the library
 * turns out bigger than the plan. Returns whether it should be showing, and how to close it.
 */
export function useSyncFitPrompt(): [boolean, () => void] {
  const [open, setOpen] = useState(false);
  useEffect(
    () =>
      onSyncStatus((s) => {
        if (!libraryOverPlan(s) || !s.account) return;
        // Once per account and plan size: a move to a smaller plan offers it again.
        const key = `fit_offered:${s.account.email}:${s.account.limitBytes}`;
        void (async () => {
          const d = await getDb();
          const done = await d.select<{ value: string }[]>("SELECT value FROM sync_state WHERE key = $1", [key]);
          if (done.length > 0) return;
          await d.execute("INSERT OR IGNORE INTO sync_state (key, value) VALUES ($1, '1')", [key]);
          setOpen(true);
        })().catch(() => {});
      }),
    []
  );
  return [open, () => setOpen(false)];
}

