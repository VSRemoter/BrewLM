import { ChevronLeft, ChevronRight, Landmark, Link2, Trash2 } from "lucide-react";
import { useDeferredValue, useMemo, useState } from "react";
import { isMediaValue, mediaSrc } from "../lib/blobs";
import { MEDIA_NOT_SHARED } from "../lib/share";
import { deleteSource, updateSource } from "../lib/db";
import { RECORDING_PENDING, recordingQueued } from "../lib/ingest";
import { fmtItemStorage, useItemStorage } from "../lib/storage";
import type { Source } from "../lib/types";
import { sectionFor, textSections } from "../lib/textSections";
import type { CiteTarget } from "../lib/citations";
import { GhostButton, Modal, PrimaryButton } from "./ui";

/** Words in `text`, counted without splitting it (a textbook is a million characters). */
function countWords(text: string): number {
  let words = 0;
  let inWord = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    // Whitespace as /\s/ sees it in practice: space, tab, newlines, NBSP and the Unicode spaces.
    const space = c === 32 || (c >= 9 && c <= 13) || c === 160 || c === 0xfeff || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0x1680;
    if (space) inWord = false;
    else if (!inWord) {
      inWord = true;
      words++;
    }
  }
  return words;
}

/**
 * Text longer than this opens read-only, a section at a time: a whole
 * textbook in one editable box freezes the window.
 */
const PAGED_VIEW_CHARS = 200_000;
/** Read-only, one section at a time, with a box to jump to any section. */
function PagedText({ text, tall = false, target }: { text: string; tall?: boolean; target?: CiteTarget }) {
  const sections = useMemo(() => textSections(text), [text]);
  // A cited page, slide or time opens on its section.
  const [at, setAt] = useState(() => (target ? sectionFor(text, sections, target) : 0));
  const [jump, setJump] = useState("");
  const i = Math.min(at, sections.length - 1);
  const cur = sections[i];
  const go = (n: number) => setAt(Math.max(0, Math.min(sections.length - 1, n)));
  const byPage = cur.label.startsWith("Page");
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-2 text-[11.5px] text-ink-3">
        <button
          onClick={() => go(i - 1)}
          disabled={i === 0}
          className="rounded p-0.5 hover:bg-hover hover:text-ink disabled:opacity-40"
          aria-label="Previous"
        >
          <ChevronLeft size={14} />
        </button>
        <span>
          {cur.label} · {i + 1} of {sections.length.toLocaleString()}
        </span>
        <button
          onClick={() => go(i + 1)}
          disabled={i === sections.length - 1}
          className="rounded p-0.5 hover:bg-hover hover:text-ink disabled:opacity-40"
          aria-label="Next"
        >
          <ChevronRight size={14} />
        </button>
        <form
          className="ml-auto flex items-center gap-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            const n = Number(jump);
            if (!Number.isFinite(n) || n < 1) return;
            // A page number finds that page; otherwise it's the section's position.
            const hit = byPage ? sections.findIndex((x) => x.label === `Page ${n}`) : n - 1;
            if (hit >= 0) go(hit);
            setJump("");
          }}
        >
          <input
            value={jump}
            onChange={(e) => setJump(e.target.value.replace(/\D/g, ""))}
            placeholder={byPage ? "Page" : "Section"}
            inputMode="numeric"
            className="w-16 rounded-md border border-edge bg-panel px-2 py-0.5 text-[11.5px] outline-none focus:border-ink-3"
            aria-label={byPage ? "Go to page" : "Go to section"}
          />
          <button type="submit" className="rounded-md px-1.5 py-0.5 font-medium text-ink-2 hover:bg-hover hover:text-ink">
            Go
          </button>
        </form>
      </div>
      <div
        className={`${tall ? "h-[340px]" : "max-h-56"} overflow-y-auto whitespace-pre-wrap rounded-lg border border-edge bg-canvas px-3 py-2 font-mono text-[12px] leading-relaxed text-ink-2`}
      >
        {text.slice(cur.start, cur.end)}
      </div>
    </div>
  );
}

export default function SourceViewModal({
  source,
  onClose,
  onChanged,
  showDetails = false,
  target,
}: {
  source: Source;
  onClose: () => void;
  onChanged: () => void;
  /** Response details setting: show the space the source takes. */
  showDetails?: boolean;
  /** Opened from a citation: show this page, slide or time (and play a recording from it). */
  target?: CiteTarget;
}) {
  const [title, setTitle] = useState(source.title);
  const [content, setContent] = useState(source.content);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  // Counted from a deferred copy, and only when the text changes: typing in a
  // big source (or in the title) stays responsive.
  const deferredContent = useDeferredValue(content);
  const words = useMemo(() => countWords(deferredContent), [deferredContent]);
  const storage = useItemStorage("source", source.id, showDetails, source.content);
  const storageLine = storage ? fmtItemStorage(storage) : "";

  const isConstitution = source.type === "context";
  const isImage = source.type === "image" && isMediaValue(source.content);
  const isAudio = source.type === "audio" && isMediaValue(source.content);
  const isMedia = source.type === "image" || source.type === "audio";
  const isTextLike = !isImage && !isAudio;
  // Too long to edit here: shown read-only in sections (the title can still change).
  // Opened from a citation, it reads the same way, at the cited place.
  const paged = isTextLike && !isMedia && (source.content.length > PAGED_VIEW_CHARS || !!target);
  /** A cited time in a recording: start playing from it once it can. */
  const seek = (el: HTMLAudioElement | null) => {
    if (!el || target?.time === undefined || el.dataset.sought) return;
    el.dataset.sought = "1";
    const start = () => {
      el.currentTime = target.time!;
      void el.play().catch(() => {});
    };
    if (el.readyState >= 1) start();
    else el.addEventListener("loadedmetadata", start, { once: true });
  };
  const dirty =
    title.trim() !== source.title || content !== source.content;

  const save = async () => {
    if (!dirty) return onClose();
    await updateSource(source.id, title.trim() || source.title, content);
    onChanged();
    onClose();
  };

  const doDelete = async () => {
    await deleteSource(source.id);
    onChanged();
    onClose();
  };

  return (
    <Modal title={isConstitution ? "Notebook constitution" : "Source"} onClose={onClose} wide>
      <div className="flex flex-col gap-3">
        {isConstitution && (
          <div className="flex items-start gap-2 rounded-lg border border-edge bg-canvas px-3 py-2 text-[12px] leading-relaxed text-ink-2">
            <Landmark size={14} strokeWidth={1.8} className="mt-0.5 shrink-0" />
            <span>
              This file shapes how the AI behaves, formats answers, and creates study
              materials in this notebook. Edits apply to your next message. Deleting it
              restores default behavior.
            </span>
          </div>
        )}

        {/* title */}
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          className="w-full rounded-lg border border-edge bg-panel px-3 py-2 text-[13px] font-medium outline-none focus:border-ink-3"
          aria-label="Source title"
        />

        {/* meta row */}
        <div className="flex items-center gap-2 text-[11px] text-ink-3">
          <span className="rounded-full border border-edge px-2 py-0.5 uppercase tracking-wide">
            {source.type}
          </span>
          {isTextLike && (
            <span>
              {content.length.toLocaleString()} chars ·{" "}
              {words.toLocaleString()} words
            </span>
          )}
          {source.mime && !isImage && !isAudio && source.type === "link" && (
            <span className="flex min-w-0 items-center gap-1">
              <Link2 size={10} />
              <span className="truncate">{source.mime}</span>
            </span>
          )}
          {storageLine && (
            <span
              className="ml-auto shrink-0"
              title="Space this source takes, files included; Sync storage is what counts toward your Sync limit"
            >
              {storageLine}
            </span>
          )}
        </div>

        {/* body */}
        {isImage ? (
          <img
            src={mediaSrc(source.content)}
            alt={source.title}
            className="max-h-64 w-auto self-center rounded-lg border border-edge object-contain"
          />
        ) : isAudio ? (
          <audio ref={seek} controls src={mediaSrc(source.content)} className="w-full" />
        ) : null}

        {source.content === MEDIA_NOT_SHARED && (
          <p className="rounded-lg border border-edge bg-canvas px-3 py-2 text-[12px] leading-relaxed text-ink-3">
            The owner shared this notebook without its media, so only the {source.type === "image" ? "image's description" : "transcript"} is
            here.
          </p>
        )}

        {/* media: the description/transcript is all the model ever reads */}
        {isMedia && (
          <div className="flex flex-col gap-1.5">
            <span className="text-[11px] font-medium uppercase tracking-wide text-ink-3">
              What the AI sees
            </span>
            {source.text && (source.text.length > PAGED_VIEW_CHARS || target) ? (
              <PagedText text={source.text} target={target} />
            ) : source.text ? (
              <div className="max-h-56 overflow-y-auto whitespace-pre-wrap rounded-lg border border-edge bg-canvas px-3 py-2 text-[12px] leading-relaxed text-ink-2">
                {source.text}
              </div>
            ) : source.content === MEDIA_NOT_SHARED ? null : source.content === RECORDING_PENDING ? (
              <p className="rounded-lg border border-edge bg-canvas px-3 py-2 text-[12px] leading-relaxed text-ink-3">
                {recordingQueued(source.id)
                  ? "Nothing yet — it's being transcribed in the background. The Sources list shows how far along it is."
                  : "Nothing — BrewLM closed before this recording was saved. Delete it and add the file again."}
              </p>
            ) : !isMediaValue(source.content) ? (
              <p className="rounded-lg border border-edge bg-canvas px-3 py-2 text-[12px] leading-relaxed text-ink-3">
                Nothing — this file was too large to {source.type === "image" ? "analyze" : "transcribe"}. Split or
                compress it and add it again.
              </p>
            ) : (
              <p className="rounded-lg border border-edge bg-canvas px-3 py-2 text-[12px] leading-relaxed text-ink-3">
                Not readable yet — BrewLM will {source.type === "image" ? "describe this image" : "transcribe this recording"} before
                your next question once a suitable API key is set in Settings
                {source.type === "audio" ? " (OpenAI or OpenRouter)" : ""}.
              </p>
            )}
          </div>
        )}

        {paged && (
          <>
            <PagedText text={source.content} tall target={target} />
            <p className="text-[11px] text-ink-3">
              {source.content.length > PAGED_VIEW_CHARS
                ? "Too long to edit here, so it opens read-only. You can still rename it."
                : "Opened at the place the reply cites. Open it from the Sources list to edit it."}
            </p>
          </>
        )}

        {isTextLike && !isMedia && !paged && (
          <textarea
            value={content}
            onChange={(e) => setContent(e.target.value)}
            rows={14}
            spellCheck={false}
            className="w-full resize-none rounded-lg border border-edge bg-panel px-3 py-2 font-mono text-[12px] leading-relaxed outline-none focus:border-ink-3"
            aria-label="Source content"
          />
        )}

        {/* actions */}
        <div className="flex items-center justify-between pt-1">
          {confirmingDelete ? (
            <span className="flex items-center gap-2 text-[12px] text-ink-2">
              Delete forever?
              <button
                onClick={doDelete}
                className="rounded-full bg-danger px-3 py-1.5 text-[12px] font-medium text-accent-ink transition-opacity hover:opacity-85"
              >
                Delete
              </button>
              <button
                onClick={() => setConfirmingDelete(false)}
                className="text-ink-3 hover:text-ink"
              >
                Keep
              </button>
            </span>
          ) : (
            <button
              onClick={() => setConfirmingDelete(true)}
              className="flex items-center gap-1.5 rounded-full border border-edge px-3 py-1.5 text-[12px] font-medium text-ink-3 transition-colors hover:border-danger-edge hover:bg-danger-bg hover:text-danger"
            >
              <Trash2 size={12.5} /> Delete
            </button>
          )}
          <div className="flex items-center gap-2">
            <GhostButton onClick={onClose}>Cancel</GhostButton>
            <PrimaryButton onClick={save} disabled={!dirty}>
              Save changes
            </PrimaryButton>
          </div>
        </div>
      </div>
    </Modal>
  );
}
