/**
 * Reading what a document's text layer leaves out, in the background, with
 * the image reader (media.ts describeImage):
 *
 * - scanned PDF pages (no text layer): their text, transcribed;
 * - figure pages of a PDF (slide decks, or every PDF if the user chose so):
 *   the diagrams, charts and pictures, described;
 * - pictures placed on PowerPoint slides and in Word documents: described.
 *
 * What it reads goes into the source's text right after the page or slide it
 * came from ("[Page 12]…(Scanned page, read by AI)…"), and the source is
 * indexed again. Like recordings, each source shows its progress in the
 * Sources list; pages read before a failure are kept, and Retry reads only
 * the rest. The file is held in memory until then (not stored), so after a
 * restart a failed source has to be added again.
 */
import { sourceTitleContent, updateSource } from "./db";
import { describeImage, mediaProviders } from "./media";
import { indexInBackground } from "./rag";
import { loadSettings } from "./settings";
import { openPdf } from "./source";
import { announceSourcesChanged, setSourceStatus } from "./sourceStatus";
import type { Settings, Source } from "./types";

export type VisualTask =
  | { kind: "scan" | "figure"; page: number }
  | { kind: "image"; slide: number; bytes: Uint8Array; mime: string }
  /** A picture in a Word document, at its "[Picture N]" marker (extractors.ts). */
  | { kind: "docImage"; n: number; bytes: Uint8Array; mime: string };

/** More pages than this aren't read until the user asks (Sources list button), with an estimate. */
export const AUTO_VISUAL_LIMIT = 150;
/** Pages or pictures read at once from the cloud (a local model takes one at a time). */
const CLOUD_LANES = 3;
/** Longest side of a page drawn for reading: small print stays legible. */
const PAGE_SIDE = 1800;
/** Rough seconds per page or picture, for the time estimate. */
const SECONDS_EACH = { cloud: 8, local: 30 };

const SCAN_PROMPT = `This is a scanned page from a document a student is studying. Transcribe ALL of its text verbatim, in reading order (a two-column page: the left column, then the right), keeping headings, lists, footnotes and tables (as markdown tables). Write equations as LaTeX. If the page has figures or diagrams, describe each after the text under "Figures:", with every label. Output only the page's content, no commentary.`;

const FIGURE_PROMPT = `This is a page from a document a student is studying. Its text has already been extracted, so don't repeat ordinary body text. Describe only what text alone can't convey: each figure, diagram, chart, graph, table drawn as an image, chemical structure, anatomical or medical image, or photo — with every label, axis, unit, value, arrow and what it shows. Write equations as LaTeX. If the page has none of these, reply exactly NONE.`;

const SLIDE_IMAGE_PROMPT = `This picture is in material a student is studying (a lecture slide or a document). Describe it for someone who can't see it: transcribe any text and labels verbatim; for a diagram, every element, arrow and label; for a chart, its type, axes, units, values and trend; for a medical, scientific or other technical image, what it shows and its notable findings. If it's only decorative (a logo, a stock photo, a background, an icon), reply exactly NONE.`;

/* ----------------------------- merging results ----------------------------- */

export interface VisualAddition {
  marker: "Page" | "Slide" | "Picture";
  n: number;
  kind: VisualTask["kind"];
  text: string;
}

function block(a: VisualAddition): string {
  if (a.kind === "scan") return `(Scanned page, read by AI)\n${a.text}`;
  if (a.kind === "figure") return `[Figures on page ${a.n}, described by AI]\n${a.text}`;
  if (a.kind === "docImage") return `[Picture ${a.n}, described by AI]\n${a.text}`;
  return `[Picture on slide ${a.n}, described by AI]\n${a.text}`;
}

/**
 * Put each addition at the end of its page's or slide's section of `text`
 * (sections start at "[Page N]" / "[Slide N]"). A section that isn't there
 * (a slide with no text of its own) is added, in order.
 */
export function mergeVisuals(text: string, adds: VisualAddition[]): string {
  if (adds.length === 0) return text;
  // Word pictures: the description takes the place of the picture's marker line
  // (a decorative one, with nothing to say, just loses its marker).
  const pictures = adds.filter((a) => a.marker === "Picture");
  for (const a of pictures) {
    const line = new RegExp(String.raw`^\[Picture ${a.n}\]$`, "m");
    if (line.test(text)) text = text.replace(line, a.text ? block(a) : "").replace(/\n{3,}/g, "\n\n");
    else if (a.text) text = `${text.replace(/\s+$/, "")}\n\n${block(a)}`;
  }
  adds = adds.filter((a) => a.marker !== "Picture");
  if (adds.length === 0) return text;
  const sections = text ? text.split(/\n\n(?=\[(?:Page|Slide) \d+\])/) : [];
  const keyOf = (s: string) => /^\[(Page|Slide) (\d+)\]/.exec(s);
  for (const a of adds) {
    const i = sections.findIndex((s) => {
      const m = keyOf(s);
      return m && m[1] === a.marker && Number(m[2]) === a.n;
    });
    if (i >= 0) {
      sections[i] = `${sections[i].replace(/\s+$/, "")}\n${block(a)}`;
      continue;
    }
    // A new section, before the first one numbered after it.
    const at = sections.findIndex((s) => {
      const m = keyOf(s);
      return m && m[1] === a.marker && Number(m[2]) > a.n;
    });
    const sec = `[${a.marker} ${a.n}]\n${block(a)}`;
    if (at < 0) sections.push(sec);
    else sections.splice(at, 0, sec);
  }
  return sections.join("\n\n");
}

/* ---------------------------------- jobs ---------------------------------- */

interface Job {
  src: Source;
  tasks: VisualTask[];
  /** The PDF, for drawing its pages. */
  pdf?: Blob;
  /** Results by task index ("" = nothing to add, e.g. a page with no figure). */
  done: Map<number, string>;
  /** Task indexes already written into the source. */
  merged: Set<number>;
}

/** Sources with visual reading not finished: held until it is, for Retry. */
const jobs = new Map<string, Job>();
let queue: Promise<unknown> = Promise.resolve();

const pages = (n: number) => `${n.toLocaleString()} ${n === 1 ? "page" : "pages"}`;

function describeWork(tasks: VisualTask[]): { verb: string; what: string } {
  const scans = tasks.filter((t) => t.kind === "scan").length;
  const figures = tasks.filter((t) => t.kind === "figure").length;
  const images = tasks.length - scans - figures; // slide or Word pictures
  if (images) return { verb: "Describing pictures", what: `${images} ${images === 1 ? "picture" : "pictures"}` };
  if (scans && figures) return { verb: "Reading scanned pages and figures", what: pages(scans + figures) };
  if (scans) return { verb: "Reading scanned pages", what: `${pages(scans)} scanned` };
  return { verb: "Describing figures", what: `${pages(figures)} with figures` };
}

function minutes(tasks: number, s: Settings): string {
  const local = mediaProviders(s, "vision")[0] === "local";
  const secs = (tasks * (local ? SECONDS_EACH.local : SECONDS_EACH.cloud)) / (local ? 1 : CLOUD_LANES);
  return secs < 90 ? "about a minute" : `about ${Math.round(secs / 60)} min`;
}

/**
 * Read a new source's scanned pages, figures or slide pictures in the
 * background (one source at a time). Many pages wait for the user to ask,
 * with an estimate (Sources list button). Settles with any warnings.
 */
export async function queueVisuals(src: Source, tasks: VisualTask[], pdf?: Blob): Promise<string[]> {
  if (tasks.length === 0) return [];
  jobs.set(src.id, { src, tasks, pdf, done: new Map(), merged: new Set() });
  const settings = await loadSettings();
  if (tasks.length > AUTO_VISUAL_LIMIT) {
    const { what } = describeWork(tasks);
    setSourceStatus(src.id, {
      kind: "note",
      message: `${sentence(what)} for the image reader to go through (${minutes(tasks.length, settings)}). Until then the AI reads only its text.`,
      retry: "visuals",
      actionLabel: "Read them",
    });
    return [];
  }
  return runQueued(src.id);
}

/** The Sources list's button: read (or finish reading) this source's pages and pictures. */
export function retryVisuals(src: Source): Promise<string[]> {
  if (!jobs.has(src.id)) {
    setSourceStatus(src.id, {
      kind: "failed",
      message: "BrewLM was restarted since this was added, so its pages can't be read now. Remove it and add the file again.",
    });
    return Promise.resolve([]);
  }
  return runQueued(src.id);
}

function runQueued(id: string): Promise<string[]> {
  const job = jobs.get(id)!;
  setSourceStatus(id, { kind: "working", label: `${describeWork(job.tasks).verb} · waiting` });
  const run = queue.then(() => runJob(id)).catch((e) => {
    console.warn("visuals: job failed", e);
    setSourceStatus(id, { kind: "failed", message: `Couldn't read its pages (${e instanceof Error ? e.message : String(e)}).`, retry: "visuals" });
    return [`${job.src.title}: couldn't read its scanned pages or figures.`];
  });
  queue = run;
  return run;
}

const sentence = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

async function runJob(id: string): Promise<string[]> {
  const job = jobs.get(id);
  if (!job) return [];
  const settings = await loadSettings();
  const { verb } = describeWork(job.tasks);
  if (mediaProviders(settings, "vision").length === 0) {
    setSourceStatus(id, {
      kind: "failed",
      message: "Its scanned pages and figures can't be read yet: set up image reading (an API key, or a vision model in Settings → Local Models), then retry.",
      retry: "visuals",
    });
    return [`${job.src.title}: added, but its scanned pages and figures can't be read until image reading is set up.`];
  }
  const todo = job.tasks.map((_, i) => i).filter((i) => !job.done.has(i));
  const total = job.tasks.length;
  const local = mediaProviders(settings, "vision")[0] === "local";
  const doc =
    job.pdf && todo.some((i) => job.tasks[i].kind === "scan" || job.tasks[i].kind === "figure")
      ? await openPdf(new Uint8Array(await job.pdf.arrayBuffer()))
      : null;
  const failures: string[] = [];
  try {
    let next = 0;
    let finished = total - todo.length;
    const progress = () =>
      setSourceStatus(id, {
        kind: "working",
        label: `${verb} · ${finished} of ${total} · ${minutes(total - finished, settings)} left`,
        progress: finished / total,
      });
    progress();
    await Promise.all(
      Array.from({ length: Math.min(local ? 1 : CLOUD_LANES, todo.length) }, async () => {
        while (next < todo.length) {
          const i = todo[next++];
          const t = job.tasks[i];
          try {
            const image =
              t.kind === "image" || t.kind === "docImage"
                ? new Blob([t.bytes as BlobPart], { type: t.mime })
                : await doc!.render(t.page, PAGE_SIDE);
            const prompt = t.kind === "scan" ? SCAN_PROMPT : t.kind === "figure" ? FIGURE_PROMPT : SLIDE_IMAGE_PROMPT;
            const r = await describeImage(image, settings, { prompt, bare: true, maxSide: t.kind === "scan" || t.kind === "figure" ? PAGE_SIDE : undefined });
            if (r.text) job.done.set(i, /^\s*NONE\.?\s*$/i.test(r.text) ? "" : r.text.trim());
            else failures.push(r.warning ?? "no answer");
          } catch (e) {
            failures.push(e instanceof Error ? e.message : String(e));
          }
          finished++;
          progress();
        }
      })
    );
  } finally {
    await doc?.close();
  }

  // Write what was read into the source as it is now (it may have been renamed meanwhile).
  const adds: VisualAddition[] = [];
  for (const [i, text] of job.done) {
    if (job.merged.has(i)) continue;
    job.merged.add(i);
    const t = job.tasks[i];
    // A Word picture with nothing to say still goes through: its marker is removed.
    if (t.kind === "docImage") adds.push({ marker: "Picture", n: t.n, kind: "docImage", text });
    else if (!text) continue;
    else if (t.kind === "image") adds.push({ marker: "Slide", n: t.slide, kind: "image", text });
    else adds.push({ marker: "Page", n: t.page, kind: t.kind, text });
  }
  const row = await sourceTitleContent(id);
  if (!row) {
    jobs.delete(id);
    setSourceStatus(id, null);
    return [];
  }
  if (adds.length > 0) {
    const content = mergeVisuals(row.content, adds);
    await updateSource(id, row.title, content);
    indexInBackground([{ ...job.src, title: row.title, content }]);
    announceSourcesChanged(job.src.notebook_id);
  }
  if (failures.length > 0) {
    const n = failures.length;
    const noun = job.tasks[0].kind === "image" || job.tasks[0].kind === "docImage" ? "pictures" : "pages";
    setSourceStatus(id, {
      kind: "failed",
      message: `Couldn't read ${n} of ${total} ${noun} (${failures[failures.length - 1]}). The rest are in; Retry reads only ${n === 1 ? "that one" : "those"}.`,
      retry: "visuals",
    });
    return [`${job.src.title}: couldn't read ${n} of ${total} ${noun} of its scanned pages or figures.`];
  }
  jobs.delete(id);
  setSourceStatus(id, null);
  return [];
}
