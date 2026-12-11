/**
 * BrewLM AI's remote config (GET /v1/ai/config): which OpenRouter model does
 * each job for plan subscribers. Changing a model here and running
 * `npm run deploy` switches every app within the hour (no app release).
 *
 * The embedding model is the exception: chunks embedded by one model can't be
 * compared with another's, so changing it means bumping `embedding.version`,
 * and the app re-embeds each notebook in the background before using the new
 * one. Don't change it casually.
 */

export const AI_CONFIG_VERSION = 1;

export const AI_CONFIG = {
  version: AI_CONFIG_VERSION,
  /** What users pick between (model names stay hidden in the app). */
  tiers: {
    fast: { label: "Fast", model: "z-ai/glm-5.3-flash" },
    smart: { label: "Smart", model: "deepseek/deepseek-v4.1-flash-1017" },
    best: { label: "Best", model: "openai/gpt-6.1-sol" },
  },
  /** The tier new subscribers start on. */
  defaultTier: "fast",
  /**
   * Settings → AI Model → More models: other capable chat models, none
   * pricier than Best. The app shows each one's cost next to Fast's from
   * OpenRouter's public prices. Checked against the catalog 2026-11-06.
   */
  more: [
    { label: "GPT-6 Luna", model: "openai/gpt-6-luna" },
    { label: "Qwen3.8 Flash", model: "qwen/qwen3.8-flash" },
    { label: "Mistral Large 4", model: "mistralai/mistral-large-4-0" },
    { label: "Gemini 3.8 Flash", model: "google/gemini-3.8-flash" },
    { label: "GPT-6.1 Terra", model: "openai/gpt-6.1-terra" },
    { label: "Grok 4.7", model: "x-ai/grok-4.7" },
    { label: "Gemini 4 Argon", model: "google/gemini-4-argon" },
    { label: "Kimi K3.1 Pro", model: "moonshotai/kimi-k3.1-pro" },
  ],
  /** Fixed jobs; users don't choose these. */
  roles: {
    /** Titles, chunk summaries, condensing: always cheap, whatever tier is picked. */
    background: "z-ai/glm-5.3-flash",
    research: { planner: "deepseek/deepseek-v4.1-flash-1017", reader: "z-ai/glm-5.3-flash" },
    // HeyGen voices: nadine, tabitha, noelle, meredith, sabrina, bram, gareth, lucian, weston, vincent.
    tts: { model: "heygen/heygen-voice-1-turbo", voices: { host: "nadine", cohost: "gareth" } },
    /** Speech to text, through OpenRouter's /audio/transcriptions (not a chat model). */
    stt: { model: "openai/whisper-large-v3-turbo", providers: ["deepinfra"] },
    /** Reads pictures, scanned pages and slides. */
    vision: "google/gemini-3.5-flash-lite",
    /**
     * Before stt and vision existed, app versions up to 5.11 transcribed audio and
     * read pictures with this chat model; it stays for them. Newer versions use it
     * only when the live config has no stt or vision.
     */
    transcribe: "google/gemini-3.5-flash-lite",
    // Recraft takes no reference picture, so BrewLM AI can't /edit or /remix pictures.
    image: "recraft/recraft-v4.1-flash",
    embedding: { model: "openai/text-embedding-3-small", dims: 512, version: 1 },
  },
} as const;

/**
 * Rough cost of one of each thing, in US dollars of OpenRouter credit, for the
 * "≈ N left" estimates (prices checked 2026-11-07, transcription 2026-12-11; cheapest providers first,
 * rounded up to stay on the safe side). Never sent to the app: it shows
 * counts and a percentage, not dollars.
 */
export const AI_ESTIMATES = {
  chats: 0.001, // a Fast (GLM 5.3 Flash) reply with ~20k tokens of sources
  audioOverviews: 0.05, // ~10 minutes: ~9,000 characters of HeyGen voice ($4/M) plus the script
  researchRuns: 0.08, // mostly web-search fees
  // Whisper Large V3 Turbo: $0.012/hour on DeepInfra, tried first; Groq and Prime Intellect
  // ($0.04/hour) take over only when it's down. (5.11 and older still use Gemini, ~$0.065/hour.)
  transcriptionHours: 0.015,
  images: 0.01, // Recraft V4.1 Flash, $0.007
} as const;

/** Monthly AI allowance per plan, in dollars of OpenRouter credit. */
export const AI_MONTHLY: Record<string, number> = { pro: 4, max: 10 };
/** During a plan's (card-backed) Polar trial, whatever the plan. */
export const AI_TRIAL = 0.5;
/** What one AI top-up (POLAR_PRODUCT_AI_TOPUP, sold for $7) adds. Unused top-ups carry over while the plan lasts. */
export const AI_TOPUP_CREDIT = 5;
/** What the top-up sells for, in US dollars. Refund quotes value AI used at this rate (AI_TOPUP_PRICE / AI_TOPUP_CREDIT). */
export const AI_TOPUP_PRICE = 7;

/**
 * The slow start: for its first AI_RAMP_DAYS, an account's first paid plan
 * runs on AI_RAMP_SHARE of the month's allowance (never less than the trial
 * amount); the rest unlocks after. Someone who subscribes, spends a whole
 * month's AI and then asks for their money back can only take this much.
 */
export const AI_RAMP_SHARE = 0.25;
export const AI_RAMP_DAYS = 7;
/** Top-ups open this many days after the first paid plan started, at most AI_TOPUPS_PER_MONTH a month (UTC). */
export const AI_TOPUP_WAIT_DAYS = 30;
export const AI_TOPUPS_PER_MONTH = 2;
