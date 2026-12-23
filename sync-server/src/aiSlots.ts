/**
 * BrewLM AI requests in progress, per account (ai_inflight in D1).
 *
 * OpenRouter counts a request against a key's limit when it finishes, so
 * requests running side by side could together go well past what's left of an
 * allowance. Each one is let in with a rough estimate of the most it can cost:
 * small ones freely, and past FREE_USD in progress only while the estimates
 * together fit what's left. One at a time always goes through, and at most
 * MAX_AT_ONCE run together (the app itself sends up to about eight).
 *
 * A request someone stops may still run, and be billed, at the provider, so
 * its estimate stays counted for STOPPED_MS.
 */
import { AI_PRICES } from "./aiConfig";

export const MAX_AT_ONCE = 24;
/** Estimated cost that may be in progress whatever is left of the allowance. */
export const FREE_USD = 0.3;
/** Forgotten after this if the end was missed (the longest replies take minutes). */
const LOST_MS = 15 * 60_000;
const STOPPED_MS = 60_000;
/** Tokens a reply is assumed to take when the request names no limit, and the most one may ask for. */
const REPLY_TOKENS = 16_000;
export const MAX_REPLY_TOKENS = 65_536;
/** A picture's tokens, whatever its file size. */
const PICTURE_TOKENS = 2_500;

const utf8 = new TextEncoder();

/** Rough input tokens of a request: text by its UTF-8 bytes, pictures flat, recordings by their length at a low bitrate. */
function inputTokens(v: unknown, key = ""): number {
  if (typeof v === "string") {
    if (key === "data") return ((v.length * 0.75) / 2_000) * 32;
    return /^(data:|https?:)/.test(v) && key === "url" ? PICTURE_TOKENS : utf8.encode(v).length / 3;
  }
  if (Array.isArray(v)) return v.reduce((n: number, x) => n + inputTokens(x), 0);
  if (v && typeof v === "object") return Object.entries(v).reduce((n, [k, x]) => n + inputTokens(x, k), 0);
  return 1;
}

/** Roughly the most this request can cost, in US dollars. */
export function estimateCost(endpoint: string, body: Record<string, unknown>): number {
  if (endpoint === "images") return AI_PRICES.image * Math.max(1, Number(body.n) || 1);
  if (endpoint === "audio/speech") return (String(body.input ?? "").length / 1e6) * AI_PRICES.speechPerMChars;
  if (endpoint === "audio/transcriptions") {
    const audio = (body.input_audio as { data?: unknown } | undefined)?.data;
    const bytes = (typeof audio === "string" ? audio.length : JSON.stringify(body).length) * 0.75;
    return (bytes / 2_000 / 3_600) * AI_PRICES.transcriptionHour;
  }
  if (endpoint === "embeddings") return (inputTokens(body.input) / 1e6) * AI_PRICES.embeddingPerM;
  const model = String(body.model).replace(/:(floor|online)$/, "");
  const price = AI_PRICES.chatPerM[model] ?? AI_PRICES.chatOther;
  const reply = Number(body.max_completion_tokens ?? body.max_tokens) || REPLY_TOKENS;
  const searches = Array.isArray(body.plugins) && body.plugins.length ? AI_PRICES.search : 0;
  return (inputTokens([body.messages, body.tools]) * price.in + reply * price.out) / 1e6 + searches;
}

async function tryEnter(env: Env, userId: string, token: string, cost: number, budget: number, now: number): Promise<boolean> {
  const mine = "FROM ai_inflight WHERE user_id = ?2 AND expires_at > ?5";
  // One statement, so requests arriving together are let in one after another.
  const res = await env.DB.prepare(
    `INSERT INTO ai_inflight (token, user_id, cost, expires_at) SELECT ?1, ?2, ?3, ?4
     WHERE (SELECT count(*) ${mine}) < ${MAX_AT_ONCE}
       AND ((SELECT count(*) ${mine}) = 0 OR (SELECT coalesce(sum(cost), 0) ${mine}) + ?3 <= ?6)`
  )
    .bind(token, userId, cost, now + LOST_MS, now, budget)
    .run();
  return res.meta.changes > 0;
}

/**
 * Let a request in, or null when too much is in progress. `left` says what
 * remains of the allowance (asked only when it matters).
 */
export async function enter(env: Env, userId: string, cost: number, left: () => Promise<number>, now = Date.now()): Promise<string | null> {
  const token = crypto.randomUUID();
  if (await tryEnter(env, userId, token, cost, FREE_USD, now)) return token;
  const budget = await left();
  return budget > FREE_USD && (await tryEnter(env, userId, token, cost, budget, now)) ? token : null;
}

/** The request is over; `stopped` = cut off before its end. */
export async function leave(env: Env, token: string, stopped = false, now = Date.now()): Promise<void> {
  try {
    if (stopped) await env.DB.prepare("UPDATE ai_inflight SET expires_at = ? WHERE token = ?").bind(now + STOPPED_MS, token).run();
    else await env.DB.prepare("DELETE FROM ai_inflight WHERE token = ?").bind(token).run();
  } catch (e) {
    console.error(`ai slot: ${e instanceof Error ? e.message : String(e)}`); // it expires by itself
  }
}

/** Hourly: forget requests whose end was missed. */
export async function sweepSlots(env: Env, now = Date.now()): Promise<void> {
  await env.DB.prepare("DELETE FROM ai_inflight WHERE expires_at <= ?").bind(now).run();
}
