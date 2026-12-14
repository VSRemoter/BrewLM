/**
 * Interactive Studio outputs: an AI-written, self-contained HTML page — a web
 * app, animation, game, simulation or whatever the user asks for — built from
 * their sources.
 *
 * Generation is two passes: a storyboard grounded in the sources (format,
 * facts, layout, controls), then the page built from that storyboard alone, so
 * the expensive long-output pass doesn't re-read every source. The page runs
 * in a sandboxed iframe (scripts only, opaque origin, no network) — see
 * sandboxDoc.
 */
import type { PassProgress } from "./interactiveProgress";
import { streamChat, type StreamOptions } from "./llm";

export interface InteractiveOptions {
  /** What to build, in the user's words; empty = the model picks something fitting from the sources. */
  topic: string;
  sourceIds: string[];
  /** Custom name for the saved artifact (falls back to the tool default). */
  title?: string;
}

/** What an "interactive" artifact stores (JSON in artifact.data). */
export interface InteractiveData {
  html: string;
  /** The markdown plan the page was built from — the readable text of the output. */
  storyboard: string;
}

export function parseInteractive(data: string): InteractiveData | null {
  try {
    const d = JSON.parse(data);
    if (typeof d?.html !== "string" || !d.html.trim()) return null;
    return { html: d.html, storyboard: typeof d.storyboard === "string" ? d.storyboard : "" };
  } catch {
    return null;
  }
}

/* --------------------------------- prompts --------------------------------- */

/**
 * Variety for one storyboard (studioVariety.ts). `angle` and `format` are drawn
 * only when the user gave no topic; `prior` lists pages the notebook already has.
 */
export interface StoryboardVariety {
  angle?: string;
  format?: string;
  prior?: string;
}

/**
 * Who the model is while it plans a storyboard. Replaces the chat persona and
 * its rules (be concise, cite sources, write LaTeX) in the grounded system
 * prompt: the plan feeds a page that shows no citations and can't render LaTeX.
 */
export const STORYBOARD_ROLE = {
  persona:
    "You plan interactive web pages built from the user's sources. You write the storyboard a developer will build in one pass — not the code.",
  rules: [
    "- Take facts from the user's sources; mark anything else \"(general knowledge)\".",
    "- Write math and symbols in plain text and Unicode (√d_k, QKᵀ, x², ≤, ℝ), never LaTeX — the page can't render it.",
    "- No source citations; the page doesn't show them.",
    "- Plan one focused page that can be built well, not everything the sources cover.",
  ].join("\n"),
};

export function buildStoryboardPrompt(opts: Pick<InteractiveOptions, "topic">, variety: StoryboardVariety = {}): string {
  const lean = [
    variety.format ? `Lean toward ${variety.format}` : "",
    variety.angle ? `${variety.format ? ", looking at" : "Look at"} my sources through this lens: ${variety.angle}` : "",
  ].join("");
  const request = opts.topic.trim()
    ? `What I want: ${opts.topic.trim()}`
    : `What I want: you choose — pick an idea from my sources that comes alive when it's seen and played with.${
        lean ? ` ${lean}. If that clearly doesn't suit my sources, pick the format that does.` : " Pick the format that shows it best."
      }`;
  const prior = variety.prior?.trim() ? `\n\n${variety.prior.trim()}` : "";
  return `I want to turn part of my sources into an interactive web page — a web app, animation, game, simulation, explorer, quiz or whatever format fits.

${request}${prior}

Build it around ONE idea and ONE main visual — an animation, diagram, simulation or game board the user watches or plays with. Everything else on the page supports that visual. Size it to what can be built well as a single page: a focused page that fully works beats an ambitious one that's half built.

Write the storyboard for it in markdown — not the code. Include:
1. **Title**, the **format** (e.g. guided animation, simulation, game, web app) and a one-sentence goal.
2. **Main visual** — what it shows, how it's drawn, what moves or changes, and what each color means. Then what sits around it: a caption or feedback line and a few controls. Keep the surroundings light — no side panels of readouts.
3. **Flow** — the steps, scenes, rounds or states in order (usually 3–7): what changes on screen, and the caption or feedback for each.
4. **Key facts and values** — the numbers, units, thresholds and named structures the page uses, exactly as my sources give them. Only what the page needs, and show a value where it explains something.
5. **Controls** — only the few that change something the user can see (usually 2–5), with ranges, defaults and what each changes.
6. **Takeaways** — 3 short points the user should leave with.

Use the facts in my sources. Where the page needs a detail my sources don't give (e.g. a standard value), use the standard textbook value and mark it "(general knowledge)". Keep it under 700 words.`;
}

/** Instructions for the build pass; the storyboard goes in the user message. */
export const PAGE_SYSTEM = `You build single-file interactive web pages — web apps, animations, games, simulations and more. You follow the storyboard you are given — its format, facts, values, labels and order — and build all of it: if something must be simplified, simplify how it looks, not whether it works.

Hard requirements:
- Output ONE complete HTML document and nothing else: start with <!DOCTYPE html>, end with </html>. No markdown fences, no commentary.
- Everything inline: CSS in <style>, JavaScript in <script>. No external resources of any kind — no CDNs, libraries, web fonts, images or network requests. They are blocked and the page breaks. Draw with SVG, Canvas and CSS; animate with requestAnimationFrame or CSS transitions. Use the system font stack.
- The page runs in a sandbox: do not use localStorage, sessionStorage, cookies, alert, confirm, prompt, window.open or forms.
- Fill the viewport and work from 320px wide up to a full desktop screen. It is often shown in a narrow side panel (about 400–600px), so make the layout fit the width rather than hiding what doesn't:
  - Grid columns that shrink: minmax(0,1fr), never a bare 1fr. Give flex and grid children min-width: 0.
  - Rows of buttons or chips use flex-wrap. Size drawings (SVG viewBox, canvas) to their container, with max-width: 100%.
  - Stack anything beside the main visual under it below about 760px wide.
  - Text inside drawings must stay readable when they shrink: at least 12px as rendered, not just in viewBox units. Below about 600px, rearrange the drawing (stack its rows, fewer columns), drop secondary labels or move them into the caption — never just scale the whole drawing down until its text is tiny.
  - Never set overflow hidden or clip on html, body or a full-page wrapper to hide sideways overflow — fix the width instead.
- Readable text (at least 13px), large click targets.
- Theming: define every color as a CSS variable on :root (light palette) and override them under :root[data-theme="dark"]. The host sets data-theme on <html>.
- Math and symbols as plain text, Unicode or <sup>/<sub> — never LaTeX syntax; nothing renders it.
- Plain, robust JavaScript: wrap it in an IIFE, guard against null elements, no console errors. Readable code — small named functions, no dead code.

Design:
- The main visual is the page. Give it most of the space and put it first; it should explain the idea on its own, with labels and units where the user needs them.
- Keep everything else light: controls in one compact row or bar next to the visual, step text and feedback in one caption area. No dashboards — no side panels full of readouts, tables of values or grids of boxed cards.
- Clear hierarchy: one accent color for what matters now, muted colors elsewhere, generous spacing, few borders. Add a legend only when colors encode something the labels don't already say.
- Motion that explains: smooth, eased transitions that show cause and effect, at a pace the user can follow.
- Controls that fit the format, as the storyboard describes them: animations usually want Play/Pause, stepping, Restart and a step indicator (Space toggles play, ←/→ step; start paused on step 1); simulations want labelled sliders/toggles with live values and units and a Reset; games want instant feedback explaining why and a visible score. Add only what this page needs.
- Let the layout and visual style follow from this storyboard's idea rather than a stock template.`;

export function buildPagePrompt(storyboard: string): string {
  return `Storyboard:\n\n${storyboard.trim()}\n\nBuild the page now. Output only the HTML document.`;
}

/** Revision contract (the current HTML is passed as the content to revise). */
export const INTERACTIVE_REVISE_FORMAT =
  "Return ONLY the complete revised HTML document — start with <!DOCTYPE html>, end with </html>, no markdown fences or commentary. Keep every hard requirement: fully self-contained (no external resources or network), no storage/alert/forms, CSS color variables with a :root[data-theme=\"dark\"] override, and a layout that fits a narrow panel (minmax(0,1fr) columns, wrapping rows, no overflow hidden on html/body).";

/**
 * Pull the HTML document out of a model reply (fences, preamble). Throws when
 * the page is missing or was cut off before </html> — a truncated page would
 * render half a script and fail silently.
 */
export function extractHtml(raw: string): string {
  let text = raw.trim();
  const fenced = text.match(/```(?:html)?\s*\n([\s\S]*?)(?:```|$)/i);
  if (fenced && !/^<!doctype|^<html/i.test(text)) text = fenced[1].trim();
  const start = text.search(/<!doctype html|<html[\s>]/i);
  if (start < 0) throw new Error("The model didn't return a web page — try again.");
  text = text.slice(start);
  const end = text.toLowerCase().lastIndexOf("</html>");
  if (end < 0)
    throw new Error(
      "The page was cut off before it was finished — the model ran out of output room. Raise Max output in Settings → AI Model, try a narrower topic, or use a model with a larger output limit."
    );
  return text.slice(0, end + "</html>".length);
}

/**
 * One streamed pass (storyboard or page) that reports what it has so far —
 * reply, reasoning and how long it has been writing — at most every 400 ms.
 */
export async function streamPass(opts: StreamOptions & { onProgress?: (p: PassProgress) => void }): Promise<string> {
  const { onProgress, ...request } = opts;
  let text = "";
  let thinking = "";
  let firstText = 0;
  let reported = 0;
  const report = () => {
    if (!onProgress || Date.now() - reported < 400) return;
    reported = Date.now();
    onProgress({ text, thinking, writingMs: firstText ? Date.now() - firstText : 0 });
  };
  const stream = streamChat({
    ...request,
    onDiscard: () => {
      text = "";
      firstText = 0;
    },
    onReasoning: (r) => {
      thinking = r;
      request.onReasoning?.(r);
      report();
    },
  });
  for await (const delta of stream) {
    if (!firstText && delta) firstText = Date.now();
    text += delta;
    report();
  }
  return text;
}

/**
 * Stream the page build and return the extracted HTML. llm.ts sizes the
 * output to the model's own limit; progress lets the job row show the stage
 * and time left (interactiveProgress.ts).
 */
export async function writePage(
  opts: StreamOptions & { signal: AbortSignal; onProgress?: (p: PassProgress) => void }
): Promise<string> {
  return extractHtml(await streamPass({ thinkingBudget: PAGE_THINKING_BUDGET, ...opts }));
}

/**
 * Most tokens a page build (new page, Fix, revision) may spend thinking. The
 * storyboard already did the planning; left alone, a reasoning model can
 * think through its whole output allowance and never write the page.
 */
export const PAGE_THINKING_BUDGET = 8000;

/* --------------------------------- sandbox --------------------------------- */

/** postMessage type the sandboxed page uses to report runtime errors. */
export const INTERACTIVE_ERROR_MESSAGE = "brewlm-interactive-error";

/**
 * Network is off for the page: only inline script/style and data:/blob: media.
 * Belt and braces with the iframe's opaque-origin sandbox, which already keeps
 * it away from the app's storage, keys and DOM.
 */
const PAGE_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'";

/**
 * Pages run in public/sandbox.html (platform.sandboxUrl(): the web app's
 * /sandbox, the desktop app's brewsandbox: scheme) instead of a srcdoc frame,
 * which would inherit the app's own CSP and so couldn't run the page's inline
 * scripts. The frame says "ready", then gets the page.
 */
export const SANDBOX_READY = "brewlm-sandbox-ready";
export const SANDBOX_PAGE = "brewlm-sandbox-page";

/**
 * Safety net for pages that are wider than the frame: models often hide
 * sideways overflow on html/body, which cuts the page off with no way to
 * reach it. Scrolling instead shows nothing extra when the page fits.
 * !important because the page's own rules come after this one.
 */
export const PAGE_SCROLL_STYLE = "<style>html,body{overflow-x:auto!important}</style>";

/**
 * The page as the iframe gets it: CSP, theme, a scroll safety net and an
 * error reporter injected at the top of <head>. `zoom` is the app's Text size:
 * the frame cancels the app's zoom (WebKit lays a zoomed iframe out wider than
 * the box it draws into, cutting off the right side), so the page zooms itself.
 */
export function sandboxDoc(html: string, dark: boolean, zoom = 1): string {
  const theme = dark ? "dark" : "light";
  const zoomStyle = zoom !== 1 ? `\n<style>html{zoom:${zoom}}</style>` : "";
  const head = `<meta http-equiv="Content-Security-Policy" content="${PAGE_CSP}">
<meta name="color-scheme" content="${theme}">
${PAGE_SCROLL_STYLE}${zoomStyle}
<script>(function(){document.documentElement.setAttribute("data-theme","${theme}");
var send=function(m){try{parent.postMessage({type:"${INTERACTIVE_ERROR_MESSAGE}",message:String(m).slice(0,400)},"*")}catch(e){}};
addEventListener("error",function(e){send((e.message||"Script error")+(e.lineno?" (line "+e.lineno+")":""))});
addEventListener("unhandledrejection",function(e){send((e.reason&&e.reason.message)||e.reason||"Unhandled promise rejection")});
addEventListener("securitypolicyviolation",function(e){send("Blocked loading "+(e.blockedURI||"a resource")+" - the page must be fully self-contained")});})();</script>`;
  const m = html.match(/<head[^>]*>/i);
  if (m && m.index !== undefined) {
    const at = m.index + m[0].length;
    return html.slice(0, at) + head + html.slice(at);
  }
  return head + html;
}
