/**
 * The excerpts a chat has been sent, kept for the rest of the conversation,
 * so the prompt's start stays the same from one message to the next and the
 * provider's prompt cache can serve it.
 *
 * Before: each message in a notebook too big to send whole got its own
 * ~200,000 characters of excerpts, placed before the conversation. Every
 * message changed that block, so nothing after the system rules could be
 * cached: about 0.6% of a big notebook's prompt, measured.
 *
 * Now each chat keeps its excerpts in groups, oldest first. A message adds
 * only the passages it needs that aren't there yet, as a new group at the
 * end, so everything before it is byte-for-byte what the last message sent.
 * Nothing the old way showed the model is lost:
 *
 * - The first message, and any message after a reset, gets exactly the
 *   passages it always did (the full ranked set).
 * - Every later message gets at least its most relevant passages, the top
 *   FRESH_CHARS of its own ranking, plus all the conversation's earlier ones.
 * - When the kept groups would pass the cap (sized to the model's window),
 *   the chat starts over with that message's full ranked set: one message
 *   without cache hits, then caching resumes.
 */
import { contextBudget } from "./local";
import { modelLimits } from "./modelLimits";
import type { RetrievedChunk } from "./rag";
import type { Settings } from "./types";

/** Characters per token when sizing to a window: on the low side, so dense text still fits. */
const CHARS_PER_TOKEN = 3;
/**
 * Most characters of kept excerpts a chat may carry (~150–200k tokens),
 * however big the model's window. Each new topic adds up to FRESH_CHARS, so
 * this lets a chat run several topics before starting over; the kept part
 * is read from the cache at a fraction of the price.
 */
const MAX_KEPT_CHARS = 600_000;
/** Tokens left for the rules, history, tools and the answer when sizing to a model's window. */
const WINDOW_RESERVE = 60_000;

/**
 * Largest notebook sent whole (every source's full text, cached from the
 * second message) on a model with a very large window. Sending it whole is
 * also the most accurate way: nothing has to be picked. Smaller windows keep
 * the usual sources budget.
 */
const WHOLE_MAX_CHARS = 400_000;
/** A window at least this big (tokens) takes a notebook up to WHOLE_MAX_CHARS whole. */
const WHOLE_MIN_WINDOW = 400_000;

type LimitSettings = Pick<Settings, "provider" | "model" | "localContext" | "localBaseUrl">;

/** The model's context window in tokens, when it's published (null: unknown, e.g. OpenAI). */
async function windowOf(s: LimitSettings, apiKey: string): Promise<number | null> {
  if (s.provider === "local") return null;
  return (await modelLimits(s.provider, apiKey, s.model).catch(() => null))?.context ?? null;
}

/** Most characters of excerpts a chat may keep for this model (chatExcerpts' cap). */
export async function excerptCap(s: LimitSettings, apiKey: string): Promise<number> {
  const budget = contextBudget(s).sources;
  if (s.provider === "local") return budget;
  const window = await windowOf(s, apiKey);
  // Unknown window (OpenAI publishes none): a quarter again the usual excerpts, which fits a 128k-token model.
  if (!window) return Math.round(budget * 1.25);
  return Math.max(budget, Math.min(MAX_KEPT_CHARS, Math.floor((window - WINDOW_RESERVE) * CHARS_PER_TOKEN)));
}

/** Most characters of sources sent whole for this model (otherwise excerpts are picked). */
export async function wholeNotebookLimit(s: LimitSettings, apiKey: string): Promise<number> {
  const budget = contextBudget(s).sources;
  const window = await windowOf(s, apiKey);
  return window && window >= WHOLE_MIN_WINDOW ? Math.max(budget, WHOLE_MAX_CHARS) : budget;
}

/** The top of each message's own ranking always in the prompt: its most relevant passages. */
export const FRESH_CHARS = 100_000;

/** What a passage costs in the prompt (its text plus its line and heading). */
export const chunkCost = (c: RetrievedChunk) => c.text.length + 48;

interface Kept {
  /** Changes when the chat's sources do (added, removed, ticked): the kept passages then start over. */
  sig: string;
  groups: RetrievedChunk[][];
  ids: Set<string>;
  chars: number;
}

/** Kept excerpts by chat. In memory: after a restart a chat's next message starts fresh. */
const kept = new Map<string, Kept>();
/** Chats kept at once (each up to a few hundred KB of text). */
const KEPT_CHATS = 12;

export interface ChatExcerpts {
  /** Groups in the order they were added; the last is this message's (or an earlier one's, when nothing new was needed). */
  groups: RetrievedChunk[][];
  /** True when this message started the excerpts over (first message, a reset, or changed sources). */
  fresh: boolean;
}

/**
 * The excerpts for this message of chat `chatKey`: the kept groups plus what
 * `ranked` (this message's own ranking, best first) needs that isn't in them.
 * `cap`: the most characters of excerpts the prompt may carry.
 */
export function chatExcerpts(chatKey: string, sig: string, ranked: RetrievedChunk[], cap: number): ChatExcerpts {
  const prev = kept.get(chatKey);
  const start = (): ChatExcerpts => {
    remember(chatKey, { sig, groups: [ranked], ids: new Set(ranked.map((c) => c.id)), chars: ranked.reduce((n, c) => n + chunkCost(c), 0) });
    return { groups: [ranked], fresh: true };
  };
  if (!prev || prev.sig !== sig || ranked.length === 0) return start();

  // This message's most relevant passages: the top of its ranking.
  const top: RetrievedChunk[] = [];
  let used = 0;
  for (const c of ranked) {
    if (top.length > 0 && used + chunkCost(c) > FRESH_CHARS) break;
    top.push(c);
    used += chunkCost(c);
  }
  const add = top.filter((c) => !prev.ids.has(c.id));
  const addChars = add.reduce((n, c) => n + chunkCost(c), 0);
  if (prev.chars + addChars > cap) return start();
  if (add.length === 0) {
    remember(chatKey, prev);
    return { groups: prev.groups, fresh: false };
  }
  const next: Kept = { sig, groups: [...prev.groups, add], ids: new Set([...prev.ids, ...add.map((c) => c.id)]), chars: prev.chars + addChars };
  remember(chatKey, next);
  return { groups: next.groups, fresh: false };
}

function remember(chatKey: string, k: Kept) {
  kept.delete(chatKey);
  kept.set(chatKey, k);
  for (const old of kept.keys()) {
    if (kept.size <= KEPT_CHATS) break;
    kept.delete(old);
  }
}

/** Forget a chat's kept excerpts (it was cleared or deleted). */
export function forgetChatExcerpts(chatKey: string): void {
  kept.delete(chatKey);
}
