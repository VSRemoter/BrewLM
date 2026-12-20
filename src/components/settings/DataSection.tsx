import { Download, FolderOpen, Trash2, TriangleAlert, Upload } from "lucide-react";
import { useEffect, useState } from "react";
import {
  dbFilePath,
  exportBackup,
  importBackup,
  revealDataFolder,
} from "../../lib/backup";
import { eraseDevice } from "../../lib/eraseDevice";
import type { Settings } from "../../lib/types";
import { platform } from "../../platform";
import { GhostButton, Modal, Segmented } from "../ui";
import { Card, Footnote, Row, SectionTitle, Toggle } from "./controls";
import LargestItems from "./LargestItems";

export default function DataSection({
  settings,
  patch,
}: {
  settings: Settings;
  patch: (p: Partial<Settings>) => void;
}) {
  const [dbPath, setDbPath] = useState("");
  const [busy, setBusy] = useState<"export" | null>(null);
  const [exportedTo, setExportedTo] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [resetOpen, setResetOpen] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);

  // The database file and zip backups live on the desktop; the web build keeps its data in the browser.
  const desktop = platform.kind === "desktop";

  useEffect(() => {
    if (desktop) dbFilePath().then(setDbPath).catch(() => {});
  }, [desktop]);

  const doExport = async () => {
    setBusy("export");
    setExportedTo(null);
    try {
      const dest = await exportBackup();
      if (dest) setExportedTo(dest);
    } catch (e) {
      setImportError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const confirmImport = async () => {
    setImportError(null);
    try {
      await importBackup(); // opens the picker; reloads the window on success
      setImportOpen(false);
    } catch (e) {
      setImportOpen(false);
      setImportError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div>
      <SectionTitle title="Data & Storage" />

      {/* Recordings */}
      <SectionTitle title="Recordings" />
      <Card>
        {/* One block, so the warning sits under its toggle instead of behind a divider. */}
        <div>
          <Row
            setting="keep-recordings"
            label="Keep audio & video recordings"
            desc="Saves each recording you add as compressed audio (video is dropped), so you can play it back and it can be re-transcribed. Off keeps only the transcript."
          >
            <Toggle
              label="Keep audio & video recordings"
              checked={settings.keepRecordings}
              onChange={(on) => patch({ keepRecordings: on })}
            />
          </Row>
          <p className="-mt-1 mb-3 flex items-start gap-1.5 text-[11.5px] leading-relaxed text-warn">
            <TriangleAlert size={12} className="mt-[3px] shrink-0" />
            Uses far more storage: about 22 MB per hour of recording, versus under 1 MB for the transcript alone.
            With Sync on, they're uploaded to your other devices too, unless your Sync storage is nearly full: then they stay
            on this device and only the transcript syncs.
          </p>
        </div>
        <div>
          <Row
            setting="keep-original-audio"
            label="Also keep the original audio"
            desc="Keeps each audio or video file exactly as you added it (any format, up to 1 GB), and ticks Save the raw audio file on new recordings. Export it from the Sources list. On this device only: originals are never synced."
          >
            <Toggle
              label="Also keep the original audio"
              checked={settings.keepOriginalAudio}
              onChange={(on) => patch({ keepOriginalAudio: on })}
            />
          </Row>
          {settings.keepOriginalAudio && (
            <p className="-mt-1 mb-3 flex items-start gap-1.5 text-[11.5px] leading-relaxed text-warn">
              <TriangleAlert size={12} className="mt-[3px] shrink-0" />
              Originals take much more space: about 58 MB per hour for recordings made here, and as much as the file itself for ones you add.
            </p>
          )}
        </div>
      </Card>

      {/* Documents */}
      <SectionTitle title="Documents" />
      <Card>
        <div>
          <Row
            setting="figure-reading"
            label="Describe figures and diagrams"
            desc="When you add a slide deck, Word document or PDF, BrewLM's image reader describes its pictures, diagrams and charts so the AI can use them. Scanned pages are always read."
            alignTop
          >
            <Segmented
              options={[
                { id: "slides", label: "Slides & Word" },
                { id: "all", label: "All PDFs" },
                { id: "off", label: "Off" },
              ]}
              value={settings.figureReading}
              onChange={(v) => patch({ figureReading: v })}
            />
          </Row>
        </div>
      </Card>
      <Footnote>
        “All PDFs” includes textbooks: an 800-page book can have hundreds of figure pages, which takes a while and uses
        more of your AI allowance or API credit.
      </Footnote>

      {desktop && (
        <>
          {/* Storage location */}
          <Card>
            <Row setting="database" label="Database" desc={dbPath || "…"} alignTop>
              <button
                onClick={() => void revealDataFolder()}
                className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12.5px] font-medium text-ink-2 transition-colors hover:bg-hover-soft"
              >
                <FolderOpen size={13} /> Reveal
              </button>
            </Row>
          </Card>

          {/* Backup & restore */}
          <SectionTitle title="Backup & Restore" />
          <Card>
            <Row setting="export-backup" label="Export backup" desc="A self-contained .zip of your notebooks and their media you can archive or move to another machine.">
              <button
                onClick={() => void doExport()}
                disabled={busy === "export"}
                className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12.5px] font-medium text-ink-2 transition-colors hover:bg-hover-soft disabled:opacity-40"
              >
                <Download size={13} /> {busy === "export" ? "Exporting…" : "Export"}
              </button>
            </Row>
            <Row setting="import-backup" label="Import backup" desc="Replaces ALL current data with a backup file, then reloads the app.">
              <button
                onClick={() => setImportOpen(true)}
                className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12.5px] font-medium text-ink-2 transition-colors hover:bg-hover-soft"
              >
                <Upload size={13} /> Import
              </button>
            </Row>
          </Card>
          {exportedTo && <Footnote>Backup saved to {exportedTo}</Footnote>}
          {importError && <Footnote>{importError}</Footnote>}
        </>
      )}

      {/* Trash */}
      <SectionTitle title="Trash" />
      <Card>
        <Row
          setting="auto-empty-trash"
          label="Auto-empty Trash"
          desc="Permanently delete notebooks after they've been in the Trash this long. Runs at launch."
        >
          <Segmented
            options={[
              { id: "0", label: "Never" },
              { id: "7", label: "7 days" },
              { id: "30", label: "30 days" },
              { id: "90", label: "90 days" },
            ]}
            value={String(settings.trashRetentionDays)}
            onChange={(v) => patch({ trashRetentionDays: Number(v) })}
          />
        </Row>
      </Card>

      {/* Danger zone */}
      <SectionTitle title="Danger Zone" />
      <Card>
        <Row setting="factory-reset" label="Factory reset" desc="Erase every notebook, source, chat, studio output, pairing, and setting on this machine.">
          <button
            onClick={() => setResetOpen(true)}
            className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12.5px] font-medium text-danger transition-colors hover:bg-danger-bg"
          >
            <Trash2 size={13} /> Reset…
          </button>
        </Row>
      </Card>

      {/* Largest items — below the settings, so they're not pushed down by a long list */}
      <LargestItems />

      {/* Import confirm */}
      {importOpen && (
        <Modal title="Import backup?" onClose={() => setImportOpen(false)}>
          <p className="text-[13px] leading-relaxed text-ink-2">
            The backup you pick will <b>replace everything currently in BrewLM</b> — notebooks,
            sources, chats, studio outputs, and settings. The app reloads afterwards.
          </p>
          <p className="mt-2 text-[12.5px] leading-relaxed text-ink-3">
            This can't be undone. Export a backup first if you're unsure.
          </p>
          <div className="mt-4 flex justify-end gap-2">
            <GhostButton onClick={() => setImportOpen(false)}>Cancel</GhostButton>
            <button
              onClick={() => void confirmImport()}
              className="rounded-full border border-danger-edge bg-danger-bg px-4 py-2 text-[13px] font-medium text-danger transition-opacity hover:opacity-85"
            >
              Choose backup file…
            </button>
          </div>
        </Modal>
      )}

      {/* Factory reset confirm */}
      {resetOpen && (
        <Modal title="Factory reset?" onClose={() => !resetting && setResetOpen(false)}>
          <p className="text-[13px] leading-relaxed text-ink-2">
            This erases <b>all BrewLM data on this machine</b> — every notebook, source, chat,
            studio output, paired device, usage stat, and setting (including API keys).
          </p>
          <p className="mt-2 text-[12.5px] leading-relaxed text-ink-3">
            The app restarts fresh, as if just installed. This can't be undone.
          </p>
          <div className="mt-4 flex justify-end gap-2">
            <GhostButton onClick={() => setResetOpen(false)} disabled={resetting}>
              Cancel
            </GhostButton>
            <button
              onClick={() => {
                setResetting(true);
                setResetError(null);
                eraseDevice({ signOut: false }).catch((e) => {
                  setResetError(e instanceof Error ? e.message : String(e));
                  setResetting(false);
                });
              }}
              disabled={resetting}
              className="rounded-full border border-danger-edge bg-danger-bg px-4 py-2 text-[13px] font-medium text-danger transition-opacity hover:opacity-85 disabled:opacity-40"
            >
              {resetting ? "Erasing…" : "Erase everything"}
            </button>
          </div>
          {resetError && <p className="mt-3 text-[12.5px] text-danger">{resetError}</p>}
        </Modal>
      )}
    </div>
  );
}
