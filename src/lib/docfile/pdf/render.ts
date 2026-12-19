/**
 * Draws a PDF's pages as pictures, for the document preview: what the user
 * sees is the real file, typeset by the same code that builds the download.
 * pdf.js (already used to read PDF sources) does the drawing.
 */
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";

pdfjs.GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/legacy/build/pdf.worker.min.mjs", import.meta.url).toString();

/**
 * Renders each page `cssWidth` CSS pixels wide (sharp on this screen) and
 * hands back an object URL per page, in order. Stops early once `stopped()`
 * says so; the caller revokes the URLs it was given.
 */
export async function renderPdfPages(
  data: Uint8Array,
  cssWidth: number,
  onPage: (url: string, index: number, count: number) => void,
  stopped: () => boolean
): Promise<void> {
  // pdf.js takes ownership of the buffer it's given; keep the caller's intact.
  const task = pdfjs.getDocument({ data: data.slice() });
  const pdf = await task.promise;
  try {
    const ratio = Math.min(2.5, Math.max(1, globalThis.devicePixelRatio || 1));
    for (let i = 1; i <= pdf.numPages; i++) {
      if (stopped()) return;
      const page = await pdf.getPage(i);
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: (cssWidth * ratio) / base.width });
      const canvas = document.createElement("canvas");
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("this view can't draw pages");
      await page.render({ canvasContext: ctx, viewport, canvas }).promise;
      page.cleanup();
      const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, "image/png"));
      canvas.width = canvas.height = 0;
      if (!blob) throw new Error("couldn't draw a page");
      if (stopped()) return;
      onPage(URL.createObjectURL(blob), i - 1, pdf.numPages);
    }
  } finally {
    void task.destroy();
  }
}
