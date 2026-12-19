/**
 * The status line an Interactive build shows while it streams (Studio job
 * row, phone job): which stage the model is on and, once it's writing the
 * page, roughly how long is left. Every stage comes from the stream itself —
 * its reasoning, then the tags of the HTML as they arrive.
 */
import type { Artifact } from "./types";

/** What one streamed pass has produced so far. */
export interface PassProgress {
  /** The reply so far (the storyboard, or the page). */
  text: string;
  /** The model's reasoning so far ("" when it doesn't stream any). */
  thinking: string;
  /** Milliseconds since the reply's first text arrived; 0 before that. */
  writingMs: number;
}

/** A typical page when the notebook has none to go by (built pages run ~20–55 KB). */
export const DEFAULT_PAGE_CHARS = 30_000;

/** Expected size of the next page: the median of the notebook's latest pages. */
export function expectedPageChars(artifacts: Pick<Artifact, "kind" | "data">[]): number {
  const sizes: number[] = [];
  for (const a of artifacts) {
    if (a.kind !== "interactive") continue;
    try {
      const html = JSON.parse(a.data)?.html;
      if (typeof html === "string" && html.length > 0) sizes.push(html.length);
    } catch {
      /* malformed: skip */
    }
    if (sizes.length === 10) break;
  }
  if (sizes.length === 0) return DEFAULT_PAGE_CHARS;
  sizes.sort((x, y) => x - y);
  const mid = sizes.length >> 1;
  const median = sizes.length % 2 ? sizes[mid] : (sizes[mid - 1] + sizes[mid]) / 2;
  return Math.min(150_000, Math.max(8_000, Math.round(median)));
}

/** The part of the page being written, from the last tag that opened a part. */
export function pageStage(html: string): string {
  const lower = html.toLowerCase();
  const marks: [string, string][] = [
    ["<style", "Writing the styles"],
    ["</style>", "Writing the layout"],
    ["<body", "Writing the layout"],
    ["<script", "Writing the script"],
    ["</script>", "Writing the layout"],
  ];
  let stage = "Starting the page";
  let at = -1;
  for (const [mark, label] of marks) {
    const i = lower.lastIndexOf(mark);
    if (i > at) {
      at = i;
      stage = label;
    }
  }
  return stage;
}

/**
 * Time left from the writing speed so far and the expected size, or null while
 * too little is written to judge. Past the expected size it says "almost done"
 * rather than count down to a time it already missed.
 */
export function timeLeft(chars: number, writingMs: number, expected: number): string | null {
  if (writingMs < 3000 || chars < 1000) return null;
  const left = expected - chars;
  if (left <= expected * 0.05) return "almost done";
  const secs = left / (chars / writingMs) / 1000;
  if (secs < 10) return "almost done";
  if (secs < 60) return `~${Math.ceil(secs / 5) * 5}s left`;
  return `~${Math.round(secs / 60)} min left`;
}

/** "1 word", "320 words", "1.2k words" */
export function wordCount(text: string): string {
  const t = text.trim();
  const n = t ? t.split(/\s+/).length : 0;
  return n === 1 ? "1 word" : n < 1000 ? `${n} words` : `${(n / 1000).toFixed(1)}k words`;
}

/** The status line for a page pass, e.g. "Writing the script · ~40s left". */
export function pageStatus(p: PassProgress, expected: number, label = "Building the page"): string {
  if (!p.text) return p.thinking ? `${label} · thinking… ${wordCount(p.thinking)}` : `${label}…`;
  if (/^\s*<{5,}\s*SEARCH/.test(p.text)) {
    const n = (p.text.match(/^\s*<{5,}\s*SEARCH\s*$/gm) ?? []).length;
    return `${label} · writing ${n === 1 ? "1 change" : `${n} changes`}`;
  }
  const eta = timeLeft(p.text.length, p.writingMs, expected);
  return eta ? `${pageStage(p.text)} · ${eta}` : pageStage(p.text);
}

/** The status line for the storyboard pass, e.g. "Planning the storyboard… 320 words". */
export function storyboardStatus(p: PassProgress): string {
  if (p.text) return `Planning the storyboard… ${wordCount(p.text)}`;
  return p.thinking ? `Planning the storyboard · thinking… ${wordCount(p.thinking)}` : "Planning the storyboard…";
}
