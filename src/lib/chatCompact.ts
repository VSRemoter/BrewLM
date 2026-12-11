/**
 * Compaction: a long chat keeps what it can't send in full as a running
 * summary. A message only sends the newest part of the conversation (see
 * ChatPanel's selectChatHistory); the messages that window lets go of are
 * folded into the chat's summary instead of being forgotten, and every
 * message sends that summary ahead of the history. Automatic, a few messages
 * at a time, and on demand with /compact.
 *
 * The summary is rewritten only when messages leave the window (every 8 on
 * cloud models), so the prompt still starts the same way for several turns
 * and providers can reuse it from their cache.
 */
import { complete, type LlmMessage, type StreamUsage } from "./llm";
import { activeKey } from "./settings";
import { noteModel } from "./rag";
import { stripFetchMarker } from "./fetchList";
import { stripHistoryImages } from "./genImage";
import type { ChatMessage, Settings } from "./types";

export interface ChatSummary {
  /** The running summary ("" = none yet). */
  text: string;
  /** created_at of the newest message it covers (0 = none): later messages are sent as they are. */
  upto: number;
}

export const NO_SUMMARY: ChatSummary = { text: "", upto: 0 };

export const COMPACT_RE = /^\/compact(\s|$)/i;

/** Automatic compaction waits until at least this many messages have left the window. */
export const MIN_FOLD = 6;
/** Longest stretch of conversation one summarizing call reads. */
const BATCH_CHARS = 40_000;
/** Most of an old backlog folded at once (its newest part); older messages are left out. */
const MAX_BACKLOG_CHARS = 2 * BATCH_CHARS;
/** One message's share of a batch: a very long reply keeps its start and end. */
const MESSAGE_CHARS = 6_000;
/** The summary's size, asked of the model. */
export const SUMMARY_WORDS = 500;

/** The messages the summary doesn't cover yet. */
export function afterSummary(all: ChatMessage[], upto: number): ChatMessage[] {
  return upto > 0 ? all.filter((m) => m.created_at > upto) : all;
}

/**
 * What to fold now: the messages before the history window (`window` = how
 * many of `visible` it keeps), or nothing while fewer than `min` have left it.
 */
export function toFold(visible: ChatMessage[], window: number, min = MIN_FOLD): ChatMessage[] {
  const out = visible.slice(0, Math.max(0, visible.length - window));
  return out.length >= min ? out : [];
}

/** A message as the summarizer reads it: no pictures, commands marked, very long ones cut in the middle. */
export function foldText(m: ChatMessage): string {
  let t = stripFetchMarker(stripHistoryImages(m.content)).trim();
  if (t.length > MESSAGE_CHARS) t = `${t.slice(0, MESSAGE_CHARS * 0.7)}\n[…]\n${t.slice(-MESSAGE_CHARS * 0.3)}`;
  const who = m.role === "user" ? "Student" : "BrewLM";
  return `${who}: ${t}`;
}

/**
 * Messages to fold, in calls of at most BATCH_CHARS; a backlog over
 * MAX_BACKLOG_CHARS keeps its newest part (an old, very long chat opened
 * again isn't read end to end).
 */
export function foldBatches(msgs: ChatMessage[]): string[][] {
  const texts = msgs.map(foldText).filter((t) => t.length > 9);
  let total = 0;
  let from = texts.length;
  while (from > 0 && total + texts[from - 1].length <= MAX_BACKLOG_CHARS) total += texts[--from].length;
  if (from === texts.length && texts.length) from = texts.length - 1; // one huge message still counts
  const batches: string[][] = [];
  let cur: string[] = [];
  let size = 0;
  for (const t of texts.slice(from)) {
    if (cur.length && size + t.length > BATCH_CHARS) {
      batches.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(t);
    size += t.length;
  }
  if (cur.length) batches.push(cur);
  return batches;
}

/** The request that merges `batch` into `summary`. */
export function compactRequest(summary: string, batch: string[]): LlmMessage[] {
  return [
    {
      role: "system",
      content:
        "You keep the running summary of a study conversation between a student and BrewLM, an AI tutor that answers from the student's notebook sources. " +
        "Merge the new messages into the summary. Keep: the topics covered, in order; key facts, definitions and answers given, with source names and page numbers when they were cited; " +
        "the student's questions, what they found hard or got wrong, and quiz results; standing instructions or preferences they gave (style, level, language, format); " +
        "and anything left open to come back to. Drop greetings, filler and app command output. " +
        `Write compact bullet points under short headings, at most ${SUMMARY_WORDS} words. When it gets long, shorten the oldest details first, never the standing instructions. ` +
        "Write only the summary.",
    },
    {
      role: "user",
      content: `Summary so far:\n<summary>\n${summary.trim() || "(none yet)"}\n</summary>\n\nNew messages to add:\n<messages>\n${batch.join("\n\n")}\n</messages>`,
    },
  ];
}

/** The summary as a message to the chat model, ahead of the history. */
export function summaryPrompt(summary: string): string {
  return (
    "Summary of the earlier part of this conversation (those messages are no longer included in full; the student can still see them):\n\n" +
    summary.trim()
  );
}

/** Fold `msgs` into `summary` with the notebook's background model; returns the new summary. */
export async function foldIntoSummary(
  settings: Settings,
  summary: string,
  msgs: ChatMessage[],
  opts: { signal?: AbortSignal; onUsage?: (u: StreamUsage) => void } = {}
): Promise<string> {
  let text = summary;
  for (const batch of foldBatches(msgs)) {
    const next = (
      await complete({
        provider: settings.provider,
        apiKey: activeKey(settings),
        model: noteModel(settings),
        thinking: settings.thinking,
        thinkingBudget: 1000,
        maxOutput: settings.maxOutput,
        maxTokens: 2000,
        signal: opts.signal,
        onUsage: opts.onUsage,
        messages: compactRequest(text, batch),
      })
    ).trim();
    if (next) text = next;
  }
  return text;
}

/** /compact's reply: what happened, and the summary BrewLM now goes by. */
export function compactNote(summary: string, folded: number): string {
  const quoted = summary
    .trim()
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n");
  return (
    `**Conversation compacted.** The ${folded} earlier message${folded === 1 ? "" : "s"} stay here for you, ` +
    `but BrewLM now remembers ${folded === 1 ? "it" : "them"} through this summary instead of reading ${folded === 1 ? "it" : "them"} in full:\n\n${quoted}`
  );
}
