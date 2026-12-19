import type { OpenRouterRouting } from "./routing";
import type { Look, LookPrefs } from "./look";
import type { ChatQuote } from "./quotes";

export interface Notebook {
  id: string;
  title: string;
  description: string;
  /** SQLite boolean: 1 = pinned to the top of the homepage. */
  starred: number;
  /** Data-URL banner image for the homepage grid card ("" = none). Not shown in list view. */
  cover: string;
  /** Data-URL image behind the chat area ("" = none). */
  chat_bg: string;
  /** Readability overlay over chat_bg: 0–80 (percent of dark scrim). */
  chat_bg_dim: number;
  /** Color id from notebookColors.ts: the homepage card's strip and the notebook's accent ("" = none). */
  color: string;
  /** Folder this notebook lives in ("" = homepage root). */
  folder_id: string;
  /** 0 = live; otherwise the timestamp it was sent to the homepage Trash. */
  trashed_at: number;
  /** SQLite boolean: 1 = chat answers grounded in sources (default); 0 = free-form. */
  grounded: number;
  /** SQLite boolean: 1 = the constitution shapes replies (default); 0 = kept but ignored (/constitution off). */
  constitution_on: number;
  /** Opened from someone's shared link (read-only): the link's id; "" for your own notebooks. */
  share_id?: string;
  /** That link's key (base64url), to fetch its updates. */
  share_key?: string;
  /** The link's version this copy shows. */
  share_version?: number;
  /** The name the owner chose to show, if any. */
  shared_by?: string;
  created_at: number;
  updated_at: number;
}

/** Homepage folder grouping notebooks. */
export interface Folder {
  id: string;
  name: string;
  description: string;
  /** Data-URL banner image for the homepage grid card ("" = none). Not shown in list view. */
  cover: string;
  created_at: number;
}

export type SourceType = "context" | "pdf" | "text" | "link" | "image" | "audio" | "file";

export interface Source {
  id: string;
  notebook_id: string;
  type: SourceType;
  title: string;
  content: string;
  mime: string | null;
  /** Model-readable text for image/audio sources (description / transcript); "" otherwise. */
  text: string;
  /** 1 = pinned to the top of the sources list (below the constitution). */
  pinned: number;
  created_at: number;
  /**
   * In memory only: a copy holding just part of the source (a page or time
   * range, sourceRange.ts). Never indexed or saved.
   */
  scoped?: boolean;
}

/** One retrievable slice of a source (see rag.ts). Embedding is a JSON number[]. */
export interface SourceChunk {
  id: string;
  source_id: string;
  notebook_id: string;
  seq: number;
  /** PDF page the chunk came from, when known. */
  page: number | null;
  text: string;
  /** JSON-serialized embedding vector; "" when indexed with the BM25 fallback. */
  embedding: string;
}

export interface ChatMessage {
  id: string;
  notebook_id: string;
  chat_id: string | null;
  role: "user" | "assistant";
  content: string;
  /** @-mentions picked from the menu, as MentionRef JSON ("" or absent = none; see mentions.ts). */
  mentions?: string;
  created_at: number;
}

/** A saved conversation thread within a notebook. */
export interface Chat {
  id: string;
  notebook_id: string;
  title: string;
  created_at: number;
  updated_at: number;
  /** 1 = pinned to the top of Recent chats. */
  pinned: number;
}

/**
 * "drawing" is the user's own Excalidraw sketch — never sent to the AI.
 * "interactive" is an AI-written HTML page (animation, simulation or game),
 * shown in a sandboxed iframe.
 * "document" is a file the AI wrote: Word, PDF, PowerPoint, Excel or Markdown
 * (DocumentData JSON; the file is built on download, see document.ts).
 */
export type ArtifactKind =
  | "flashcards"
  | "quiz"
  | "mindmap"
  | "notes"
  | "report"
  | "audio"
  | "research"
  | "drawing"
  | "interactive"
  | "document";

export interface Artifact {
  id: string;
  notebook_id: string;
  kind: ArtifactKind;
  title: string;
  data: string;
  /** 1 = pinned to the top of the Studio list. */
  pinned: number;
  /** What it cost to make (OutputUsage JSON); null for older outputs and drawings. */
  usage?: string | null;
  created_at: number;
}

/**
 * "brewlm" = BrewLM AI, included with the AI Tall and AI Latte plans (brewlmAi.ts).
 * "local" = any OpenAI-compatible server the user runs (Ollama, LM Studio, llama.cpp…).
 */
export type Provider = "brewlm" | "openrouter" | "openai" | "anthropic" | "local";

/**
 * Where a job such as image reading or transcription runs. "auto" follows the
 * chat provider; with a local chat model that means this computer only.
 */
export type RunsOn = "auto" | Provider;

/** How transcription runs on this computer: whisper.cpp built into the app, or a transcription server. */
export type LocalSttEngine = "builtin" | "server";

/** Local voices: the built-in Kokoro voice, or a speech server the user runs. */
export type LocalTtsEngine = "builtin" | "server";

/** The built-in speech model: Whisper base, or large-v3 turbo. */
export type BuiltinWhisperModel = "fast" | "accurate";

/** Where /image draws: "auto" = BrewLM AI or OpenRouter as before, or this computer with a local chat model. */
export type ImageRunsOn = "auto" | "local" | "openrouter";

/** Which API a local image server speaks: Automatic1111-style (Forge, SD.Next, Draw Things), OpenAI-style (LocalAI), or ComfyUI's workflows. */
export type LocalImageApi = "a1111" | "openai" | "comfyui";

/**
 * Where web search runs for research, /search and /fetch. "auto" = the cloud
 * provider's own search; the others work with any chat provider, local too.
 */
export type SearchService = "auto" | "searxng" | "brave" | "tavily";

/**
 * How hard reasoning models think. "auto" = each model's default (nothing is
 * sent). "off" is offered for local models only; cloud requests treat it as auto.
 */
export type Thinking = "auto" | "off" | "low" | "medium" | "high";

/** Where Audio overviews get their voices from. */
/** "local" = a speech server the user runs (Kokoro-FastAPI, Speaches, LocalAI…) via /audio/speech. */
export type TtsProvider = "system" | "brewlm" | "openai" | "openrouter" | "elevenlabs" | "local";

/* Studio tool option vocabularies (canonical home; studio.ts re-exports them). */
export type Amount = "compact" | "default" | "more";
export type Difficulty = "easy" | "medium" | "hard";
export type AudioFormat = "deep-dive" | "brief" | "debate" | "critique";
export type AudioLength = "short" | "standard" | "long";
/** Conversation = two hosts (Host & Co-Host); Solo = a single narrator (the Host). Stored ids: Alex = Host, Sam = Co-Host. */
export type AudioMode = "conversation" | "solo";
export type ReportType = "study-guide" | "briefing-doc" | "analysis" | "custom";

export interface Settings {
  provider: Provider;
  openrouterKey: string;
  openaiKey: string;
  anthropicKey: string;
  /** Local server base URL including /v1, e.g. http://localhost:11434/v1 ("" = not set up). */
  localBaseUrl: string;
  /** Optional bearer token for local servers that require one. */
  localKey: string;
  /** Embedding model on the local server ("" = keyword search only, nothing leaves the machine). */
  localEmbedModel: string;
  /** A separate server for embeddings, for chat engines without them (Strata…); "" = the chat server. */
  localEmbedBaseUrl: string;
  /** Optional bearer token for that embedding server. */
  localEmbedKey: string;
  /** The local model's context window in tokens (0 = Automatic: what the server reports); sizes how much source text is sent. */
  localContext: number;
  /** Model on the local server that reads images ("" = none picked). */
  localVisionModel: string;
  /** A separate server for image reading, for chat servers that hold one model at a time (vLLM, llama.cpp…); "" = the chat server. */
  localVisionBaseUrl: string;
  /** Optional bearer token for that server. */
  localVisionKey: string;
  /** Where image sources are read (described and OCR'd). */
  visionRunsOn: RunsOn;
  /** Where audio and video sources are transcribed. */
  transcribeRunsOn: RunsOn;
  /** Built-in whisper.cpp or a transcription server, when transcription runs on this computer. */
  localSttEngine: LocalSttEngine;
  /** Which built-in speech model to use (downloaded in Settings → Local Models). */
  builtinWhisperModel: BuiltinWhisperModel;
  /** Local transcription server base URL including /v1 ("" = not set up). */
  localSttBaseUrl: string;
  /** Optional bearer token for the local transcription server. */
  localSttKey: string;
  /** Speech-to-text model on that server ("" = whisper-1, which most servers map to their default). */
  localSttModel: string;
  model: string;
  theme: string;
  /** UI font id from fonts.ts ("system" follows the theme's default stack). */
  font: string;
  /** The Custom theme's background and text picks, "#rrggbb" each. */
  customBg: string;
  customText: string;
  /** The Custom theme's accent, "#rrggbb"; "" = the same as the text. */
  customAccent: string;
  /** Text-to-speech for studio audio. Independent of the chat provider. */
  ttsProvider: TtsProvider;
  /** Dedicated TTS key for OpenAI; falls back to openaiKey when empty. */
  openaiTtsKey: string;
  /** Dedicated TTS key for OpenRouter; falls back to openrouterKey when empty. */
  openrouterTtsKey: string;
  elevenlabsKey: string;
  /** Local speech server base URL including /v1 ("" = not set up). */
  localTtsBaseUrl: string;
  /** The built-in voice or a speech server, when the voices are Local. */
  localTtsEngine: LocalTtsEngine;
  /** Optional bearer token for the local speech server. */
  localTtsKey: string;
  /** Empty → provider default. */
  ttsModel: string;
  ttsVoiceAlex: string;
  ttsVoiceSam: string;
  /** Direction for how the hosts should sound (tone, pace, accent…). OpenAI TTS only. */
  ttsInstructions: string;
  /** Studio Live: OpenRouter's real-time voice model (live.ts). */
  liveModel: string;
  /** Studio Live: the voice it speaks with. */
  liveVoice: string;
  /** Sampling temperature; null = provider default (the param is never sent). */
  temperature: number | null;
  /** Reasoning effort for models that think before answering. */
  thinking: Thinking;
  /** Output ceiling in tokens; null = automatic (sized to the model). */
  maxOutput: number | null;
  /** OpenRouter Image API model used by /image (separate from the chat model). */
  imageModel: string;
  /** Where /image draws (Settings → Local Models → Pictures). */
  imageRunsOn: ImageRunsOn;
  /** Local image server address ("" = not set up). */
  localImageBaseUrl: string;
  localImageKey: string;
  /** Model or checkpoint on that server ("" = whatever it has loaded). */
  localImageModel: string;
  /** The API it was found to speak; "" = not checked yet (found on first use). */
  localImageApi: LocalImageApi | "";
  /** ComfyUI: the user's workflow in API format ("" = the built-in checkpoint workflow). */
  localImageWorkflow: string;
  /** Web search service (Settings → AI Model → Web search). */
  searchService: SearchService;
  /** Self-hosted SearXNG address, e.g. http://localhost:8888 ("" = not set up). */
  searxngUrl: string;
  braveKey: string;
  tavilyKey: string;
  /** Model for /research and /search, per chat provider; missing or "" = the main model. */
  researchModels: Partial<Record<Provider, string>>;
  /** Speech-to-text model for audio/video sources, per provider (OpenAI, OpenRouter); missing or "" = automatic. */
  transcribeModels: Partial<Record<Provider, string>>;
  /** OpenRouter provider routing: priority, privacy filters, blocked providers and per-model pins. */
  openrouterRouting: OpenRouterRouting;
  /* Studio defaults — seed the customize modals and slash commands. */
  defFlashcardsAmount: Amount;
  defFlashcardsDifficulty: Difficulty;
  defQuizAmount: Amount;
  defQuizDifficulty: Difficulty;
  defAudioMode: AudioMode;
  defAudioFormat: AudioFormat;
  defAudioLength: AudioLength;
  defReportType: ReportType;
  /** Days a notebook sits in Trash before startup purge; 0 = never auto-delete. */
  trashRetentionDays: number;
  /** Check GitHub Releases for a newer version on launch. */
  updateCheckOnLaunch: boolean;
  /** Keep a compressed copy of added audio/video for playback; off = transcript only. */
  keepRecordings: boolean;
  /**
   * Also keep each recording exactly as recorded or added (higher quality,
   * any format), on this device only: never synced. Off = only the
   * compressed speech copy.
   */
  keepOriginalAudio: boolean;
  /**
   * Which documents get their figures and diagrams described by the image
   * reader when added: slide decks and Word documents (the default), also
   * every PDF including books, or none. Scanned pages are always read.
   */
  figureReading: "slides" | "all" | "off";
  /** Ease mouse-wheel scrolling instead of WebKit's hard per-notch jumps. */
  smoothScroll: boolean;
  /** Token counts + cost under each AI reply (/details toggles). */
  showDetails: boolean;
  /** Each reply's reasoning starts open above it, not folded (/thinking show|hide). */
  showReasoning: boolean;
  /** Look deeper: in notebooks too big to send whole, chat may search and read more of the sources before answering (agent.ts). */
  agentTools: boolean;
  /** Chat may set up one flashcard deck, quiz, mind map, report or document per message, made only after the user approves it (agent.ts). */
  agentStudio: boolean;
  /** GIF and video chat backgrounds play; off, they hold their first frame. Per device (sync.ts LOCAL_SETTINGS). */
  animateBackgrounds: boolean;
  /** Look-and-feel beyond theme and font: shape, density, chat style, accessibility… (look.ts). */
  look: LookPrefs;
  /** Looks the user saved or imported (look.ts). */
  myLooks: Look[];
  /** App icon variant id (appIcon.ts). Per device (sync.ts LOCAL_SETTINGS). */
  appIcon: string;
  /** Quotes a new, empty chat picks from (quotes.ts); the built-in list until edited. */
  chatQuotes: ChatQuote[];
  /** A new, empty chat shows one of chatQuotes; off, just the BrewLM mark. */
  showChatQuotes: boolean;
}

export interface Flashcard {
  front: string;
  back: string;
  /** Where it comes from ("Robbins.pdf p. 412"), when the model said. */
  source?: string;
}

export interface QuizQuestion {
  question: string;
  options: string[];
  answerIndex: number;
  explanation?: string;
  source?: string;
}
