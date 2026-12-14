import {
  Check,
  CircleAlert,
  Download,
  FileText,
  File as FileIcon,
  Landmark,
  Link2,
  Loader2,
  Pencil,
  Pin,
  Plus,
  Search,
  Type,
  Upload,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { audioFilesOf, fmtBytes, saveAudioFile, type AudioFile } from "../lib/audioExport";
import { builtinModelReady, refreshWhisperStatus } from "../lib/builtinWhisper";
import { platform } from "../platform";
import { retryIndex } from "../lib/rag";
import { retryVisuals } from "../lib/visualRead";
import { loadSettings } from "../lib/settings";
import { openSettingsAt } from "../lib/settingsNav";
import { type SourceStatus, useSourceStatuses } from "../lib/sourceStatus";
import { BLOB_PREFIX, isBlobRef, isMediaValue, mediaFileSize, mediaSrc } from "../lib/blobs";
import { CONSTITUTION_TITLE } from "../lib/constitution";
import { ConstitutionPickerModal } from "./ConstitutionPicker";
import { addSource, deleteSource, setSourcePinned, sourcesWithOriginals, updateSource } from "../lib/db";
import { ingestFiles, RECORDING_PENDING, recordingQueued, retryTranscription } from "../lib/ingest";
import { TRANSCRIPT_ONLY } from "../lib/media";
import { MEDIA_NOT_SHARED } from "../lib/share";
import { parseLinkList } from "../lib/linkList";
import { ACCEPT_STRING, fetchLinkContent, sourcePreview } from "../lib/source";
import type { Source } from "../lib/types";
import { confirmAction } from "./ConfirmDialog";
import SourceViewModal from "./SourceViewModal";
import { SOURCE_TYPE_ICON } from "./sourceIcons";
import { IconButton, Modal, PrimaryButton } from "./ui";
import { LocalOnlyToggle, useLocalOnly } from "./LocalOnly";
import { RecordButton, RecorderPanel } from "./LectureRecorder";

const TYPE_ICON = SOURCE_TYPE_ICON;

export default function SourcesPanel({
  notebookId,
  sources,
  constitutionOn = true,
  onChanged,
  showDetails = false,
  readOnly = false,
  onOpenSettings,
  chatPick = null,
  onChatPick,
}: {
  /** Sources ticked for chat; null = all of them. */
  chatPick?: ReadonlySet<string> | null;
  /** Tick or untick sources for chat (null = all). Absent: no checkboxes. */
  onChatPick?: (ids: ReadonlySet<string> | null) => void;
  notebookId: string;
  sources: Source[];
  /** /constitution flag — off means the constitution is kept but ignored. */
  constitutionOn?: boolean;
  onChanged: () => void;
  /** Response details setting: the source viewer shows storage. */
  showDetails?: boolean;
  /** A notebook shared with you: view only (no adding, renaming or removing). */
  readOnly?: boolean;
  /** Opens Settings (the built-in transcription tip links there). */
  onOpenSettings?: () => void;
}) {
  const statuses = useSourceStatuses();
  const [whisperTip, setWhisperTip] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const localOnly = useLocalOnly();
  const dragDepth = useRef(0);
  const [dragActive, setDragActive] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [constitutionOpen, setConstitutionOpen] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [viewing, setViewing] = useState<Source | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<KindFilter>("all");

  /* ------------------------- saving a recording's audio ------------------------- */
  /** Sources with an original recording kept on this device. */
  const [originals, setOriginals] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    let on = true;
    void sourcesWithOriginals(notebookId)
      .then((ids) => on && setOriginals(ids))
      .catch(() => {});
    return () => {
      on = false;
    };
  }, [notebookId, sources]);
  const [audioMenu, setAudioMenu] = useState<{ id: string; files: AudioFile[] } | null>(null);
  const [savingAudio, setSavingAudio] = useState<string | null>(null);
  // Every recording shows the icon; one whose audio wasn't kept says why when clicked.
  const canSaveAudio = (s: Source) => s.type === "audio" || originals.has(s.id);
  const saveAudio = async (s: Source, f: AudioFile) => {
    setAudioMenu(null);
    setSavingAudio(s.id);
    try {
      await saveAudioFile(f);
    } catch (e) {
      setError(`Couldn't save the audio of “${s.title}” (${e instanceof Error ? e.message : String(e)}).`);
    } finally {
      setSavingAudio(null);
    }
  };
  /** One file: save it. Original and compressed copy: offer both. */
  const exportAudio = async (s: Source) => {
    const files = await audioFilesOf(s);
    if (files.length === 0)
      return setError(
        s.content === TRANSCRIPT_ONLY
          ? `Only the transcript of “${s.title}” was kept, so there's no audio to save. To keep the audio of future recordings, turn on Settings → Data & Storage → Keep audio & video recordings.`
          : s.content === MEDIA_NOT_SHARED
            ? `“${s.title}” was shared without its audio, so there's none to save.`
            : `“${s.title}” has no audio on this device to save. If it was recorded on another device, it may still be syncing.`
      );
    if (files.length === 1) return saveAudio(s, files[0]);
    // Sizes of the copies (the original's is recorded; the compressed one is measured).
    for (const f of files)
      if (f.bytes === undefined && isBlobRef(f.ref)) f.bytes = await mediaFileSize(f.ref.slice(BLOB_PREFIX.length));
    setAudioMenu({ id: s.id, files });
  };

  /** Sources chat can read (not the constitution, which always applies). */
  const pickable = sources.filter((s) => s.type !== "context");
  const ticked = (id: string) => !chatPick || chatPick.has(id);
  const toggleChat = (id: string) => {
    if (!onChatPick) return;
    const next = new Set(chatPick ?? pickable.map((s) => s.id));
    if (next.has(id)) next.delete(id);
    else next.add(id);
    // Chat always reads something: the last ticked source can't be unticked.
    if (next.size === 0) return;
    onChatPick(next.size === pickable.length ? null : next);
  };

  const commitRename = async (s: Source) => {
    const t = renameDraft.trim();
    setRenamingId(null);
    if (t && t !== s.title) {
      await updateSource(s.id, t, s.content);
      onChanged();
    }
  };

  const hasConstitution = sources.some((s) => s.type === "context");
  // Constitution first (always), then pinned sources, then everything else —
  // stable sort keeps each group in its original created_at order.
  const sorted = [...sources].sort(
    (a, b) =>
      Number(b.type === "context") - Number(a.type === "context") || b.pinned - a.pinned
  );
  // Search and type filter (shown once a notebook has enough sources to need them).
  const searchable = sources.length >= SEARCH_FROM;
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const ordered = searchable
    ? sorted.filter(
        (s) =>
          (kind === "all" || KIND_TYPES[kind].includes(s.type)) &&
          words.every((w) => s.title.toLowerCase().includes(w))
      )
    : sorted;
  const kindsHere = (Object.keys(KIND_TYPES) as Exclude<KindFilter, "all">[]).filter((k) =>
    sources.some((s) => KIND_TYPES[k].includes(s.type))
  );

  /* ---------------------------- file ingestion ---------------------------- */

  const ingest = async (files: FileList | File[]) => {
    setError(null);
    setMenuOpen(false);
    const { added, errors } = await ingestFiles(notebookId, files, setBusy);
    if (errors.length) setError(errors.join("\n"));
    onChanged();
    if (added.filter((s) => s.type === "audio").length >= 2) void offerBuiltinTranscription();
  };

  /**
   * Several recordings at once, transcribed in the cloud: suggest the built-in
   * speech model, which does it free on this computer (media.ts prefers it once
   * it's downloaded). Once, until dismissed.
   */
  const offerBuiltinTranscription = async () => {
    if (platform.kind !== "desktop" || tipDismissed()) return;
    const s = await loadSettings();
    if (s.provider === "local" || s.transcribeRunsOn !== "auto") return;
    const status = await refreshWhisperStatus();
    if (status.available && builtinModelReady(s.builtinWhisperModel) !== true) setWhisperTip(true);
  };

  const hasDraggedFiles = (e: React.DragEvent) =>
    !readOnly && Array.from(e.dataTransfer.types).includes("Files");

  return (
    <div
      data-tour="sources"
      className="relative flex min-h-0 flex-1 flex-col"
      onDragEnter={(e) => {
        if (!hasDraggedFiles(e)) return;
        e.preventDefault();
        dragDepth.current++;
        setDragActive(true);
      }}
      onDragOver={(e) => {
        if (hasDraggedFiles(e)) e.preventDefault();
      }}
      onDragLeave={(e) => {
        if (!hasDraggedFiles(e)) return;
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (dragDepth.current === 0) setDragActive(false);
      }}
      onDrop={(e) => {
        if (!hasDraggedFiles(e)) return;
        e.preventDefault();
        dragDepth.current = 0;
        setDragActive(false);
        void ingest(e.dataTransfer.files);
      }}
    >
      {/* drop overlay */}
      {dragActive && (
        <div className="pointer-events-none absolute inset-0 z-40 m-2 flex flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-accent bg-canvas/80">
          <Upload size={20} strokeWidth={1.8} className="text-ink-2" />
          <p className="px-4 text-center text-[13px] font-medium text-ink-2">
            Drop files to add as sources
          </p>
        </div>
      )}

      <div className="flex h-11 shrink-0 items-center justify-between border-b border-edge-soft px-3.5">
        <span className="text-[12px] font-semibold uppercase tracking-wide text-ink-3">
          Sources
        </span>
        <div className={`relative flex items-center gap-1.5 ${readOnly ? "hidden" : ""}`}>
          <RecordButton notebookId={notebookId} />
          <span data-tour="add-source" className="flex">
            <IconButton onClick={() => setMenuOpen((v) => !v)} label="Add source">
              <Plus size={16} strokeWidth={2} />
            </IconButton>
          </span>
          {menuOpen && (
            <>
              <div className="fixed inset-0 z-10" onClick={() => setMenuOpen(false)} />
              <div className="anim-menu absolute right-0 top-8 z-20 w-44 overflow-hidden rounded-xl border border-edge bg-panel shadow-lg">
                {[
                  { icon: Upload, label: "Upload files", act: () => fileInput.current?.click() },
                  { icon: Type, label: "Paste text", act: () => { setMenuOpen(false); setPasteOpen(true); } },
                  { icon: Link2, label: "Add links", act: () => { setMenuOpen(false); setLinkOpen(true); } },
                  ...(!hasConstitution
                    ? [
                        {
                          icon: Landmark,
                          label: "Add constitution",
                          act: () => {
                            setMenuOpen(false);
                            setConstitutionOpen(true);
                          },
                        },
                      ]
                    : []),
                ].map((item) => (
                  <button
                    key={item.label}
                    onClick={item.act}
                    className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left text-[13px] transition-colors hover:bg-hover-soft"
                  >
                    <item.icon size={14} strokeWidth={1.8} className="text-ink-2" />
                    {item.label}
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
      </div>

      {!readOnly && <RecorderPanel notebookId={notebookId} onAdded={onChanged} />}

      <input
        ref={fileInput}
        type="file"
        multiple
        accept={ACCEPT_STRING}
        className="hidden"
        onChange={(e) => {
          if (e.target.files?.length) ingest(e.target.files);
          e.target.value = "";
        }}
      />

      {searchable && (
        <div className="shrink-0 border-b border-edge-soft px-2.5 py-2">
          <div className="flex items-center gap-2 rounded-lg border border-edge bg-panel px-2.5">
            <Search size={13} className="shrink-0 text-ink-3" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={`Search ${sources.length} sources`}
              aria-label="Search sources"
              className="h-8 min-w-0 flex-1 bg-transparent text-[12.5px] outline-none placeholder:text-ink-3"
            />
            {query && (
              <button onClick={() => setQuery("")} className="rounded p-0.5 text-ink-3 hover:text-ink" aria-label="Clear search">
                <X size={12} />
              </button>
            )}
          </div>
          {kindsHere.length > 1 && (
            <div className="mt-1.5 flex flex-wrap gap-1" role="radiogroup" aria-label="Show">
              {(["all", ...kindsHere] as KindFilter[]).map((k) => (
                <button
                  key={k}
                  role="radio"
                  aria-checked={kind === k}
                  onClick={() => setKind(k)}
                  className={`rounded-full border px-2 py-0.5 text-[11px] transition-colors ${
                    kind === k ? "border-accent bg-accent text-accent-ink" : "border-edge text-ink-3 hover:text-ink"
                  }`}
                >
                  {KIND_LABEL[k]}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {onChatPick && chatPick && (
        <div className="flex shrink-0 items-center gap-2 border-b border-edge-soft px-3.5 py-1.5 text-[11.5px] text-ink-2">
          <span className="min-w-0 flex-1 truncate">
            Chat reads {chatPick.size} of {pickable.length} sources
          </span>
          <button onClick={() => onChatPick(null)} className="shrink-0 font-medium text-accent hover:underline">
            Use all
          </button>
        </div>
      )}

      <div className="stagger flex-1 overflow-y-auto p-2">
        {searchable && ordered.length === 0 && (
          <p className="mt-6 px-3 text-center text-[12.5px] text-ink-3">No sources match.</p>
        )}
        {sources.length === 0 && !busy && (
          <div className="mt-10 px-3 text-center">
            <div className="mx-auto mb-3 flex h-9 w-9 items-center justify-center rounded-full bg-hover">
              <FileText size={15} strokeWidth={1.8} className="text-ink-3" />
            </div>
            <p className="text-[12.5px] leading-relaxed text-ink-3">
              {readOnly
                ? "This shared notebook has no sources."
                : "Add PDFs, text, links, images, or audio. The AI will ground its answers in these sources."}
            </p>
          </div>
        )}

        {ordered.map((s) => {
          const Icon = TYPE_ICON[s.type] ?? FileIcon;
          const isImage = s.type === "image" && isMediaValue(s.content);
          const isConstitution = s.type === "context";
          const isRenaming = renamingId === s.id;
          const status = rowStatus(s, statuses.get(s.id));
          const retry = status && status.kind !== "working" ? status.retry : undefined;
          const actionLabel = (status && status.kind !== "working" && status.actionLabel) || "Retry";
          return (
            <div
              key={s.id}
              className={`group mb-1 flex items-start gap-2.5 rounded-lg px-2.5 py-2 transition-colors hover:bg-hover-soft ${
                isConstitution ? "border border-edge-soft bg-canvas" : ""
              } ${onChatPick && !isConstitution && !ticked(s.id) ? "opacity-55" : ""}`}
            >
              {onChatPick && !isConstitution && (
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={ticked(s.id)}
                  aria-label={`Chat reads ${s.title}`}
                  title={ticked(s.id) ? "Chat reads this source. Click to leave it out." : "Chat leaves this source out. Click to include it."}
                  onClick={() => toggleChat(s.id)}
                  className={`mt-[3px] flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[4px] border transition-colors ${
                    ticked(s.id) ? "border-accent bg-accent text-accent-ink" : "border-ink-3/60 hover:border-ink-3"
                  }`}
                >
                  {ticked(s.id) && <Check size={10} strokeWidth={3} />}
                </button>
              )}
              {isImage ? (
                <img
                  src={mediaSrc(s.content)}
                  alt={s.title}
                  className="mt-0.5 h-7 w-7 shrink-0 cursor-pointer rounded object-cover"
                  onClick={() => setViewing(s)}
                />
              ) : (
                <Icon
                  size={15}
                  strokeWidth={1.8}
                  className={`mt-0.5 shrink-0 cursor-pointer ${isConstitution ? "text-ink" : "text-ink-2"}`}
                  onClick={() => setViewing(s)}
                />
              )}
              {isRenaming ? (
                <div className="flex min-w-0 flex-1 items-center gap-1">
                  <input
                    autoFocus
                    value={renameDraft}
                    onChange={(e) => setRenameDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") commitRename(s);
                      if (e.key === "Escape") setRenamingId(null);
                    }}
                    onBlur={() => commitRename(s)}
                    className="min-w-0 flex-1 rounded border border-edge bg-panel px-1.5 py-0.5 text-[12.5px] outline-none focus:border-ink-3"
                    aria-label="Source title"
                  />
                  <button
                    onMouseDown={(e) => {
                      e.preventDefault();
                      commitRename(s);
                    }}
                    className="shrink-0 rounded p-0.5 text-ok hover:bg-hover"
                    title="Save title"
                  >
                    <Check size={13} />
                  </button>
                </div>
              ) : (
                <button
                  onClick={() => setViewing(s)}
                  className="min-w-0 flex-1 text-left"
                  title="Click to view & edit"
                >
                  <span className="flex items-center gap-1.5">
                    <span className="truncate text-[12.5px] font-medium leading-tight">
                      {s.title}
                    </span>
                  </span>
                  {status ? (
                    <SourceStatusLine status={status} />
                  ) : (
                  <span className="mt-0.5 line-clamp-1 block text-[11px] text-ink-3">
                    {isConstitution
                      ? constitutionOn
                        ? "Governs AI behavior in this notebook"
                        : "Off — ignored until /constitution on"
                      : isImage || (s.type === "audio" && isMediaValue(s.content))
                        ? s.mime ?? s.type
                        : sourcePreview(s.content)}
                  </span>
                  )}
                </button>
              )}
              {!isRenaming && !readOnly && (
                <LocalOnlyToggle state={localOnly} tbl="sources" id={s.id} title={s.title} notebookId={s.notebook_id} />
              )}
              {!isRenaming && !readOnly && retry && (
                <button
                  onClick={() =>
                    void (retry === "transcribe" ? retryTranscription(s) : retry === "visuals" ? retryVisuals(s) : retryIndex(s))
                  }
                  className="shrink-0 rounded-full border border-edge px-2 py-0.5 text-[11px] font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink"
                  title={
                    retry === "transcribe"
                      ? "Transcribe again (parts already done are kept)"
                      : retry === "visuals"
                        ? "Read its scanned pages and figures (pages already read are kept)"
                        : "Index for search again"
                  }
                >
                  {actionLabel}
                </button>
              )}
              {!isRenaming && canSaveAudio(s) && (
                <span className="relative shrink-0">
                  <button
                    onClick={() => void exportAudio(s)}
                    disabled={savingAudio === s.id}
                    className={`rounded p-0.5 transition-all hover:text-ink ${
                      savingAudio === s.id || audioMenu?.id === s.id ? "text-ink" : "text-ink-3 opacity-0 group-hover:opacity-100"
                    }`}
                    title="Save the audio as a file"
                    aria-label={`Save the audio of ${s.title}`}
                  >
                    {savingAudio === s.id ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />}
                  </button>
                  {audioMenu?.id === s.id && (
                    <>
                      <div className="fixed inset-0 z-10" onClick={() => setAudioMenu(null)} />
                      <div className="anim-menu absolute right-0 top-6 z-20 w-56 overflow-hidden rounded-xl border border-edge bg-panel py-1 shadow-lg">
                        {audioMenu.files.map((f) => (
                          <button
                            key={f.kind}
                            onClick={() => void saveAudio(s, f)}
                            className="flex w-full flex-col px-3 py-2 text-left transition-colors hover:bg-hover-soft"
                          >
                            <span className="text-[12.5px] font-medium">
                              {f.kind === "original" ? "Original" : "Compressed"}
                              {f.bytes ? <span className="font-normal text-ink-3"> · {fmtBytes(f.bytes)}</span> : null}
                            </span>
                            <span className="truncate text-[11px] text-ink-3">
                              {f.kind === "original" ? `As recorded · ${f.name}` : `Smaller, for sharing · .${f.name.split(".").pop()}`}
                            </span>
                          </button>
                        ))}
                      </div>
                    </>
                  )}
                </span>
              )}
              {!isRenaming && (
                <button
                  onClick={async () => {
                    await setSourcePinned(s.id, !s.pinned);
                    onChanged();
                  }}
                  className={`shrink-0 rounded p-0.5 transition-all hover:text-ink ${
                    s.pinned
                      ? "text-accent"
                      : "text-ink-3 opacity-0 group-hover:opacity-100"
                  }`}
                  title={s.pinned ? "Unpin source" : "Pin to top"}
                >
                  <Pin size={12} fill={s.pinned ? "currentColor" : "none"} />
                </button>
              )}
              {!isRenaming && !readOnly && (
                <button
                  onClick={() => {
                    setRenamingId(s.id);
                    setRenameDraft(s.title);
                  }}
                  className="shrink-0 rounded p-0.5 text-ink-3 opacity-0 transition-all hover:text-ink group-hover:opacity-100"
                  title="Rename source"
                >
                  <Pencil size={12} />
                </button>
              )}
              {!readOnly && (
              <button
                onClick={async () => {
                  const ok = await confirmAction({
                    title: "Remove source?",
                    message: `“${s.title}” will be removed from this notebook. This can't be undone.`,
                    confirmLabel: "Remove",
                  });
                  if (!ok) return;
                  await deleteSource(s.id);
                  onChanged();
                }}
                className="shrink-0 rounded p-0.5 text-ink-3 opacity-0 transition-all hover:text-danger group-hover:opacity-100"
                title="Remove source"
              >
                <X size={13} />
              </button>
              )}
            </div>
          );
        })}

        {busy && (
          <div className="flex items-center gap-2.5 px-2.5 py-2 text-[12.5px] text-ink-3">
            <Loader2 size={14} className="animate-spin" />
            <span className="truncate">Reading {busy}…</span>
          </div>
        )}
      </div>

      {whisperTip && (
        <div className="border-t border-edge-soft px-3.5 py-2.5 text-[11.5px] leading-snug text-ink-2">
          <p>
            Transcribe recordings free on this computer: download the built-in speech model. Recordings stay on your computer and
            don't use your AI allowance.
          </p>
          <div className="mt-1.5 flex gap-3">
            {onOpenSettings && (
              <button
                onClick={() => {
                  setWhisperTip(false);
                  openSettingsAt("local");
                  onOpenSettings();
                }}
                className="font-medium text-accent hover:underline"
              >
                Set it up
              </button>
            )}
            <button
              onClick={() => {
                setWhisperTip(false);
                dismissTip();
              }}
              className="text-ink-3 hover:text-ink"
            >
              Not now
            </button>
          </div>
        </div>
      )}

      {error && (
        <div className="border-t border-edge-soft px-3.5 py-2.5 text-[11.5px] leading-snug text-danger">
          {error}
        </div>
      )}

      <div className="shrink-0 border-t border-edge-soft px-3.5 py-2.5 text-[11.5px] text-ink-3">
        {sources.length} {sources.length === 1 ? "source" : "sources"}
      </div>

      {/* ------------------------------ modals ------------------------------ */}

      {pasteOpen && (
        <PasteTextModal
          onClose={() => setPasteOpen(false)}
          onAdd={async (title, text) => {
            await addSource(notebookId, "text", title, text);
            setPasteOpen(false);
            onChanged();
          }}
        />
      )}

      {constitutionOpen && (
        <ConstitutionPickerModal
          onClose={() => setConstitutionOpen(false)}
          onPick={async (body) => {
            await addSource(notebookId, "context", CONSTITUTION_TITLE, body);
            setConstitutionOpen(false);
            onChanged();
          }}
        />
      )}

      {linkOpen && (
        <LinkModal
          onClose={() => setLinkOpen(false)}
          onAdd={async (url) => {
            const { title, text, finalUrl } = await fetchLinkContent(url);
            await addSource(notebookId, "link", title, text, finalUrl);
            onChanged();
          }}
        />
      )}

      {viewing && (
        <SourceViewModal
          source={viewing}
          onClose={() => setViewing(null)}
          onChanged={onChanged}
          showDetails={showDetails}
        />
      )}
    </div>
  );
}

function PasteTextModal({
  onClose,
  onAdd,
}: {
  onClose: () => void;
  onAdd: (title: string, text: string) => Promise<void>;
}) {
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  return (
    <Modal title="Paste text" onClose={onClose} wide>
      <div className="flex flex-col gap-3.5">
        <input
          autoFocus
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Title"
          className="w-full rounded-lg border border-edge bg-panel px-3 py-2 text-[13.5px] outline-none placeholder:text-ink-3 focus:border-ink-3"
        />
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Paste your notes, transcript, or any text here…"
          rows={10}
          className="w-full resize-none rounded-lg border border-edge bg-panel px-3 py-2 text-[13px] leading-relaxed outline-none placeholder:text-ink-3 focus:border-ink-3"
        />
        <div className="flex justify-end">
          <PrimaryButton
            disabled={!text.trim()}
            onClick={() => onAdd(title.trim() || "Pasted text", text.trim())}
          >
            Add source
          </PrimaryButton>
        </div>
      </div>
    </Modal>
  );
}

/** Links fetched at once — enough to be quick without hammering anything. */
const LINK_CONCURRENCY = 3;

type LinkStatus = { url: string; state: "waiting" | "fetching" | "added" | "failed"; error?: string };

/** Add one link or a whole list (one per line); each becomes its own source. */
function LinkModal({
  onClose,
  onAdd,
}: {
  onClose: () => void;
  /** Fetch and save one link; throws with a readable message on failure. */
  onAdd: (url: string) => Promise<void>;
}) {
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [statuses, setStatuses] = useState<LinkStatus[]>([]);
  const urls = parseLinkList(draft);

  const submit = async () => {
    if (urls.length === 0 || busy) return;
    setBusy(true);
    const list: LinkStatus[] = urls.map((url) => ({ url, state: "waiting" }));
    setStatuses(list);
    const set = (i: number, patch: Partial<LinkStatus>) =>
      setStatuses((cur) => cur.map((s, j) => (j === i ? { ...s, ...patch } : s)));

    let next = 0;
    const worker = async () => {
      while (next < list.length) {
        const i = next++;
        set(i, { state: "fetching" });
        try {
          await onAdd(list[i].url);
          list[i] = { ...list[i], state: "added" };
          set(i, { state: "added" });
        } catch (e) {
          const error = e instanceof Error ? e.message : String(e);
          list[i] = { ...list[i], state: "failed", error };
          set(i, { state: "failed", error });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(LINK_CONCURRENCY, list.length) }, worker));

    const failed = list.filter((s) => s.state === "failed");
    setBusy(false);
    if (failed.length === 0) return onClose();
    // keep only what failed in the box, ready to fix or retry
    setDraft(failed.map((s) => s.url).join("\n"));
  };

  const added = statuses.filter((s) => s.state === "added").length;
  const failedCount = statuses.filter((s) => s.state === "failed").length;

  return (
    <Modal title="Add links" onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        className="flex flex-col gap-3"
      >
        <textarea
          autoFocus
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            // Enter starts a new line (lists are typed one link per line);
            // only the button — or ⌘/Ctrl+Enter — fetches
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              void submit();
            }
          }}
          disabled={busy}
          rows={5}
          placeholder={"Paste one or more links, one per line\nhttps://example.com/article\nhttps://www.youtube.com/watch?v=…"}
          aria-label="Links to add"
          className="w-full resize-y rounded-lg border border-edge bg-panel px-3 py-2 font-mono text-[12.5px] leading-relaxed outline-none placeholder:text-ink-3 focus:border-ink-3 disabled:opacity-60"
        />
        {statuses.length > 0 && (
          <ul className="flex max-h-48 flex-col gap-1 overflow-y-auto">
            {statuses.map((s) => (
              <li key={s.url} className="flex items-start gap-2 text-[12px] leading-snug">
                <span className="mt-px shrink-0">
                  {s.state === "added" ? (
                    <Check size={13} strokeWidth={2.4} className="text-ok" />
                  ) : s.state === "failed" ? (
                    <CircleAlert size={13} className="text-danger" />
                  ) : s.state === "fetching" ? (
                    <Loader2 size={13} className="animate-spin text-ink-3" />
                  ) : (
                    <span className="block h-[13px] w-[13px] rounded-full border border-edge" />
                  )}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-mono text-ink-2" title={s.url}>
                    {s.url}
                  </span>
                  {s.error && <span className="block text-danger">{s.error}</span>}
                </span>
              </li>
            ))}
          </ul>
        )}
        <div className="flex items-center justify-end gap-2">
          <span className="mr-auto text-[11.5px] text-ink-3">
            {busy
              ? `${added + failedCount} of ${statuses.length} done…`
              : failedCount > 0
                ? `Added ${added}, ${failedCount} failed — fix or remove ${failedCount === 1 ? "it" : "them"} and try again.`
                : urls.length > 1
                  ? `${urls.length} links · ⌘Enter to add`
                  : "One link per line · ⌘Enter to add"}
          </span>
          <PrimaryButton type="submit" disabled={urls.length === 0 || busy}>
            {busy ? "Fetching…" : urls.length > 1 ? `Fetch & add ${urls.length} links` : "Fetch & add"}
          </PrimaryButton>
        </div>
      </form>
    </Modal>
  );
}

/* ------------------------------ source status ------------------------------ */

/* ------------------------------ search & filter ----------------------------- */

/** Sources in a notebook before its list gets a search box and type filters. */
const SEARCH_FROM = 8;

type KindFilter = "all" | "pdf" | "doc" | "audio" | "link" | "text" | "image";

/** Which source types each filter shows ("Docs" covers Word, PowerPoint, Excel and ePub files). */
const KIND_TYPES: Record<Exclude<KindFilter, "all">, Source["type"][]> = {
  pdf: ["pdf"],
  doc: ["file"],
  audio: ["audio"],
  link: ["link"],
  text: ["text"],
  image: ["image"],
};

const KIND_LABEL: Record<KindFilter, string> = {
  all: "All",
  pdf: "PDFs",
  doc: "Docs & slides",
  audio: "Recordings",
  link: "Links",
  text: "Notes",
  image: "Images",
};

const TIP_KEY = "brewlm.tip.builtinTranscription";

function tipDismissed(): boolean {
  try {
    return localStorage.getItem(TIP_KEY) === "1";
  } catch {
    return false;
  }
}

function dismissTip() {
  try {
    localStorage.setItem(TIP_KEY, "1");
  } catch {
    /* shown again next time: harmless */
  }
}

/**
 * What a source row says about its state: live work and failures from this
 * session (sourceStatus.ts), else what its stored state shows — a recording
 * cut off by a quit before it was saved, or one not transcribed yet.
 */
function rowStatus(s: Source, live: SourceStatus | undefined): SourceStatus | null {
  if (live) return live;
  if (s.type !== "audio" || s.text) return null;
  if (s.content === RECORDING_PENDING && !recordingQueued(s.id))
    return { kind: "failed", message: "BrewLM closed before this recording was saved. Remove it and add the file again." };
  if (isMediaValue(s.content)) return { kind: "failed", message: "Not transcribed yet, so the AI can't read it.", retry: "transcribe" };
  return null;
}

function SourceStatusLine({ status }: { status: SourceStatus }) {
  if (status.kind === "working") {
    const pct = status.progress !== undefined ? Math.round(status.progress * 100) : null;
    return (
      <span className="mt-1 block">
        <span className="flex items-center gap-1.5 text-[11px] text-ink-2">
          <Loader2 size={11} className="shrink-0 animate-spin" />
          <span className="truncate">
            {status.label}
            {pct !== null ? ` · ${pct}%` : "…"}
          </span>
        </span>
        {pct !== null && (
          <span className="mt-1 block h-[3px] w-full overflow-hidden rounded-full bg-hover">
            <span className="block h-full rounded-full bg-accent transition-[width] duration-300" style={{ width: `${pct}%` }} />
          </span>
        )}
      </span>
    );
  }
  return (
    <span
      className={`mt-0.5 flex items-start gap-1 text-[11px] leading-snug ${status.kind === "failed" ? "text-danger" : "text-ink-3"}`}
      title={status.message}
    >
      <CircleAlert size={11} className="mt-[1px] shrink-0" />
      <span className="line-clamp-2">{status.message}</span>
    </span>
  );
}
