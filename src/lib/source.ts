import { fetchWebPage, gunzipIfCompressed, readBody } from "./webFetch";
// WKWebView (and older Safari) may lack ES2024 APIs the modern pdf.js build
// uses (Promise.withResolvers, async helpers) — the legacy build is transpiled
// for exactly these environments.
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import type { SourceType } from "./types";
import { layoutPageText } from "./pdfLayout";
import { extractFileText } from "./extractors";
import { MAX_SOURCE_CHARS, TRUNCATED_NOTE } from "./textLimits";
import { fetchVimeoTranscript, pageVideoTranscripts, vimeoRef } from "./captions";
import { fetchYouTubeTranscript, isYouTubeUrl } from "./youtube";

// Belt-and-braces for environments without ES2024 Promise.withResolvers.
type WithResolvers = {
  withResolvers<T>(): {
    promise: Promise<T>;
    resolve: (v: T | PromiseLike<T>) => void;
    reject: (reason?: unknown) => void;
  };
};
const P = Promise as unknown as WithResolvers;
if (typeof P.withResolvers !== "function") {
  P.withResolvers = function withResolvers<T>() {
    let resolve!: (v: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
}

// WebKit/Safari's ReadableStream is NOT async-iterable, but pdf.js 6.x consumes
// text-content streams with `for await (const value of readableStream)`.
// Without this, PDF import fails under WKWebView with
// "TypeError: undefined is not a function (near '...value of readableStream...')".
const rsProto = (globalThis as { ReadableStream?: { prototype?: object } })
  .ReadableStream?.prototype;
if (rsProto && !(Symbol.asyncIterator in rsProto)) {
  (rsProto as Record<PropertyKey, unknown>)[Symbol.asyncIterator] = function (
    this: ReadableStream
  ) {
    const reader = this.getReader();
    return {
      next: () => reader.read(),
      return: async () => {
        await reader.cancel();
        return { value: undefined, done: true };
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };
  };
}

pdfjs.GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/legacy/build/pdf.worker.min.mjs",
  import.meta.url
).toString();

export const ACCEPT_STRING =
  ".pdf,.pptx,.docx,.xlsx,.epub,.rtf,.txt,.md,.markdown,.csv,.json,.html,text/*,image/*,audio/*,video/*";

export function classifyFile(file: File): SourceType {
  if (file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf"))
    return "pdf";
  if (file.type.startsWith("image/")) return "image";
  // Video is transcribed from its soundtrack, so it rides the audio path.
  if (file.type.startsWith("audio/") || file.type.startsWith("video/")) return "audio";
  if (file.type.startsWith("text/") || /\.(md|markdown|txt|csv|json)$/i.test(file.name))
    return "text";
  return "file";
}

export async function extractPdfText(file: Blob): Promise<string> {
  return (await readPdf(file)).text;
}

async function extractPdfBytes(data: Uint8Array): Promise<string> {
  return (await readPdfBytes(data)).text;
}

/**
 * Pages read from one PDF: several times the longest textbook. A PDF can claim
 * millions of them in a few kilobytes, and each would be gone through.
 */
const MAX_PDF_PAGES = 10_000;

/** Which PDFs get their figures and diagrams described (Settings → Local Models → Image reading). */
export type FigureMode = "slides" | "all" | "off";

/** A page the image reader should look at: a scan with no text layer, or one with figures. */
export interface PdfPageNeed {
  page: number;
  kind: "scan" | "figure";
}

export interface PdfRead {
  /** The text, `[Page N]` before each page, laid out by pdfLayout.ts. */
  text: string;
  /** Pages to read as pictures (ingest.ts queues them). */
  visuals: PdfPageNeed[];
  pages: number;
  /** Mostly landscape pages: exported slides. */
  deck: boolean;
}

/** Less text than this on a page with pictures on it: a scan (a page number or running head doesn't count). */
const SCAN_TEXT_CHARS = 40;
/** Vector drawing operations that make a page's drawing a figure (a chart, a diagram), not a rule or a box. */
const FIGURE_PATHS = 25;

/** Pictures and vector drawing on a page, from its drawing operations. */
async function pageGraphics(page: pdfjs.PDFPageProxy): Promise<{ images: number; paths: number }> {
  const ops = await page.getOperatorList();
  const O = pdfjs.OPS;
  const image = new Set<number>([
    O.paintImageXObject,
    O.paintInlineImageXObject,
    O.paintImageMaskXObject,
    O.paintImageXObjectRepeat,
    O.paintInlineImageXObjectGroup,
  ]);
  let images = 0;
  let paths = 0;
  for (const fn of ops.fnArray) {
    if (image.has(fn)) images++;
    else if (fn === O.constructPath) paths++;
  }
  return { images, paths };
}

/** A PDF's text, laid out page by page, and which pages need reading as pictures. */
export async function readPdf(file: Blob, opts: { figures?: FigureMode } = {}): Promise<PdfRead> {
  return readPdfBytes(new Uint8Array(await file.arrayBuffer()), opts);
}

async function readPdfBytes(data: Uint8Array, opts: { figures?: FigureMode } = {}): Promise<PdfRead> {
  // Destroyed when done (or failed): pdf.js otherwise keeps every document it
  // opened, fonts and all, alive in its worker for the rest of the session.
  const task = pdfjs.getDocument({ data });
  try {
    const pdf = await task.promise;
    const pages: { n: number; text: string; landscape: boolean; scan: boolean }[] = [];
    const count = Math.min(pdf.numPages, MAX_PDF_PAGES);
    let chars = 0;
    for (let i = 1; i <= count && chars <= MAX_SOURCE_CHARS; i++) {
      const page = await pdf.getPage(i);
      try {
        const tc = await page.getTextContent();
        const vp = page.getViewport({ scale: 1 });
        const items = (Array.isArray(tc?.items) ? tc.items : []).flatMap((item) => {
          if (!item || typeof item !== "object" || !("str" in item)) return [];
          const t = (item as { transform?: number[] }).transform ?? [1, 0, 0, 1, 0, 0];
          return [
            {
              str: String(item.str ?? ""),
              x: Number(t[4]) || 0,
              y: Number(t[5]) || 0,
              w: Number((item as { width?: number }).width) || 0,
              size: Math.hypot(Number(t[2]) || 0, Number(t[3]) || 0) || Number((item as { height?: number }).height) || 10,
            },
          ];
        });
        const text = layoutPageText(items);
        // Little or no text: a scan if there's a picture (or drawing) where the text would be.
        let scan = false;
        if (text.replace(/\s+/g, "").length < SCAN_TEXT_CHARS) {
          const g = await pageGraphics(page);
          scan = g.images > 0 || g.paths >= FIGURE_PATHS;
        }
        chars += text.length;
        pages.push({ n: i, text, landscape: vp.width > vp.height * 1.1, scan });
      } finally {
        page.cleanup();
      }
    }
    const deck = pages.length > 0 && pages.filter((p) => p.landscape).length >= pages.length * 0.6;
    const visuals: PdfPageNeed[] = pages.filter((p) => p.scan).map((p) => ({ page: p.n, kind: "scan" }));
    // Figures: every deck page with a picture or diagram on it (slides mode), or every such page of any PDF (all).
    const figures = opts.figures ?? "off";
    if (figures === "all" || (figures === "slides" && deck)) {
      for (const p of pages) {
        if (p.scan) continue;
        const page = await pdf.getPage(p.n);
        try {
          const g = await pageGraphics(page);
          if (g.images > 0 || g.paths >= FIGURE_PATHS) visuals.push({ page: p.n, kind: "figure" });
        } finally {
          page.cleanup();
        }
      }
      visuals.sort((a, b) => a.page - b.page);
    }
    const wanted = new Set(visuals.map((v) => v.page));
    const text = pages
      .filter((p) => p.text || wanted.has(p.n))
      .map((p) => (p.text ? `[Page ${p.n}]\n${p.text}` : `[Page ${p.n}]`))
      .join("\n\n");
    const whole = pages.length === pdf.numPages;
    return { text: whole ? text : text + TRUNCATED_NOTE, visuals, pages: pdf.numPages, deck };
  } finally {
    await task.destroy().catch(() => {});
  }
}

/** An open PDF for drawing pages (visualRead.ts); `close` frees it. */
export async function openPdf(data: Uint8Array): Promise<{ pages: number; render: (n: number, maxSide: number) => Promise<string>; close: () => Promise<void> }> {
  const task = pdfjs.getDocument({ data });
  const pdf = await task.promise;
  return {
    pages: pdf.numPages,
    /** Page `n` as a JPEG data URL, its longer side `maxSide` pixels. */
    render: async (n, maxSide) => {
      const page = await pdf.getPage(n);
      try {
        const base = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: maxSide / Math.max(base.width, base.height) });
        const canvas = document.createElement("canvas");
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("Canvas is unavailable.");
        // White behind the page: transparent PDFs would otherwise come out black.
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvas, canvasContext: ctx, viewport }).promise;
        const url = canvas.toDataURL("image/jpeg", 0.85);
        canvas.width = canvas.height = 0;
        return url;
      } finally {
        page.cleanup();
      }
    },
    close: () => task.destroy().catch(() => {}),
  };
}

export function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

/**
 * Downscale an image file into a compact JPEG data URL for notebook covers.
 * Cards render ~230px wide, so 560px covers 2x displays; JPEG keeps the
 * SQLite row small (a raw PNG photo would bloat the notebooks table).
 */
export function fileToCoverDataUrl(file: File, maxWidth = 560, quality = 0.82): Promise<string> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const scale = Math.min(1, maxWidth / img.naturalWidth);
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      const ctx = canvas.getContext("2d");
      if (!ctx) return reject(new Error("Canvas is unavailable."));
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL("image/jpeg", quality));
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("That file doesn't look like an image."));
    };
    img.src = url;
  });
}

/** Tags whose text starts on its own line, so adjacent blocks don't run together ("Log inSign up"). */
const BLOCK_TAGS = new Set([
  "address", "article", "blockquote", "dd", "details", "div", "dl", "dt", "fieldset", "figcaption",
  "figure", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "li", "main", "ol", "p", "pre", "section",
  "summary", "table", "tbody", "thead", "tfoot", "tr", "ul",
]);

/** A parsed page's readable text, with line breaks between blocks and spaces between table cells and buttons. */
function htmlToText(root: Node): string {
  const out: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      out.push(node.textContent ?? "");
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const tag = (node as Element).tagName.toLowerCase();
    if (tag === "br") return void out.push("\n");
    const block = BLOCK_TAGS.has(tag);
    if (block) out.push("\n");
    for (const child of Array.from(node.childNodes)) walk(child);
    if (block) out.push("\n");
    else if (tag === "td" || tag === "th" || tag === "button") out.push(" ");
  };
  walk(root);
  return out
    .join("")
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Pages that render only with JavaScript, or only after signing in, come back as this kind of stub. */
const SHELL_PAGE_RE = /(enable|turn on|requires?) javascript|javascript is (not available|disabled)|log ?in to continue|sign ?in to continue/i;

/**
 * Fetches a URL (see webFetch.ts: direct on desktop, via the sync server on the web) and extracts readable text.
 * `finalUrl` is where the page ended up after redirects (a Google "goto" link → the article itself).
 */
export async function fetchLinkContent(url: string): Promise<{ title: string; text: string; finalUrl: string }> {
  let parsed: URL;
  try {
    parsed = new URL(url.startsWith("http") ? url : `https://${url}`);
  } catch {
    throw new Error("That doesn't look like a valid URL.");
  }
  // Video pages are player boilerplate as HTML; read the transcript instead.
  if (isYouTubeUrl(parsed.toString()))
    return { ...(await fetchYouTubeTranscript(parsed.toString())), finalUrl: parsed.toString() };
  const vimeo = vimeoRef(parsed.toString());
  if (vimeo) return { ...(await fetchVimeoTranscript(vimeo)), finalUrl: parsed.toString() };

  const res = await fetchWebPage(parsed.toString(), {
    method: "GET",
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
      Accept: "text/html,application/xhtml+xml,text/plain,application/pdf;q=0.9,*/*;q=0.5",
    },
  });
  if (!res.ok) throw new Error(`Couldn't fetch that page (HTTP ${res.status}).`);
  const finalUrl = res.headers.get("x-final-url") || res.url || parsed.toString();

  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  const fileName = decodeURIComponent(parsed.pathname.split("/").pop() || "") || parsed.hostname;
  // The body, unpacked if the site gzipped it without saying so in its headers.
  const body = async () => gunzipIfCompressed(await readBody(res));

  // Linked PDFs: extract their text like an uploaded PDF, not as raw bytes.
  if (contentType.includes("pdf") || /\.pdf$/i.test(parsed.pathname)) {
    const text = await extractPdfBytes(await body());
    if (text.trim().length < 200)
      throw new Error("That PDF has almost no extractable text (it looks scanned/image-only). Download it, run OCR, then add the file.");
    return { title: fileName, text: text.slice(0, MAX_SOURCE_CHARS), finalUrl };
  }
  if (/^(image|audio|video)\//.test(contentType))
    throw new Error("That link points to a media file, not a web page — download it and add it with the upload button so the AI can read it.");
  // Linked documents (.docx/.xlsx/.pptx/.epub/.rtf…): same extractor as uploads.
  if (/octet-stream|zip|officedocument|msword|ms-excel|ms-powerpoint|epub|rtf/.test(contentType)) {
    const bytes = await body();
    const { text } = await extractFileText(new File([bytes as BlobPart], fileName, { type: contentType }));
    if (!text.trim()) throw new Error("That file was downloaded but has no readable text.");
    return { title: fileName, text, finalUrl };
  }

  const bytes = await body();
  if (!contentType.includes("html")) {
    // Plain text, CSV, JSON… or a file behind an unexpected content type. The
    // file extractor decodes text and rejects binaries, so a link's raw bytes
    // are never stored as a source.
    let text: string;
    try {
      ({ text } = await extractFileText(new File([bytes as BlobPart], fileName, { type: contentType })));
    } catch (e) {
      throw new Error(`That link isn't a page BrewLM can read — ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!text.trim()) throw new Error("The link loaded but no readable text was found.");
    return { title: parsed.hostname, text: text.slice(0, MAX_SOURCE_CHARS), finalUrl };
  }
  const raw = decodeHtml(bytes, contentType);

  const doc = new DOMParser().parseFromString(raw, "text/html");
  doc.querySelectorAll("script,style,noscript,svg,iframe,nav,footer,header,form,aside").forEach((el) => el.remove());
  const title =
    doc.querySelector("title")?.textContent?.trim() ||
    parsed.hostname;
  const text = doc.body ? htmlToText(doc.body) : "";
  // A page built around a video (a lesson, a lecture, a talk) says little in
  // its own text — the video is the content, so read its transcripts too.
  const videos = await pageVideoTranscripts(raw, finalUrl);
  if (!text && !videos) throw new Error("The page loaded but no readable text was found.");
  if (!videos && text.length < 400 && SHELL_PAGE_RE.test(text))
    throw new Error("That page only shows its content in a browser with JavaScript or after signing in, so BrewLM can't read it. Copy the text and add it with Paste text instead.");
  return { title: `${title}`, text: (text + videos).trim().slice(0, MAX_SOURCE_CHARS), finalUrl };
}


/** Share of U+FFFD replacement characters in (the start of) a decoded text. */
function replacementShare(text: string): number {
  const sample = text.slice(0, 50_000);
  if (!sample) return 0;
  let bad = 0;
  for (const ch of sample) if (ch === "\uFFFD") bad++;
  return bad / sample.length;
}

/** Whether bytes look binary (compressed, an image…): text in any charset has almost no control bytes besides tab and newlines. */
function looksBinary(bytes: Uint8Array): boolean {
  const n = Math.min(bytes.length, 50_000);
  if (!n) return false;
  let ctrl = 0;
  for (let i = 0; i < n; i++) {
    const b = bytes[i];
    if ((b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d && b !== 0x0c) || b === 0x7f) ctrl++;
  }
  return ctrl / n > 0.01;
}

/**
 * HTML bytes → text in the page's declared charset (Content-Type, else a
 * <meta charset>), UTF-8 by default. An undeclared legacy page that doesn't
 * decode as UTF-8 is read as Windows-1252. Binary bytes sent as text/html
 * (compressed data, a file) are refused rather than saved as gibberish.
 */
export function decodeHtml(bytes: Uint8Array, contentType: string): string {
  if (looksBinary(bytes))
    throw new Error("That site sent its page in a form BrewLM couldn't read (it came back as binary data, not text). Try adding it again, or copy the page's text and add it with Paste text.");
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 4096));
  const declared =
    /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1] ??
    /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head)?.[1];
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(declared ?? "utf-8");
  } catch {
    decoder = new TextDecoder("utf-8");
  }
  const text = decoder.decode(bytes);
  if (!declared && replacementShare(text) > 0.002) return new TextDecoder("windows-1252").decode(bytes);
  return text;
}

export function sourcePreview(content: string, max = 90): string {
  // Only the opening is shown, so only the opening is cleaned up: the Sources
  // list renders often, and a textbook is millions of characters.
  const opening = content.slice(0, max * 8);
  // Markdown headings are left out (the first one usually repeats the title),
  // unless there's nothing else.
  const flat = (s: string) => s.replace(/\s+/g, " ").trim();
  const t = flat(opening.replace(/^#{1,6}\s.*$/gm, "")) || flat(opening.replace(/^#{1,6}\s+/gm, ""));
  return t.length > max ? t.slice(0, max) + "…" : t;
}

export function formatTime(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay)
    return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return d.toLocaleDateString([], {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}
