/** Shared file ingestion: turns dropped/picked files into notebook sources. */

import { compressRecording } from "./audioEncode";
import { MAX_SYNC_FILE_BYTES, putBlob } from "./blobs";
import { addSource, setSourceContent, setSourceOriginal, setSourceText, sourceExists } from "./db";
import { fitsInSync } from "./sync";
import { docxImages, extractFileText, pptxSlideImages } from "./extractors";
import { describeImage, transcribeAudio, transcribeSource } from "./media";
import { indexInBackground } from "./rag";
import { loadSettings } from "./settings";
import { classifyFile, readFileAsDataUrl, readPdf } from "./source";
import { announceSourcesChanged, setSourceStatus, sourceStatus } from "./sourceStatus";
import type { Settings, Source } from "./types";
import { queueVisuals, type VisualTask } from "./visualRead";

const MB = 1024 * 1024;
const MAX_BINARY_BYTES = 8 * MB; // 8 MB for originals kept as-is (images, audio that couldn't be compressed)
/**
 * Largest original recording kept beside its speech copy (Settings → Keep
 * original audio): it's read into memory whole to be stored. 4 hours of the
 * in-app recorder's high-quality audio is about 230 MB.
 */
export const MAX_ORIGINAL_BYTES = 1024 * MB;

/**
 * PDFs, documents and images are read whole into memory before anything
 * else happens, so a huge one could freeze or crash the app. Files over these
 * are refused by their size alone, without reading them. (Audio and video are
 * read in pieces and have no such limit.)
 */
export const MAX_READ_BYTES: Partial<Record<Source["type"], number>> = {
  pdf: 200 * MB,
  text: 100 * MB,
  file: 100 * MB,
  image: 50 * MB,
};
const READ_KIND: Partial<Record<Source["type"], string>> = { pdf: "PDFs", text: "Documents", file: "Documents", image: "Images" };

/** Why a file is refused before it's read, or null when its size is fine. */
export function tooLargeToRead(type: Source["type"], name: string, size: number): string | null {
  const limit = MAX_READ_BYTES[type];
  if (!limit || size <= limit) return null;
  return `${name} is ${Math.round(size / MB).toLocaleString()} MB. ${READ_KIND[type]} can be up to ${limit / MB} MB, so it wasn't added.`;
}

/** Above the biggest phone cameras (200 megapixels). A few kilobytes can claim far more, and drawing it would use up memory. */
const MAX_PIXELS = 250_000_000;

/** An image's size is known once its header is read, before it's drawn. One that can't be opened is left to the image reader. */
async function tooManyPixels(file: File): Promise<boolean> {
  if (typeof Image === "undefined" || typeof URL.createObjectURL !== "function") return false;
  const url = URL.createObjectURL(file);
  try {
    return await new Promise<boolean>((resolve) => {
      const img = new Image();
      img.onload = () => resolve(img.naturalWidth * img.naturalHeight > MAX_PIXELS);
      img.onerror = () => resolve(false);
      img.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** "5 h 12 min" */
function hoursMinutes(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.round((seconds % 3600) / 60);
  return h ? `${h} h ${m} min` : `${m} min`;
}

export interface IngestResult {
  added: Source[];
  errors: string[];
  /**
   * Recordings are prepared and transcribed in the background, one after
   * another, so adding a semester of lectures doesn't hold the app; scanned
   * pages, figures and slide pictures are read the same way. This settles
   * when this batch's are done, with any warnings; callers that need the text
   * right away (a file dropped into chat) wait for it.
   */
  pending: Promise<string[]>;
}

/* ---------------------------- recordings queue ---------------------------- */

/**
 * Content of a recording added but not yet stored: it's compressed and saved
 * in the background. Should BrewLM quit before that, the source keeps this,
 * and the Sources list asks for the file again.
 */
export const RECORDING_PENDING = "[recording being added]";

/** Recordings waiting or under way, one at a time: transcription is the slow, metered step. */
let recordingQueue: Promise<unknown> = Promise.resolve();
/** Sources of recordings in the queue (a pending one not here was cut off by a quit). */
const queuedRecordings = new Set<string>();

export function recordingQueued(id: string): boolean {
  return queuedRecordings.has(id);
}

function enqueue<T>(id: string, job: () => Promise<T>, fallback: T): Promise<T> {
  queuedRecordings.add(id);
  const run = recordingQueue.then(job).catch((e) => {
    console.warn("ingest: recording job failed", e);
    return fallback;
  });
  recordingQueue = run.finally(() => queuedRecordings.delete(id));
  return run;
}

/**
 * Store a just-added recording (compressed to speech audio when this device
 * can), then transcribe it, then index it. Each step is visible in the
 * Sources list; once the recording is stored, a failure can be retried there.
 */
async function prepareRecording(src: Source, file: File, settings: Settings): Promise<string[]> {
  const warnings: string[] = [];
  // Removed while it waited: nothing to do, and nothing to pay for.
  if (!(await sourceExists(src.id))) return gone(src);
  setSourceStatus(src.id, { kind: "working", label: "Preparing audio" });
  const recording = await compressRecording(file).catch(() => null);
  if (recording) {
    src.content = await putBlob(recording.bytes, "m4a");
    src.mime = "audio/mp4";
  } else if (file.size <= MAX_BINARY_BYTES) {
    src.content = await readFileAsDataUrl(file);
  }
  if (recording || file.size <= MAX_BINARY_BYTES) {
    if (!(await sourceExists(src.id))) return gone(src);
    await setSourceContent(src.id, src.content, src.mime);
    announceSourcesChanged(src.notebook_id);
    // The file as recorded or added, kept too (this device only) — unless the speech copy is that file.
    if (settings.keepOriginalAudio && (!recording || recording.bytes.length !== file.size)) {
      if (file.size <= MAX_ORIGINAL_BYTES) {
        try {
          const ext = /\.([a-z0-9]{1,5})$/i.exec(file.name)?.[1]?.toLowerCase() ?? "bin";
          const ref = await putBlob(new Uint8Array(await file.arrayBuffer()), ext);
          await setSourceOriginal(src.id, ref, file.name, file.size);
        } catch (e) {
          console.warn("ingest: couldn't keep the original recording", e);
          warnings.push(`${file.name}: added, but its original file couldn't be kept (only the compressed copy is).`);
        }
      } else {
        warnings.push(`${file.name}: added. Its original file is over 1 GB, so only the compressed copy is kept.`);
      }
    }
    // Stored: from here a failure is retried from the kept recording.
    if (await transcribeSource(src, settings)) indexInBackground([src]);
    else {
      const st = sourceStatus(src.id);
      if (st?.kind === "failed") warnings.push(`${file.name}: added, but the AI can't read it yet — ${st.message}`);
    }
  } else {
    // This device couldn't extract the audio and the file is too big to keep: one go, from the file itself.
    const media = await transcribeAudio(file, file.name, settings, {
      key: src.id,
      onProgress: (label, progress) => setSourceStatus(src.id, { kind: "working", label, progress }),
    });
    src.content = `[audio attached but too large to embed: ${(file.size / MB).toFixed(1)} MB]`;
    await setSourceContent(src.id, src.content);
    if (media.text) {
      await setSourceText(src.id, media.text);
      src.text = media.text;
      setSourceStatus(src.id, null);
      indexInBackground([src]);
    } else {
      const why = media.warning ?? "couldn't transcribe it.";
      setSourceStatus(src.id, { kind: "failed", message: why.charAt(0).toUpperCase() + why.slice(1) });
      warnings.push(`${file.name}: added, but the AI can't read it — ${why}`);
    }
  }
  // Over about 4½ hours the compressed recording passes Sync's file limit: it stays here (sync.ts skips it).
  if (recording && recording.bytes.length > MAX_SYNC_FILE_BYTES) {
    const note = `Its recording is ${hoursMinutes(recording.duration)} (${Math.round(recording.bytes.length / MB)} MB), over Sync's 100 MB limit, so it plays only on this device. The transcript syncs as usual.`;
    warnings.push(`${file.name}: added. ${note}`);
    if (src.text) setSourceStatus(src.id, { kind: "note", message: note });
  } else if (recording && settings.keepRecordings && fitsInSync(recording.bytes.length) === false) {
    // Sync storage nearly full: the recording waits here (sync.ts), the transcript goes.
    const note = `Your Sync storage is nearly full, so this ${Math.round(recording.bytes.length / MB)} MB recording stays on this device until there's room. The transcript syncs as usual.`;
    warnings.push(`${file.name}: added. ${note}`);
    if (src.text) setSourceStatus(src.id, { kind: "note", message: note });
  }
  announceSourcesChanged(src.notebook_id);
  return warnings;
}

/** A source removed while its recording waited or was being prepared. */
function gone(src: Source): string[] {
  setSourceStatus(src.id, null);
  return [];
}

/** The Sources list's Retry on a recording whose transcription failed: only the failed pieces are redone. */
export function retryTranscription(src: Source): Promise<boolean> {
  setSourceStatus(src.id, { kind: "working", label: "Waiting to transcribe" });
  return enqueue(
    src.id,
    async () => {
      if (!(await sourceExists(src.id))) return !gone(src);
      const ok = await transcribeSource(src);
      if (ok) indexInBackground([src]);
      announceSourcesChanged(src.notebook_id);
      return ok;
    },
    false
  );
}

export async function ingestFiles(
  notebookId: string,
  files: FileList | File[],
  onBusy?: (name: string | null) => void,
  /** Settings that differ for these files (the recorder's "Save the raw audio file"). */
  overrides?: Partial<Settings>
): Promise<IngestResult> {
  // Copied before anything waits: a file picker's own list is emptied as soon
  // as the picker is reset, which would leave nothing to add.
  const picked = Array.from(files);
  const added: Source[] = [];
  const errors: string[] = [];
  const recordings: Promise<string[]>[] = [];
  /** Scanned pages, figures and slide pictures being read in the background (visualRead.ts). */
  const visualJobs: Promise<string[]>[] = [];
  const settings = { ...(await loadSettings()), ...overrides };
  for (const file of picked) {
    const type = classifyFile(file);
    const refused = tooLargeToRead(type, file.name, file.size);
    if (refused) {
      errors.push(refused);
      continue;
    }
    onBusy?.(file.name);
    try {
      if (type === "pdf") {
        // Laid-out text, plus the pages the image reader should go through:
        // scans (no text layer) always, figure pages per Settings.
        const { text, visuals } = await readPdf(file, { figures: settings.figureReading });
        if (text.replace(/\[Page \d+\]/g, "").trim().length < 200 && visuals.length === 0) {
          errors.push(`${file.name}: almost no text or pictures to read — it may be empty. It was added, but the AI has nothing to go on.`);
        }
        const src = await addSource(notebookId, "pdf", file.name, text, file.type);
        added.push(src);
        if (visuals.length) visualJobs.push(queueVisuals(src, visuals, file));
      } else if (type === "text" || type === "file") {
        // Office/eBook formats are parsed from their XML, markup formats are
        // cleaned, plain text is decoded (UTF-8 → cp1252 fallback), and
        // unreadable binaries throw — so garbage bytes never become a source.
        const { text, warning } = await extractFileText(file);
        // A deck's or Word document's pictures are described in the background;
        // an image-only deck is then readable after all.
        const describe = settings.figureReading !== "off";
        const pictures: VisualTask[] =
          describe && /\.pptx$/i.test(file.name)
            ? pptxSlideImages(new Uint8Array(await file.arrayBuffer())).map((p) => ({ kind: "image" as const, slide: p.slide, bytes: p.bytes, mime: p.mime }))
            : describe && /\.docx$/i.test(file.name)
              ? docxImages(new Uint8Array(await file.arrayBuffer())).map((p) => ({ kind: "docImage" as const, n: p.n, bytes: p.bytes, mime: p.mime }))
              : [];
        if (warning && pictures.length === 0) errors.push(warning);
        const src = await addSource(
          notebookId,
          type,
          file.name,
          text || (pictures.length ? "" : `Could not extract text from ${file.name}.`),
          file.type || null
        );
        added.push(src);
        if (pictures.length) visualJobs.push(queueVisuals(src, pictures));
      } else if (type === "image") {
        if (await tooManyPixels(file)) {
          errors.push(`${file.name} has too many pixels to open safely, so it wasn't added. Save a smaller copy and add that.`);
          continue;
        }
        // The image is kept for preview, and described + OCR'd so the model can read it.
        const media = await describeImage(file);
        if (media.warning) errors.push(`${file.name}: added, but the AI can't read it yet — ${media.warning}`);
        const content =
          file.size > MAX_BINARY_BYTES
            ? `[image attached but too large to embed: ${(file.size / 1024 / 1024).toFixed(1)} MB]`
            : await readFileAsDataUrl(file);
        added.push(await addSource(notebookId, type, file.name, content, file.type, media.text));
      } else {
        // Audio / video: listed at once, then compressed (video dropped),
        // stored and transcribed in the background, one recording at a time.
        // Without a recording kept (transcript only), it's dropped once the
        // transcript exists (media.ts transcribeSource).
        const src = await addSource(notebookId, type, file.name, RECORDING_PENDING, file.type || null);
        setSourceStatus(src.id, { kind: "working", label: "Waiting to transcribe" });
        added.push(src);
        recordings.push(enqueue(src.id, () => prepareRecording(src, file, settings), [`${file.name}: couldn't be added.`]));
      }
    } catch (e) {
      errors.push(`Failed to add ${file.name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  onBusy?.(null);
  // Chunk + embed new sources in the background, one at a time, so their
  // content is searchable by the time the first question lands (failures
  // show in the Sources list, and the lazy ensureIndexed path retries before
  // the next prompt). Recordings index once transcribed.
  indexInBackground(added.filter((s) => s.type !== "audio"));
  return { added, errors, pending: Promise.all([...recordings, ...visualJobs]).then((w) => w.flat()) };
}
