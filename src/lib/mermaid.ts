/** Lazy mermaid rendering for ```mermaid blocks (chat bubbles, reports). */
import { sanitizeDiagram } from "./markdown";
// Bundled on its own (it carries mermaid); only ever runs inside the frame below.
import frameScript from "./diagramFrame.ts?worker&url";

type Draw = (src: string, hostStyle: string) => Promise<string>;

/*
 * Mermaid draws a diagram in its document first, to measure it, and only
 * then hands back the svg — so if it ran in the app's page, anything in a
 * diagram that loads from outside (a picture shape, a C4 sprite, a url() in
 * its CSS) would be fetched before sanitizeDiagram ever saw it, and a hostile
 * source could have an answer phone home. So mermaid runs in a hidden frame
 * whose own policy lets nothing load but the app's scripts and fonts
 * (diagramFrame.ts), and only the cleaned svg comes into the page.
 */
const FRAME_CSP =
  "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; font-src 'self' data:; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'";
let frame: Promise<{ win: Window; draw: Draw }> | null = null;

function openFrame(): Promise<{ win: Window; draw: Draw }> {
  if (frame) return frame;
  frame = new Promise((resolve, reject) => {
    const f = document.createElement("iframe");
    f.setAttribute("aria-hidden", "true");
    f.tabIndex = -1;
    f.style.cssText = "position:fixed;left:-20000px;top:0;width:1600px;height:1200px;border:0;visibility:hidden;pointer-events:none";
    const src = new URL(frameScript, location.href).href.replace(/"/g, "%22");
    f.srcdoc = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}"><script type="module" src="${src}"></script></head><body style="margin:0"></body></html>`;
    const fail = (why: string) => {
      f.remove();
      frame = null;
      reject(new Error(why));
    };
    // Module scripts run before the frame's load event.
    f.onload = () => {
      const doc = f.contentDocument;
      const win = f.contentWindow;
      const draw = (win as unknown as { brewDiagram?: Draw } | null)?.brewDiagram;
      const meta = doc?.querySelector('meta[http-equiv="Content-Security-Policy"]');
      if (!doc || !win || meta?.getAttribute("content") !== FRAME_CSP) return fail("no diagram frame");
      if (typeof draw !== "function") return fail("the diagram frame didn't start");
      // The app's own fonts, so text measures the same as in the page.
      const faces: string[] = [];
      for (const sheet of Array.from(document.styleSheets)) {
        let rules: CSSRuleList;
        try {
          rules = sheet.cssRules;
        } catch {
          continue;
        }
        for (const r of Array.from(rules)) if (r instanceof CSSFontFaceRule) faces.push(r.cssText);
      }
      const style = doc.createElement("style");
      style.textContent = faces.join("\n");
      doc.head.appendChild(style);
      resolve({ win, draw });
    };
    f.onerror = () => fail("no diagram frame");
    document.body.appendChild(f);
  });
  frame.catch(() => {});
  return frame;
}

async function diagramFrame(): Promise<Draw> {
  const got = await openFrame();
  if (got.win.frameElement?.isConnected) return got.draw;
  frame = null;
  return (await openFrame()).draw;
}

/** Replace `.mermaid-block` placeholders under `root` with rendered svgs. */
export async function hydrateMermaid(root: HTMLElement | null): Promise<void> {
  if (!root) return;
  const blocks = Array.from(
    root.querySelectorAll<HTMLElement>(".mermaid-block:not([data-hydrated])")
  );
  if (!blocks.length) return;
  // mark first so concurrent renders don't re-process the same block
  blocks.forEach((b) => (b.dataset.hydrated = "1"));
  let draw: Draw;
  try {
    draw = await diagramFrame();
  } catch {
    // No safe place to draw: leave the sources visible as code.
    blocks.forEach((b) => b.classList.add("mermaid-error"));
    return;
  }
  for (const el of blocks) {
    const src = (el.textContent ?? "").trim();
    if (!src) {
      el.remove();
      continue;
    }
    try {
      // Drawn in the block's own font and width, so it measures as it will show.
      const font = getComputedStyle(el);
      const svg = await draw(
        src,
        `font-family:${font.fontFamily};font-size:${font.fontSize};line-height:${font.lineHeight};width:${Math.max(el.clientWidth, 320)}px`
      );
      // Cleaned before it's in the page: no links, pictures or CSS that load from outside (markdown.ts).
      const clean = sanitizeDiagram(svg);
      if (!clean) throw new Error("diagram couldn't be cleaned");
      el.classList.add("mermaid-done");
      el.innerHTML = clean;
    } catch {
      el.classList.add("mermaid-error"); // leave the source visible as code
    }
  }
}
