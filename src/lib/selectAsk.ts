/**
 * Select-to-ask: highlight text in a reply, a Studio output or a source and a
 * small bar offers to ask about it (SelectionAsk.tsx). The bar announces the
 * pick on a window event; the focused chat pane takes it (ChatPanel), and a
 * source viewer over the chat steps aside so the answer is in view.
 */

/** "send": a ready-made question, sent as it is (the tour's suggestions). */
export type AskMode = "ask" | "explain" | "example" | "send";

export interface AskDetail {
  mode: AskMode;
  /** The selected text, as the user highlighted it. */
  text: string;
}

const EVENT = "brewlm:select-ask";

/** Longest quote carried into the chat, in characters. */
export const ASK_QUOTE_MAX = 2000;

/** The selection as a markdown quote: `> ` on every line, blank runs squeezed, cut to ASK_QUOTE_MAX. */
export function quoteBlock(text: string): string {
  let t = text.replace(/\r\n?/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (t.length > ASK_QUOTE_MAX) t = t.slice(0, ASK_QUOTE_MAX).trimEnd() + "…";
  return t
    .split("\n")
    .map((line) => (line.trim() ? `> ${line}` : ">"))
    .join("\n");
}

/** What gets sent (explain, example, send) or put in the composer (ask). */
export function askPrompt(mode: AskMode, text: string): string {
  if (mode === "send") return text;
  const q = quoteBlock(text);
  if (mode === "explain") return `${q}\n\nExplain this in more depth.`;
  if (mode === "example") return `${q}\n\nGive me a concrete example of this.`;
  return `${q}\n\n`;
}

export function dispatchAsk(detail: AskDetail): void {
  window.dispatchEvent(new CustomEvent<AskDetail>(EVENT, { detail }));
}

/** Listen for picks from the bar; returns the unsubscribe. */
export function onAsk(fn: (detail: AskDetail) => void): () => void {
  const handler = (e: Event) => fn((e as CustomEvent<AskDetail>).detail);
  window.addEventListener(EVENT, handler);
  return () => window.removeEventListener(EVENT, handler);
}
