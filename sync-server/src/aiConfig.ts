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
    smart: { label: "Smart", model: "deepseek/deepseek-v4.1-flash-1214" },
    /**
     * `effort`: the thinking level the proxy asks for when the app sends none
     * (Thinking effort on Auto). Muse Ember's own default is max, which is slow
     * and thinks through far more tokens; a level the user picks still wins.
     * Fast has none on purpose: "low" saved about 6% a reply and got more of the
     * test questions wrong (9 of 116, against 2).
     */
    best: { label: "Best", model: "meta/muse-ember", effort: "high" },
  },
  /** The tier new subscribers start on. */
  defaultTier: "smart",
  /**
   * Chat models the app used to offer, and the tier that answers for each, so
   * a choice saved in any app version keeps working (ai.ts swaps the model).
   * When a tier's model changes, add the old one here.
   */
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
  /** Fixed jobs; users don't choose these. */
  roles: {
    /** Titles, chunk summaries, condensing: always cheap, whatever tier is picked. */
    background: "z-ai/glm-5.3-flash",
    research: { planner: "deepseek/deepseek-v4.1-flash-1214", reader: "z-ai/glm-5.3-flash" },
    // HeyGen voices: nadine, tabitha, noelle, meredith, sabrina, bram, gareth, lucian, weston, vincent.
    tts: {
      model: "heygen/heygen-voice-1-turbo",
      voices: { host: "nadine", cohost: "gareth" },
      /**
       * English scripts, at 40% of HeyGen's price ($0.0145 for 10 minutes, measured 2026-12-14). These
       * voices speak only English, so the app keeps other languages on HeyGen, which also takes over when
       * this one fails. App versions that don't know the field use HeyGen for everything. Others: American
       * Abby, Annie, Beth, Andy, David…; British Emily, Luna, Eric, Luca.
       */
      english: { model: "qwen/qwen-audio-3.1-tts-flash", voices: { host: "Ava_v3.1", cohost: "Brian_v3.1" } },
    },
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
 * How the proxy (ai.ts) asks OpenRouter for the cheapest service that is still
 * accurate. Kept out of AI_CONFIG: the app doesn't need it. Each choice was
 * measured with real requests on 2026-12-14; measure again before changing one.
 */
export const AI_ROUTING = {
  /**
   * Web search (Deep Research, /search, /fetch) for requests that name no
   * engine: $0.001 a search against $0.007 for OpenRouter's default (Exa),
   * with results as relevant in the four languages compared (English, Spanish,
   * German, Japanese), and good ones in Arabic, Russian, Hindi and Chinese.
   */
  web: { engine: "parallel", mode: "fast" },
  /** By model (`order`: providers to try first); one that isn't here, like Smart's, goes to the cheapest provider that's up. */
  models: {
    /**
     * `floor`: Google's half-price "flex" service first, then the normal one by
     * itself when flex is full. Same model, same accuracy on test scans. (GLM 5.3
     * Flash is cheaper still, but misread 3.5 times as many values on poor scans,
     * and its cheapest provider ignores pictures altogether.)
     */
    "google/gemini-3.5-flash-lite": { floor: true },
  } as Record<string, { order?: string[]; floor?: boolean }>,
} as const;

/**
 * Rough cost of one of each thing, in US dollars of OpenRouter credit, for the
 * "≈ N left" estimates (prices checked 2026-11-07, transcription 2026-12-11, research estimated 2026-12-20; cheapest providers first,
 * rounded up to stay on the safe side). Never sent to the app: it shows
 * counts and a percentage, not dollars.
 */
export const AI_ESTIMATES = {
  chats: 0.001, // a Fast (GLM 5.3 Flash) reply with ~20k tokens of sources
  // ~10 minutes: ~9,000 characters of HeyGen voice ($4/M) plus the script. English ones cost about
  // $0.02 on apps that use tts.english; lower this once most do.
  audioOverviews: 0.05,
  // The usual 5 pages from 15 sources: ~8 searches (~$0.0015 each), notes on each page, 6 sections.
  // Not measured yet; a 20-page paper from 40 sources works out at about $0.10.
  researchRuns: 0.04,
  // Whisper Large V3 Turbo: $0.012/hour on DeepInfra, tried first; Groq and Prime Intellect
  // ($0.04/hour) take over only when it's down. (5.11 and older still use Gemini, ~$0.065/hour.)
  transcriptionHours: 0.015,
  images: 0.01, // Recraft V4.1 Flash, $0.007
} as const;

/**
 * Rough prices in US dollars, on the high side (chat ones checked 2026-12-22), for what a request could
 * cost at most while it runs (aiSlots.ts). Never billed or shown. Add a model here when the config gets one.
 */
export const AI_PRICES = {
  /** Per million tokens read and written. */
  chatPerM: {
    "z-ai/glm-5.3-flash": { in: 0.1, out: 0.3 },
    "deepseek/deepseek-v4.1-flash-1214": { in: 0.1, out: 0.5 },
    "meta/muse-ember": { in: 0.1, out: 0.5 },
    "google/gemini-3.5-flash-lite": { in: 0.3, out: 2.5 },
  } as Record<string, { in: number; out: number }>,
  chatOther: { in: 0.3, out: 2.5 },
  search: 0.02,
  image: 0.01,
  speechPerMChars: 4,
  embeddingPerM: 0.02,
  transcriptionHour: 0.04,
} as const;

/** Monthly AI allowance per plan, in dollars of OpenRouter credit (pro = AI Tall, max = AI Latte). */
export const AI_MONTHLY: Record<string, number> = { pro: 4, max: 7 };
/** During a plan's (card-backed) Polar trial, whatever the plan. */
export const AI_TRIAL = 0.5;
/** What one AI top-up (POLAR_PRODUCT_AI_TOPUP, sold for $5) adds. Unused top-ups carry over while the plan lasts. */
export const AI_TOPUP_CREDIT = 3;
/** What the top-up sells for, in US dollars. Refund quotes value AI used at this rate (AI_TOPUP_PRICE / AI_TOPUP_CREDIT). */
export const AI_TOPUP_PRICE = 5;

/**
 * The slow start: for its first AI_RAMP_DAYS, an account's first paid plan
 * runs on AI_RAMP_SHARE of the month's allowance (never less than the trial
 * amount); the rest unlocks after. Someone who subscribes, spends a whole
 * month's AI and then asks for their money back can only take this much.
 */
export const AI_RAMP_SHARE = 0.25;
export const AI_RAMP_DAYS = 7;
/** Top-ups open this many days after the first paid plan started, at most AI_TOPUPS_PER_MONTH in one AI month (ai.ts cycles). */
export const AI_TOPUP_WAIT_DAYS = 7;
export const AI_TOPUPS_PER_MONTH = 2;
