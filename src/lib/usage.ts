/**
 * Token-usage ledger powering Settings → Usage & Cost.
 *
 * Every chat reply and Studio generation records one row in `usage_events`
 * (tokens only — never content). OpenRouter additionally reports the real
 * billed cost, stored in cost_usd; everything else gets an estimate from the
 * price table below, clearly labeled as such in the UI.
 */
import { getDb, uid } from "./db";
import type { StreamUsage } from "./llm";
import type { Provider } from "./types";

export type UsageKind = "chat" | "studio" | "research" | "sources" | "image";

export interface UsageEvent {
  id: string;
  ts: number;
  provider: string;
  model: string;
  kind: string;
  input: number;
  output: number;
  cached_read: number;
  cached_write: number;
  cost_usd: number | null;
}

/** Persist one completion's usage; no-ops when the provider reported nothing. */
export async function recordUsage(
  kind: UsageKind,
  provider: Provider,
  model: string,
  u: StreamUsage
): Promise<void> {
  const input = u.input ?? 0;
  const output = u.output ?? 0;
  const cachedRead = u.cachedRead ?? 0;
  const cachedWrite = u.cachedWrite ?? 0;
  // Image generations may report only a cost.
  if (!input && !output && !cachedRead && !cachedWrite && !u.costUsd) return;
  const d = await getDb();
  await d.execute(
    `INSERT INTO usage_events
       (id, ts, provider, model, kind, input, output, cached_read, cached_write, cost_usd)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    // BrewLM AI is part of the plan: its calls keep their token counts, never a dollar amount.
    [uid(), Date.now(), provider, model, kind, input, output, cachedRead, cachedWrite, provider === "brewlm" ? null : (u.costUsd ?? null)]
  );
}

/* ------------------------- Multi-call accumulation ------------------------ */

/**
 * Running total for pipelines that fire MANY completions per user action
 * (e.g. the whole-notebook map-reduce condensation). Recorded as ONE event
 * so the dashboard shows the true token cost without 100 phantom generations.
 */
export interface UsageAccumulator {
  input: number;
  output: number;
  cachedRead: number;
  cachedWrite: number;
  costUsd: number;
  hasCost: boolean;
}

export function newUsageAccumulator(): UsageAccumulator {
  return { input: 0, output: 0, cachedRead: 0, cachedWrite: 0, costUsd: 0, hasCost: false };
}

export function addUsage(acc: UsageAccumulator, u: StreamUsage): void {
  acc.input += u.input ?? 0;
  acc.output += u.output ?? 0;
  acc.cachedRead += u.cachedRead ?? 0;
  acc.cachedWrite += u.cachedWrite ?? 0;
  if (u.costUsd != null) {
    acc.costUsd += u.costUsd;
    acc.hasCost = true;
  }
}

/** Record an accumulated pipeline total as one ledger event (no-op when empty). */
export async function recordAccumulated(
  kind: UsageKind,
  provider: Provider,
  model: string,
  acc: UsageAccumulator
): Promise<void> {
  await recordUsage(kind, provider, model, {
    input: acc.input,
    output: acc.output,
    cachedRead: acc.cachedRead,
    cachedWrite: acc.cachedWrite,
    costUsd: acc.hasCost ? acc.costUsd : undefined,
  });
}

export async function listUsageEvents(since = 0): Promise<UsageEvent[]> {
  const d = await getDb();
  return d.select<UsageEvent[]>(
    "SELECT * FROM usage_events WHERE ts >= $1 ORDER BY ts DESC",
    [since]
  );
}

export async function clearUsageEvents(): Promise<void> {
  const d = await getDb();
  await d.execute("DELETE FROM usage_events");
}

/* ------------------------------ Cost estimates ---------------------------- */

/** USD per 1M tokens: [input, output, cache-read, cache-write]. */
interface PriceEntry {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/**
 * Rough public list prices for common models (mid-2025). Estimates ONLY —
 * OpenRouter events carry real billed costs and never touch this table.
 * Keys are matched longest-first against the model tail (after any "vendor/").
 */
const PRICE_TABLE: Record<string, PriceEntry> = {
  "gpt-4o-mini": { input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0.15 },
  "gpt-4o": { input: 2.5, output: 10, cacheRead: 1.25, cacheWrite: 2.5 },
  "gpt-4.1-mini": { input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0.4 },
  "gpt-4.1-nano": { input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0.1 },
  "gpt-4.1": { input: 2.0, output: 8.0, cacheRead: 0.5, cacheWrite: 2.0 },
  "claude-haiku-4": { input: 1.0, output: 5.0, cacheRead: 0.1, cacheWrite: 1.25 },
  "claude-sonnet-4": { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  "claude-opus-4": { input: 15.0, output: 75.0, cacheRead: 1.5, cacheWrite: 18.75 },
  "gemini-2.5-flash": { input: 0.3, output: 2.5, cacheRead: 0.075, cacheWrite: 0.3 },
  "deepseek-chat": { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0.27 },
  "llama-3.3-70b": { input: 0.12, output: 0.3, cacheRead: 0.12, cacheWrite: 0.12 },
};

function priceFor(model: string): PriceEntry | null {
  const tail = model.toLowerCase().split("/").pop() ?? "";
  // Longest key first so "gpt-4o-mini" beats "gpt-4o".
  for (const key of Object.keys(PRICE_TABLE).sort((a, b) => b.length - a.length)) {
    if (tail.startsWith(key)) return PRICE_TABLE[key];
  }
  return null;
}

/**
 * Estimated USD for one event, or null when the model isn't in the table.
 * OpenAI-style `input` includes cached tokens; Anthropic reports them
 * separately — subtract only for the OpenAI convention to avoid double-counting.
 */
export function estimateCostUsd(e: UsageEvent): number | null {
  if (e.provider === "local") return 0; // runs on the user's own hardware
  if (e.provider === "brewlm") return null; // included with the plan: no dollars shown
  const p = priceFor(e.model);
  if (!p) return null;
  const freshInput =
    e.provider === "anthropic" ? e.input : Math.max(0, e.input - e.cached_read);
  return (
    (freshInput * p.input +
      e.output * p.output +
      e.cached_read * p.cacheRead +
      e.cached_write * p.cacheWrite) /
    1_000_000
  );
}

/**
 * Cost of one chat reply for the usage line under the bubble: the provider's
 * billed amount when reported (OpenRouter), else a price-table estimate.
 */
export function replyCostUsd(
  provider: Provider,
  model: string,
  u: StreamUsage
): { usd: number; estimated: boolean } | null {
  if (provider === "brewlm") return null; // included with the plan: no dollars shown
  if (typeof u.costUsd === "number") return { usd: u.costUsd, estimated: false };
  const usd = estimateCostUsd({
    id: "",
    ts: 0,
    provider,
    model,
    kind: "chat",
    input: u.input ?? 0,
    output: u.output ?? 0,
    cached_read: u.cachedRead ?? 0,
    cached_write: u.cachedWrite ?? 0,
    cost_usd: null,
  });
  return usd == null ? null : { usd, estimated: true };
}

/** Per-reply amounts are often fractions of a cent — keep 2 significant digits. */
export function fmtReplyCost(usd: number): string {
  if (usd === 0) return "$0";
  if (usd < 0.0001) return "<$0.0001";
  if (usd >= 0.1) return `$${usd.toFixed(2)}`;
  return `$${usd.toPrecision(2).replace(/0+$/, "").replace(/\.$/, "")}`;
}

/** Token counts for a usage line: 1234 → "1.2k", nothing for zero. */
function fmtLineTokens(n: number | undefined): string | null {
  if (!n) return null;
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${n}`;
}

/** "1.2k in · 340 out · 800 cache hit · ~$0.0031 · via DeepInfra" — the Response details line. */
export function fmtUsageLine(u: {
  input?: number;
  output?: number;
  cachedRead?: number;
  costUsd?: number;
  estimated?: boolean;
  servedBy?: string;
}): string {
  return [
    fmtLineTokens(u.input) && `${fmtLineTokens(u.input)} in`,
    fmtLineTokens(u.output) && `${fmtLineTokens(u.output)} out`,
    fmtLineTokens(u.cachedRead) && `${fmtLineTokens(u.cachedRead)} cache hit`,
    u.costUsd != null && `${u.estimated ? "~" : ""}${fmtReplyCost(u.costUsd)}`,
    u.servedBy && `via ${u.servedBy}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

/* ---------------------------- Per-output totals --------------------------- */

/** A voice provider (Settings → Audio voices); a plain string keeps this module free of settings types. */
export type VoiceProvider = "system" | "brewlm" | "openai" | "openrouter" | "elevenlabs" | "local";

/** One instruction sent to make an output, kept for its details card. */
export interface OutputPrompt {
  /** What it was: "Prompt", "Revision", "Your request"… */
  label: string;
  text: string;
  /** Characters in the full prompt when `text` was cut to fit (PROMPT_KEEP_CHARS). */
  fullLength?: number;
}

/**
 * What one Studio output cost to make, saved with it (artifacts.usage, JSON).
 * The fields after `estimated` came later: outputs made before them have none.
 */
export interface OutputUsage {
  input: number;
  output: number;
  cachedRead: number;
  /** Absent when some call's model has no known price. */
  costUsd?: number;
  /** The cost includes price-table estimates. */
  estimated?: boolean;
  /** Model calls that reported token counts (absent on older outputs, which only saved when some did). */
  calls?: number;
  /** Every chat model asked, in order of first use. */
  models?: { provider: Provider; model: string }[];
  /** OpenRouter's upstream providers that served the calls ("DeepInfra"…). */
  servedBy?: string[];
  /** What providers billed, summed: calls that reported their cost, plus local calls at $0. */
  billedUsd?: number;
  /** Providers with at least one call whose cost was not reported: the true total is unknown. */
  unbilled?: Provider[];
  /** Some calls ran on BrewLM AI, which is paid for by the plan, not per call. */
  plan?: boolean;
  /** The voices that read an audio overview; their cost is never in the totals above. */
  voice?: { provider: VoiceProvider; model?: string };
  /** Wall-clock time from start to save, every run added up. */
  durationMs?: number;
  /** Generations behind this output: 1, plus one per revision in place. */
  runs?: number;
  /** Where the latest run's time went, step by step (Interactive pages only, for now). */
  stages?: OutputStage[];
  /** The instructions sent, oldest first (at most MAX_PROMPTS). */
  prompts?: OutputPrompt[];
  /** Prompts sent but not kept once MAX_PROMPTS was reached. */
  promptsOmitted?: number;
  /** Revised in place from an output made before details were recorded: some are missing. */
  partial?: boolean;
}

/**
 * One step of a run and its time: `ms` for a step with no model call (finding
 * passages), or the model call's wait for a first token, thinking and writing.
 */
export interface OutputStage {
  label: string;
  ms?: number;
  waitMs?: number;
  thinkMs?: number;
  writeMs?: number;
}

/** One model call's usage, with the provider and model that actually served it. */
export type UsageSink = (provider: Provider, model: string, u: StreamUsage) => void;

/** Longest prompt kept with an output; a longer one keeps its start and its length. */
export const PROMPT_KEEP_CHARS = 8000;
/** Most prompts kept with one output (an audio script asks once per section). */
export const MAX_PROMPTS = 6;

/**
 * Running total across every model call behind one output (a storyboard plus
 * its page, each audio script section…). Each call is priced on its own model,
 * so research's search calls and writing calls add up correctly.
 */
export interface UsageMeter {
  total: OutputUsage;
  costUsd: number;
  priced: boolean;
  calls: number;
  started: number;
  models: { provider: Provider; model: string }[];
  servedBy: string[];
  billedUsd: number;
  unbilled: Provider[];
  plan: boolean;
  voice?: { provider: VoiceProvider; model?: string };
  prompts: OutputPrompt[];
  promptsOmitted: number;
  stages?: OutputStage[];
}

export function newUsageMeter(now = Date.now()): UsageMeter {
  return {
    total: { input: 0, output: 0, cachedRead: 0 },
    costUsd: 0,
    priced: true,
    calls: 0,
    started: now,
    models: [],
    servedBy: [],
    billedUsd: 0,
    unbilled: [],
    plan: false,
    prompts: [],
    promptsOmitted: 0,
  };
}

/** Note a chat model asked for this output, whether or not it reports usage. */
export function meterModel(m: UsageMeter, provider: Provider, model: string): void {
  if (!m.models.some((x) => x.provider === provider && x.model === model)) m.models.push({ provider, model });
}

/** Keep one instruction sent for this output (cut to PROMPT_KEEP_CHARS). */
/** Record one step's time (see OutputStage). */
export function meterStage(m: UsageMeter, stage: OutputStage): void {
  (m.stages ??= []).push(stage);
}

export function meterPrompt(m: UsageMeter, label: string, text: string): void {
  const t = text.trim();
  if (!t) return;
  if (m.prompts.length >= MAX_PROMPTS) {
    m.promptsOmitted += 1;
    return;
  }
  m.prompts.push(
    t.length > PROMPT_KEEP_CHARS ? { label, text: t.slice(0, PROMPT_KEEP_CHARS), fullLength: t.length } : { label, text: t }
  );
}

/** The voices that read this output aloud. */
export function meterVoice(m: UsageMeter, provider: VoiceProvider, model?: string): void {
  m.voice = model ? { provider, model } : { provider };
}

export function meterUsage(m: UsageMeter, provider: Provider, model: string, u: StreamUsage): void {
  if (!u.input && !u.output && !u.cachedRead && !u.cachedWrite && !u.costUsd) return;
  meterModel(m, provider, model);
  m.calls += 1;
  m.total.input += u.input ?? 0;
  m.total.output += u.output ?? 0;
  m.total.cachedRead += u.cachedRead ?? 0;
  if (u.servedBy && !m.servedBy.includes(u.servedBy)) m.servedBy.push(u.servedBy);
  // What was really charged: only a provider-reported amount counts; a
  // price-table estimate is a guess, so that provider's total stays unknown.
  if (provider === "brewlm") m.plan = true;
  else if (provider === "local") {
    // The user's own model server: nothing is billed.
  } else if (typeof u.costUsd === "number") m.billedUsd += u.costUsd;
  else if (!m.unbilled.includes(provider)) m.unbilled.push(provider);
  const cost = replyCostUsd(provider, model, u);
  if (!cost) m.priced = false;
  else {
    m.costUsd += cost.usd;
    if (cost.estimated) m.total.estimated = true;
  }
}

/** The meter's total: what this run cost, took and asked. */
export function meterTotal(m: UsageMeter, now = Date.now()): OutputUsage {
  // A cloud model that reported no usage at all: what it charged is unknown.
  const unbilled = [...m.unbilled];
  if (m.calls === 0)
    for (const x of m.models)
      if (x.provider !== "local" && x.provider !== "brewlm" && !unbilled.includes(x.provider)) unbilled.push(x.provider);
  const plan = m.plan || (m.calls === 0 && m.models.some((x) => x.provider === "brewlm"));
  return {
    ...m.total,
    costUsd: m.calls > 0 && m.priced ? m.costUsd : undefined,
    calls: m.calls,
    models: [...m.models],
    ...(m.servedBy.length ? { servedBy: [...m.servedBy] } : {}),
    billedUsd: m.billedUsd,
    ...(unbilled.length ? { unbilled } : {}),
    ...(plan ? { plan: true } : {}),
    ...(m.voice ? { voice: { ...m.voice } } : {}),
    durationMs: Math.max(0, now - m.started),
    runs: 1,
    ...(m.stages?.length ? { stages: [...m.stages] } : {}),
    prompts: [...m.prompts],
    ...(m.promptsOmitted ? { promptsOmitted: m.promptsOmitted } : {}),
  };
}

/** Details were recorded for this output (it was made after they were). */
export function hasOutputDetails(u: OutputUsage): boolean {
  return Array.isArray(u.models);
}

/** An output revised in place: what it cost before plus the revision. */
export function addOutputUsage(a: OutputUsage | null, b: OutputUsage | null): OutputUsage | null {
  if (!a || !b) return a ?? b;
  const sum: OutputUsage = {
    input: a.input + b.input,
    output: a.output + b.output,
    cachedRead: a.cachedRead + b.cachedRead,
    costUsd: a.costUsd != null && b.costUsd != null ? a.costUsd + b.costUsd : undefined,
    estimated: a.estimated || b.estimated || undefined,
  };
  if (!hasOutputDetails(a) && !hasOutputDetails(b)) return sum;
  // Older outputs saved only when some call reported tokens.
  sum.calls = (a.calls ?? (hasOutputDetails(a) ? 0 : 1)) + (b.calls ?? (hasOutputDetails(b) ? 0 : 1));
  const models = [...(a.models ?? [])];
  for (const x of b.models ?? []) if (!models.some((y) => y.provider === x.provider && y.model === x.model)) models.push(x);
  sum.models = models;
  const servedBy = [...new Set([...(a.servedBy ?? []), ...(b.servedBy ?? [])])];
  if (servedBy.length) sum.servedBy = servedBy;
  const partial = !hasOutputDetails(a) || !hasOutputDetails(b) || a.partial || b.partial;
  // A part made before billing was recorded has an unknown bill.
  if (a.billedUsd != null && b.billedUsd != null) sum.billedUsd = a.billedUsd + b.billedUsd;
  const unbilled = [...new Set([...(a.unbilled ?? []), ...(b.unbilled ?? [])])];
  if (unbilled.length) sum.unbilled = unbilled;
  if (a.plan || b.plan) sum.plan = true;
  const voice = b.voice ?? a.voice;
  if (voice) sum.voice = voice;
  if (a.durationMs != null && b.durationMs != null) sum.durationMs = a.durationMs + b.durationMs;
  if (a.runs != null && b.runs != null) sum.runs = a.runs + b.runs;
  // Steps of different runs don't add up: keep the latest run's.
  const stages = b.stages ?? a.stages;
  if (stages) sum.stages = stages;
  const prompts = [...(a.prompts ?? []), ...(b.prompts ?? [])];
  sum.prompts = prompts.slice(0, MAX_PROMPTS);
  const omitted = (a.promptsOmitted ?? 0) + (b.promptsOmitted ?? 0) + Math.max(0, prompts.length - MAX_PROMPTS);
  if (omitted) sum.promptsOmitted = omitted;
  if (partial) sum.partial = true;
  return sum;
}

/** artifacts.usage as saved; null for outputs made before it was tracked. */
export function parseOutputUsage(raw: string | null | undefined): OutputUsage | null {
  if (!raw) return null;
  try {
    const u = JSON.parse(raw) as OutputUsage;
    return u && typeof u === "object" && typeof u.input === "number" ? u : null;
  } catch {
    return null;
  }
}

/** artifacts.usage for a shared link: the owner's prompts stay with the owner. */
export function shareableOutputUsage(raw: string | null | undefined): string | null {
  const u = parseOutputUsage(raw);
  if (!u) return raw ?? null;
  if (!u.prompts && !u.promptsOmitted) return raw ?? null;
  const { prompts: _p, promptsOmitted: _o, ...rest } = u;
  return JSON.stringify(rest);
}

/* ------------------------------ Aggregations ------------------------------ */

export interface UsageSummary {
  events: number;
  input: number;
  output: number;
  cachedRead: number;
  /** Sum of provider-reported real costs (OpenRouter). */
  realCostUsd: number;
  /** Sum of table estimates for events without a real cost. */
  estCostUsd: number;
}

export function summarize(events: UsageEvent[]): UsageSummary {
  const s: UsageSummary = { events: 0, input: 0, output: 0, cachedRead: 0, realCostUsd: 0, estCostUsd: 0 };
  for (const e of events) {
    s.events += 1;
    s.input += e.input;
    s.output += e.output;
    s.cachedRead += e.cached_read;
    if (e.cost_usd != null) s.realCostUsd += e.cost_usd;
    else s.estCostUsd += estimateCostUsd(e) ?? 0;
  }
  return s;
}

export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export function fmtUsd(n: number): string {
  if (n > 0 && n < 0.01) return "<$0.01";
  return `$${n.toFixed(2)}`;
}

/* ------------------------------- Dashboard -------------------------------- */

/**
 * Total input tokens for one event under the right provider convention:
 * OpenAI-style prompt_tokens already includes cached reads; Anthropic reports
 * cache reads/writes as separate counters.
 */
export function totalInputOf(e: UsageEvent): number {
  return e.provider === "anthropic" ? e.input + e.cached_read + e.cached_write : e.input;
}

/** Fraction of input tokens served from the provider's cache (0–1). */
export function cacheHitRate(events: UsageEvent[]): number {
  let cached = 0;
  let total = 0;
  for (const e of events) {
    cached += e.cached_read;
    total += totalInputOf(e);
  }
  return total > 0 ? cached / total : 0;
}

export interface Bucket {
  /** Bucket start (epoch ms). */
  ts: number;
  /** "20 Aug" (day) or "14:00" (hour). */
  label: string;
  input: number;
  output: number;
  cachedRead: number;
  costUsd: number;
  calls: number;
}

const HOUR = 3_600_000;

function localMidnight(t: number): number {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * Next local midnight. Not `t + 24h`: days around a DST change last 23 or 25
 * hours, and on a 25-hour day midnight + 24h is still the same date.
 */
function nextMidnight(t: number): number {
  const d = new Date(t);
  d.setDate(d.getDate() + 1);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * Where a usage range starts, matching bucketize's first bucket so the totals
 * and the chart cover the same events: 24h → the oldest of the 24 hourly
 * buckets; N days → local midnight N−1 days ago (today is one of the N).
 */
export function rangeStart(days: number | "hours", now = Date.now()): number {
  if (days === "hours") return Math.floor(now / HOUR) * HOUR - 23 * HOUR;
  const d = new Date(now);
  d.setDate(d.getDate() - (days - 1));
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function dayLabel(t: number): string {
  const d = new Date(t);
  return `${d.getDate()} ${d.toLocaleString("en", { month: "short" })}`;
}

/**
 * Continuous time buckets (zeros filled) covering [startTs, now]. mode "hour"
 * yields the last 24 hourly buckets; mode "day" daily buckets from startTs.
 */
export function bucketize(events: UsageEvent[], mode: "hour" | "day", startTs: number, now = Date.now()): Bucket[] {
  const buckets: Bucket[] = [];
  const index = new Map<number, Bucket>();

  const push = (ts: number) => {
    const b: Bucket = {
      ts,
      label: mode === "hour" ? `${String(new Date(ts).getHours()).padStart(2, "0")}:00` : dayLabel(ts),
      input: 0,
      output: 0,
      cachedRead: 0,
      costUsd: 0,
      calls: 0,
    };
    buckets.push(b);
    index.set(ts, b);
  };

  if (mode === "hour") {
    const current = Math.floor(now / HOUR) * HOUR;
    for (let i = 23; i >= 0; i--) push(current - i * HOUR);
  } else {
    const end = localMidnight(now);
    for (let t = localMidnight(startTs); t <= end; t = nextMidnight(t)) push(t);
  }

  const floor = (t: number) => (mode === "hour" ? Math.floor(t / HOUR) * HOUR : localMidnight(t));
  for (const e of events) {
    const b = index.get(floor(e.ts));
    if (!b) continue;
    b.input += e.input;
    b.output += e.output;
    b.cachedRead += e.cached_read;
    b.costUsd += e.cost_usd ?? estimateCostUsd(e) ?? 0;
    b.calls += 1;
  }
  return buckets;
}

/** CSV export of raw events (Excel/Sheets-friendly). */
export function usageToCsv(events: UsageEvent[]): string {
  const esc = (v: unknown) => {
    const s = String(v ?? "");
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const head =
    "timestamp,provider,model,kind,input_tokens,output_tokens,cached_read_tokens,cached_write_tokens,cost_usd";
  const rows = events.map((e) =>
    [
      new Date(e.ts).toISOString(),
      e.provider,
      e.model,
      e.kind,
      e.input,
      e.output,
      e.cached_read,
      e.cached_write,
      e.cost_usd ?? "",
    ]
      .map(esc)
      .join(",")
  );
  return [head, ...rows].join("\n");
}
