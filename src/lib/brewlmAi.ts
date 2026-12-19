/**
 * BrewLM AI: AI included with the AI Tall and AI Latte plans (pro, max), no API key needed.
 *
 * Requests use OpenRouter's own format, but go to the sync server's proxy
 * (sync-server/src/ai.ts) with this device's BrewLM session instead of a key.
 * The server runs them on the account's capped OpenRouter key, which never
 * reaches the app, and allows only the models in its config: the three chat
 * tiers below plus fixed models for research, voices, transcription, pictures
 * and embeddings. GET /v1/ai/config says which; changing a model there needs
 * no app release.
 */
import { platform } from "../platform";
import { loadOpenRouterCatalog } from "./modelLimits";
import { getSyncStatus, shareServer, syncServerUrl } from "./sync";
import type { Provider, TtsProvider } from "./types";

export const OPENROUTER_API = "https://openrouter.ai/api/v1";

export type AiTier = "fast" | "smart" | "best";

/** A voice model and the two hosts' voices on it. */
export interface BrewlmVoices {
  model: string;
  voices: { host: string; cohost: string };
}

export interface AiConfig {
  version: number;
  tiers: Record<AiTier, { label: string; model: string }>;
  defaultTier: AiTier;
  /** The AI plans are on sale to everyone (signed-in accounts hear it from /v1/me instead). */
  forSale?: boolean;
  /** Studio Live is open (the server's LIVE_ON switch); otherwise it shows as coming soon. */
  live?: boolean;
  /** Chat models no longer offered, and the tier that answers for each (a saved choice moves there). */
  retired?: Record<string, AiTier>;
  roles: {
    background: string;
    research: { planner: string; reader: string };
    /** `english`: cheaper voices that speak only English (tts.ts isEnglish); older configs have none. */
    tts: BrewlmVoices & { english?: BrewlmVoices };
    /** Speech to text (OpenRouter's /audio/transcriptions); configs from before 5.12 have none. */
    stt?: { model: string; providers?: string[] };
    /** Reads pictures; configs from before 5.12 have none, and `transcribe` does it. */
    vision?: string;
    /** The audio-and-pictures chat model of older configs: used only when stt or vision is missing. */
    transcribe: string;
    image: string;
    embedding: { model: string; dims: number; version: number };
  };
}

/** The server's config as of this release, used until (or when) the live one can't be fetched. */
const BUILT_IN: AiConfig = {
  version: 1,
  tiers: {
    fast: { label: "Fast", model: "z-ai/glm-5.3-flash" },
    smart: { label: "Smart", model: "deepseek/deepseek-v4.1-flash-1214" },
    best: { label: "Best", model: "meta/muse-ember" },
  },
  defaultTier: "smart",
  retired: {
    "google/gemini-4-hydrogen": "best",
    "openai/gpt-6.1-sol": "best",
    "openai/gpt-6.1-terra": "best",
    "x-ai/grok-4.7": "best",
    "google/gemini-4-argon": "best",
    "moonshotai/kimi-k3.1-pro": "best",
    "deepseek/deepseek-v4.1-flash-1017": "smart",
    "openai/gpt-6-luna": "smart",
    "qwen/qwen3.8-flash": "smart",
    "mistralai/mistral-large-4-0": "smart",
    "google/gemini-3.8-flash": "smart",
  },
  roles: {
    background: "z-ai/glm-5.3-flash",
    research: { planner: "deepseek/deepseek-v4.1-flash-1214", reader: "z-ai/glm-5.3-flash" },
    tts: {
      model: "heygen/heygen-voice-1-turbo",
      voices: { host: "nadine", cohost: "gareth" },
      english: { model: "qwen/qwen-audio-3.1-tts-flash", voices: { host: "Ava_v3.1", cohost: "Brian_v3.1" } },
    },
    stt: { model: "openai/whisper-large-v3-turbo", providers: ["deepinfra"] },
    vision: "google/gemini-3.5-flash-lite",
    transcribe: "google/gemini-3.5-flash-lite",
    image: "recraft/recraft-v4.1-flash",
    embedding: { model: "openai/text-embedding-3-small", dims: 512, version: 1 },
  },
};

export const AI_TIERS: AiTier[] = ["fast", "smart", "best"];
export const TIER_DESCRIPTIONS: Record<AiTier, string> = {
  fast: "The quickest, and lightest on your allowance. Good for simple questions.",
  smart: "The default: strong reasoning and writing for everyday questions and reports.",
  best: "The most capable model, for the hardest work.",
};

const CONFIG_TTL_MS = 60 * 60 * 1000;
let config: AiConfig = BUILT_IN;
let fetchedAt = 0;
let inflight: Promise<AiConfig> | null = null;

function validConfig(v: unknown): v is AiConfig {
  const c = v as AiConfig;
  return (
    !!c?.tiers &&
    AI_TIERS.every((t) => typeof c.tiers[t]?.model === "string") &&
    typeof c.roles?.tts?.model === "string" &&
    typeof c.roles?.embedding?.model === "string" &&
    typeof c.roles?.image === "string" &&
    typeof c.roles?.transcribe === "string" &&
    typeof c.roles?.research?.planner === "string"
  );
}

/**
 * The live config (refreshed hourly), or the built-in one when the server can't be reached.
 * Public, so it's read signed out too: that's how a new user's setup tour learns
 * BrewLM AI is on sale (`forSale`) before they have an account.
 */
export function loadAiConfig(): Promise<AiConfig> {
  if (Date.now() - fetchedAt < CONFIG_TTL_MS) return Promise.resolve(config);
  return (inflight ??= syncServerUrl()
    // The app's own fetch: the desktop app's page origin isn't one the server's CORS list names.
    .then((url) => (url ? platform.fetch(`${url}/v1/ai/config`, { connectTimeout: 15000 }) : null))
    .then((r) => (r?.ok ? r.json() : null))
    .then((c) => {
      if (validConfig(c)) {
        config = c;
        fetchedAt = Date.now();
      }
      return config;
    })
    .catch(() => config)
    .finally(() => {
      inflight = null;
    }));
}

/** The config as last fetched, for code that can't wait. */
export function aiConfigNow(): AiConfig {
  void loadAiConfig();
  return config;
}

/** The tier a chat model id belongs to (or moved to, once retired), if it's one of BrewLM AI's. */
export function tierOf(model: string): AiTier | null {
  const retired = config.retired ?? BUILT_IN.retired;
  return AI_TIERS.find((t) => config.tiers[t].model === model) ?? AI_TIERS.find((t) => t === retired?.[model]) ?? null;
}

/** The model to run for a saved choice: a retired model becomes its tier's current one. */
export function currentBrewlmModel(model: string): string {
  const t = tierOf(model);
  return t ? config.tiers[t].model : model;
}

/** "Fast", "Smart" or "Best"; the id itself for anything else. */
export function brewlmModelLabel(model: string): string {
  const t = tierOf(model);
  return t ? config.tiers[t].label : model;
}

/** Every chat model BrewLM AI offers: one per tier. */
export function brewlmChatModels(c = config): string[] {
  return AI_TIERS.map((t) => c.tiers[t].model);
}

/**
 * What one typical chat costs on `model` (about 20k tokens of sources read,
 * 1k written), from OpenRouter's public prices; null when unknown.
 */
async function chatCost(model: string): Promise<number | null> {
  const m = (await loadOpenRouterCatalog())?.find((x) => x.id === model);
  const input = Number(m?.pricing?.prompt);
  const output = Number(m?.pricing?.completion);
  if (!Number.isFinite(input) || !Number.isFinite(output) || input <= 0) return null;
  return input * 20_000 + output * 1_000;
}

/** How many times as much of the allowance a chat on `model` uses as one on Fast (1 = the same); null when unknown. */
export async function costVsFast(model: string): Promise<number | null> {
  const [mine, fast] = await Promise.all([chatCost(model), chatCost(config.tiers.fast.model)]);
  return mine && fast ? mine / fast : null;
}

/** "about the same as Fast", "about 20× Fast"… */
export function costLabel(ratio: number): string {
  if (ratio < 0.75) return "cheaper than Fast";
  if (ratio < 1.5) return "about the same as Fast";
  return `about ${ratio < 10 ? ratio.toFixed(ratio < 3 ? 1 : 0) : Math.round(ratio)}× Fast`;
}

/* -------------------------------- requests -------------------------------- */

/** Providers whose requests use OpenRouter's API format (BrewLM AI goes through OpenRouter). */
export function speaksOpenRouter(p: Provider | TtsProvider): boolean {
  return p === "openrouter" || p === "brewlm";
}

/** This device's BrewLM session, when signed in to an account (the "key" BrewLM AI requests carry). */
export function brewlmSession(): string {
  return shareServer()?.session ?? "";
}

/** Whether the signed-in account's plan includes BrewLM AI (unknown until the account loads → true, and the server decides). */
export function planHasAi(): boolean {
  const plan = getSyncStatus().account?.plan;
  return plan === undefined || plan === "pro" || plan === "max";
}

export const SIGN_IN_FOR_AI = "BrewLM AI needs your BrewLM account. Sign in under Settings → Sync, or pick another provider in Settings → AI Model.";

/**
 * Where an OpenRouter-format request goes, and with what credential: the
 * proxy and the session for BrewLM AI, OpenRouter and the user's key otherwise.
 * `headers` are OpenRouter's attribution headers, which only go to OpenRouter
 * itself (the proxy adds its own, and they'd fail the web app's CORS check).
 * `fetch` is the one to send it with: the app's own for BrewLM AI, because the
 * desktop app's page origin isn't on the sync server's CORS list (the
 * browser's fetch would be refused there); the browser's for OpenRouter.
 */
export function openRouterApi(
  provider: Provider | TtsProvider,
  key: string
): { base: string; key: string; headers: Record<string, string>; fetch: (url: string, init?: RequestInit) => Promise<Response> } {
  if (provider === "brewlm") {
    const server = shareServer();
    if (!server) throw new Error(SIGN_IN_FOR_AI);
    return { base: `${server.url}/v1/ai/openrouter`, key: server.session, headers: {}, fetch: (url, init) => platform.fetch(url, init) };
  }
  return {
    base: OPENROUTER_API,
    key,
    headers: { "HTTP-Referer": "https://brewlm.com", "X-Title": "BrewLM" },
    fetch: (url, init) => fetch(url, init),
  };
}

/* ---------------------------------- usage --------------------------------- */

export interface AiUsage {
  plan: string | null;
  trial: boolean;
  /** 0–1 of this month's allowance (top-ups included). */
  usedFraction: number;
  resetsAt: number;
  /** Roughly how many of each are left (chats counted on Fast); null without an AI plan. */
  left: AiCounts | null;
  /** What one top-up adds, in the same counts. */
  topupAdds?: AiCounts;
  /** BrewLM AI is paused for everyone, or turned off for this account. */
  paused?: boolean;
  /** A new plan's first week: when the rest of this month's allowance unlocks (null or absent = not slowed). */
  unlocksAt?: number | null;
}

export interface AiCounts {
  chats: number;
  audioOverviews: number;
  researchRuns: number;
  transcriptionHours: number;
  images: number;
}

/* --------------------------- blocked by the plan --------------------------- */

/**
 * Why a BrewLM AI request was refused, read from the proxy's message
 * (sync-server/src/ai.ts writes these): the month's allowance is used up, or
 * the account has no plan with AI.
 */
export function aiBlock(message: string): "limit" | "ramp" | "plan" | null {
  if (/used this month's BrewLM AI/i.test(message)) return "limit";
  if (/rest unlocks on/i.test(message)) return "ramp";
  // The plans were Pro and Max before December 2026; older servers still say so.
  if (/BrewLM AI comes with the (Pro and Max|AI Tall and AI Latte) plans/i.test(message)) return "plan";
  return null;
}

/**
 * Dev builds only: preview the BrewLM AI usage cup and rows without a plan.
 * `VITE_FAKE_AI_USAGE=0.86 npm run tauri dev` acts as a Pro subscriber who has
 * used 86% of the month (0–1). Release builds always ignore it.
 */
export const FAKE_AI_USAGE: number | null = (() => {
  const raw = import.meta.env.DEV ? import.meta.env.VITE_FAKE_AI_USAGE : undefined;
  const v = Number(raw);
  return raw && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : null;
})();

function fakeUsage(usedFraction: number): AiUsage {
  const now = new Date();
  const counts = { chats: 0, audioOverviews: 0, researchRuns: 0, transcriptionHours: 0, images: 0 };
  return {
    plan: "pro",
    trial: false,
    usedFraction,
    resetsAt: new Date(now.getFullYear(), now.getMonth() + 1, 1).getTime(),
    left: counts,
    topupAdds: counts,
  };
}

/** This month's BrewLM AI allowance; null when signed out or the server can't be reached. */
export async function fetchAiUsage(): Promise<AiUsage | null> {
  if (FAKE_AI_USAGE !== null) return fakeUsage(FAKE_AI_USAGE);
  const server = shareServer();
  if (!server) return null;
  try {
    const r = await platform.fetch(`${server.url}/v1/ai/usage`, {
      headers: { authorization: `Bearer ${server.session}` },
      connectTimeout: 15000,
    });
    return r.ok ? ((await r.json()) as AiUsage) : null;
  } catch {
    return null;
  }
}
