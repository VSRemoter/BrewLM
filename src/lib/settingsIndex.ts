/**
 * Settings search: one entry per setting, matched as you type in Settings.
 *
 * Each entry's `id` is the anchor on its row (`setting="…"` on a Row, SectionTitle
 * or StatusRow, `data-setting="…"` on anything else). settingsIndex.test.ts fails
 * when a row has no entry here, or an entry has no row.
 */
import type { SettingsSectionId } from "./settingsNav";

export const SECTION_LABELS: Record<SettingsSectionId, string> = {
  appearance: "Appearance",
  ai: "AI Model",
  local: "Local Models",
  studio: "Studio Defaults",
  audio: "Audio Voices",
  usage: "Usage & Cost",
  data: "Data & Storage",
  sync: "Sync",
  sharing: "Sharing",
  about: "About & Updates",
};

export interface SettingEntry {
  /** Anchor on the row: `setting="id"` / `data-setting="id"`. */
  id: string;
  section: SettingsSectionId;
  label: string;
  /** One short line of what it does. */
  help: string;
  /** Other words people might search for. */
  keywords?: string;
  /** The Disclosure (More options group) it sits in, opened to show it. */
  within?: string;
  /** Shown instead when this row is hidden right now (e.g. only with another option on). */
  fallback?: string;
  /** Only in the desktop app. */
  desktop?: boolean;
  /** Only while Studio Live is switched on. */
  live?: boolean;
}

export const SETTINGS_INDEX: SettingEntry[] = [
  // Appearance
  { id: "text-size", section: "appearance", label: "Text size", help: "Make everything in BrewLM bigger or smaller.", keywords: "zoom font size scale larger bigger smaller" },
  { id: "feel", section: "appearance", label: "Feel", help: "Corners, spacing, line spacing and reading width in one slider.", keywords: "compact roomy density" },
  { id: "match-system", section: "appearance", label: "Match system light and dark", help: "Switch between a light and a dark theme with your computer's appearance.", keywords: "dark mode light mode night automatic auto appearance" },
  { id: "look", section: "appearance", label: "Look", help: "A complete style in one pick: colors, fonts, corners, spacing and chat style.", keywords: "preset style save import share" },
  { id: "theme", section: "appearance", label: "Theme", help: "The app's colors, light or dark.", keywords: "dark mode light mode night colors colour scheme palette" },
  { id: "custom-colors", section: "appearance", label: "Custom colors", help: "Background, text and accent colors for the Custom theme.", keywords: "colour hex accent background", fallback: "theme" },
  { id: "font", section: "appearance", label: "Interface font", help: "The font for menus, buttons and lists.", keywords: "typeface fonts", within: "look.fonts" },
  { id: "reading-font", section: "appearance", label: "Reading font", help: "Chat replies, your messages and Studio reports.", keywords: "typeface fonts", within: "look.fonts" },
  { id: "code-font", section: "appearance", label: "Code font", help: "The font for code and model ids.", keywords: "typeface fonts monospace", within: "look.fonts" },
  { id: "corners", section: "appearance", label: "Corners", help: "How round buttons, cards and panels are.", keywords: "rounded radius shape", within: "look.shape" },
  { id: "density", section: "appearance", label: "Density", help: "How much room buttons, lists and panels get.", keywords: "compact spacing padding", within: "look.shape" },
  { id: "line-spacing", section: "appearance", label: "Line spacing", help: "Space between lines in the chat.", keywords: "leading", within: "look.shape" },
  { id: "reading-width", section: "appearance", label: "Reading width", help: "How wide the chat column gets.", keywords: "column", within: "look.shape" },
  { id: "chat-style", section: "appearance", label: "Chat style", help: "How your messages look.", keywords: "bubbles transcript messages", within: "look.chat" },
  { id: "chat-side", section: "appearance", label: "Message side", help: "Whether your messages sit on the left or the right.", keywords: "left right align bubbles", within: "look.chat", fallback: "chat-style" },
  { id: "code-blocks", section: "appearance", label: "Code blocks", help: "Theme follows your colors; the others stay the same in every theme.", keywords: "syntax highlighting code theme", within: "look.chat" },
  { id: "custom-css", section: "appearance", label: "Custom CSS", help: "Your own CSS on top of everything else, for tinkerers.", keywords: "stylesheet style", within: "look.css" },
  { id: "app-icon", section: "appearance", label: "App icon", help: "The icon BrewLM shows in your Dock or browser tab.", keywords: "dock logo" },
  { id: "high-contrast", section: "appearance", label: "High contrast", help: "Darker secondary text and stronger borders, in any theme.", keywords: "accessibility readability" },
  { id: "focus-rings", section: "appearance", label: "Strong focus rings", help: "A bold outline on whatever the keyboard is on.", keywords: "accessibility keyboard outline" },
  { id: "reduce-motion", section: "appearance", label: "Reduce motion", help: "No animations, even if your system allows them.", keywords: "accessibility animation animations" },
  { id: "smooth-scrolling", section: "appearance", label: "Smooth scrolling", help: "Glide instead of jump when scrolling.", keywords: "scroll" },
  { id: "animate-backgrounds", section: "appearance", label: "Animate backgrounds", help: "GIF and video chat backgrounds play on a loop.", keywords: "gif video wallpaper background motion" },
  { id: "response-details", section: "appearance", label: "Response details", help: "Token counts and cost under each AI reply and Studio output.", keywords: "tokens cost price /details" },
  { id: "open-reasoning", section: "appearance", label: "Open reasoning", help: "Show reasoning models' thinking open above each reply.", keywords: "thinking /thinking chain of thought" },
  { id: "chat-quotes", section: "appearance", label: "Show a quote on new chats", help: "An empty chat shows one of your quotes at random.", keywords: "quotes quotation /quote empty chat" },

  // AI Model
  { id: "ai-provider", section: "ai", label: "Provider", help: "Who runs the AI: BrewLM AI, OpenRouter, OpenAI, Anthropic or a local server.", keywords: "ai provider openai anthropic claude gpt openrouter ollama service" },
  { id: "ai-api-key", section: "ai", label: "API key", help: "Your key for the chosen AI provider.", keywords: "api key token secret openai anthropic openrouter", fallback: "ai-provider" },
  { id: "brewlm-ai", section: "ai", label: "BrewLM AI allowance", help: "How much of your monthly BrewLM AI allowance is left, and top-ups.", keywords: "quota limit credits usage top up subscription", fallback: "ai-provider" },
  { id: "brewlm-ai-model", section: "ai", label: "BrewLM AI model", help: "Fast, smart or best: which BrewLM AI model answers.", keywords: "tier quality speed", fallback: "ai-provider" },
  { id: "ai-model", section: "ai", label: "Model", help: "The model for chat and Studio, and your saved models.", keywords: "chat model gpt claude llm saved models" },
  { id: "context-window", section: "ai", label: "Context window", help: "How much text a local model can read at once.", keywords: "tokens local length", fallback: "ai-provider" },
  { id: "embedding-model", section: "ai", label: "Embedding model", help: "Finds the passages most related to your question.", keywords: "embeddings vector search retrieval local", fallback: "ai-provider" },
  { id: "embedding-server", section: "ai", label: "Embedding server", help: "A separate server for embeddings, such as Ollama.", keywords: "embeddings local ollama", fallback: "ai-provider" },
  { id: "temperature", section: "ai", label: "Custom temperature", help: "Sampling creativity for chat and Studio generations.", keywords: "creativity randomness", within: "ai-behavior" },
  { id: "temperature-value", section: "ai", label: "Creativity", help: "0 = precise and deterministic · 1 = creative and varied.", keywords: "temperature randomness", within: "ai-behavior", fallback: "temperature" },
  { id: "thinking-effort", section: "ai", label: "Thinking effort", help: "How long reasoning models think before answering.", keywords: "reasoning effort thinking", within: "ai-behavior" },
  { id: "output-limit", section: "ai", label: "Custom output limit", help: "Cap how long replies and Studio outputs can be.", keywords: "max tokens length", within: "ai-behavior" },
  { id: "output-limit-value", section: "ai", label: "Output limit", help: "The most tokens a reply can use.", keywords: "max tokens length", within: "ai-behavior", fallback: "output-limit" },
  { id: "look-deeper", section: "ai", label: "Look deeper in big notebooks", help: "Lets the AI search a big notebook again when the first passages aren't enough.", keywords: "agent search retrieval big notebooks", within: "ai-behavior" },
  { id: "study-items", section: "ai", label: "Make study items from chat", help: "Lets the AI make flashcards and quizzes when you ask in chat.", keywords: "flashcards quiz agent", within: "ai-behavior" },
  { id: "image-model", section: "ai", label: "Image model", help: "The model /image draws pictures with.", keywords: "/image pictures picture generation draw", within: "ai-jobs" },
  { id: "web-search", section: "ai", label: "Web search", help: "Finds pages for Deep Research, /search and /fetch.", keywords: "searxng brave tavily internet /search /fetch", within: "ai-jobs" },
  { id: "research-model", section: "ai", label: "Research model", help: "The model Deep Research and /search use.", keywords: "deep research /research /search", within: "ai-jobs" },
  { id: "transcription-model", section: "ai", label: "Transcription model", help: "Turns audio and video sources into text.", keywords: "whisper speech to text audio video transcribe mic microphone recording", within: "ai-jobs" },
  { id: "routing-priority", section: "ai", label: "Provider priority", help: "Pick OpenRouter providers by price, speed or latency.", keywords: "openrouter routing price speed cheapest fastest", within: "ai-routing", fallback: "ai-provider" },
  { id: "routing-no-training", section: "ai", label: "Don't let providers train on my data", help: "Skips providers that may store your prompts or use them for training.", keywords: "privacy openrouter training", within: "ai-routing", fallback: "ai-provider" },
  { id: "routing-zdr", section: "ai", label: "Zero data retention only", help: "Only providers that keep nothing once they've answered.", keywords: "privacy openrouter zdr retention", within: "ai-routing", fallback: "ai-provider" },
  { id: "routing-blocked", section: "ai", label: "Blocked providers", help: "OpenRouter providers never used, for any model.", keywords: "openrouter block ban", within: "ai-routing", fallback: "ai-provider" },
  { id: "routing-pins", section: "ai", label: "Pin providers for a model", help: "Pinned providers are tried first, in order, for that model.", keywords: "openrouter pin", within: "ai-routing", fallback: "ai-provider" },

  // Local Models
  { id: "local-find", section: "local", label: "Find servers", help: "Looks for Ollama, LM Studio, llama.cpp, Strata, vLLM and others on their usual ports.", keywords: "detect scan ollama lm studio strata vllm sglang koboldcpp jan", desktop: true },
  { id: "local-server", section: "local", label: "Local server", help: "Any app that serves an OpenAI-compatible API on your computer or network.", keywords: "ollama lm studio llama.cpp strata vllm sglang mlx hugging face offline", desktop: true },
  { id: "local-address", section: "local", label: "Server address", help: "Where your local AI server listens.", keywords: "url port localhost", desktop: true },
  { id: "local-api-key", section: "local", label: "Local server API key", help: "Optional. Only needed if your server asks for one.", keywords: "api key token", desktop: true },
  { id: "local-connection", section: "local", label: "Connection", help: "Test the connection and load your server's models.", keywords: "connect test", desktop: true },
  { id: "vision-runs-on", section: "local", label: "Image reading", help: "Where image sources are described and their text copied out.", keywords: "vision ocr pictures photos", desktop: true },
  { id: "vision-model", section: "local", label: "Vision model", help: "A model on your server that can see images.", keywords: "vision llava qwen gemma ocr", fallback: "vision-runs-on", desktop: true },
  { id: "vision-server", section: "local", label: "Vision server", help: "A separate server for the model that reads images.", keywords: "vision ocr image vllm llama.cpp", fallback: "vision-runs-on", desktop: true },
  { id: "transcribe-runs-on", section: "local", label: "Transcription", help: "Where audio and video sources are turned into text.", keywords: "whisper speech to text mic microphone recording", desktop: true },
  { id: "stt-engine", section: "local", label: "Transcription engine", help: "Built in Whisper, or a transcription server.", keywords: "whisper speech to text", fallback: "transcribe-runs-on", desktop: true },
  { id: "stt-builtin-model", section: "local", label: "Speech model", help: "The Whisper model BrewLM downloads and runs itself.", keywords: "whisper download speech to text", fallback: "transcribe-runs-on", desktop: true },
  { id: "stt-server", section: "local", label: "Transcription server", help: "Speaches, whisper.cpp's server or LocalAI.", keywords: "whisper speech to text", fallback: "transcribe-runs-on", desktop: true },
  { id: "stt-server-model", section: "local", label: "Local transcription model", help: "The model your transcription server uses.", keywords: "whisper speech to text", fallback: "transcribe-runs-on", desktop: true },
  { id: "pictures", section: "local", label: "Pictures (/image)", help: "Where /image draws pictures from what you type.", keywords: "image generation stable diffusion draw", desktop: true },
  { id: "image-server", section: "local", label: "Image server", help: "Forge, Automatic1111, SD.Next, Draw Things, ComfyUI or LocalAI.", keywords: "stable diffusion comfyui", fallback: "pictures", desktop: true },
  { id: "local-image-model", section: "local", label: "Local image model", help: "The checkpoint your image server draws with.", keywords: "stable diffusion checkpoint", fallback: "pictures", desktop: true },
  { id: "comfy-workflow", section: "local", label: "ComfyUI workflow", help: "Import a model's ComfyUI workflow for Flux, Qwen-Image and the like.", keywords: "comfyui flux", fallback: "pictures", desktop: true },
  { id: "job-status", section: "local", label: "Where each job runs", help: "Chat, finding passages, voices and web search: on this computer or in the cloud.", keywords: "status overview local cloud", desktop: true },

  // Studio Defaults
  { id: "flashcard-count", section: "studio", label: "Number of flashcards", help: "How many cards a new flashcard set starts with.", keywords: "flashcards cards /flashcards amount" },
  { id: "flashcard-difficulty", section: "studio", label: "Flashcard difficulty", help: "How hard new flashcards start out.", keywords: "flashcards cards level" },
  { id: "quiz-count", section: "studio", label: "Number of quiz questions", help: "How many questions a new quiz starts with.", keywords: "quiz questions /quiz amount" },
  { id: "quiz-difficulty", section: "studio", label: "Quiz difficulty", help: "How hard new quizzes start out.", keywords: "quiz level" },
  { id: "audio-mode", section: "studio", label: "Audio overview mode", help: "The starting mode for new audio overviews.", keywords: "podcast /audio" },
  { id: "audio-format", section: "studio", label: "Audio overview format", help: "The starting format for new audio overviews.", keywords: "podcast /audio" },
  { id: "audio-length", section: "studio", label: "Audio overview length", help: "How long new audio overviews are.", keywords: "podcast /audio duration" },
  { id: "report-type", section: "studio", label: "Default report type", help: "The report Studio makes unless you pick another.", keywords: "report briefing study guide" },

  // Audio Voices
  { id: "voice-provider", section: "audio", label: "Voice provider", help: "Who voices audio overviews: system voices, BrewLM AI, OpenAI, OpenRouter, ElevenLabs or local.", keywords: "tts text to speech voices podcast elevenlabs" },
  { id: "tts-key", section: "audio", label: "Voice API key", help: "The API key for your voice provider.", keywords: "api key tts elevenlabs openai openrouter", fallback: "voice-provider" },
  { id: "tts-model", section: "audio", label: "TTS model", help: "The speech model that reads the overview.", keywords: "text to speech voice model", fallback: "voice-provider" },
  { id: "voices", section: "audio", label: "Voices", help: "The Host and Co-Host voices.", keywords: "host co-host speaker", fallback: "voice-provider" },
  { id: "host-instructions", section: "audio", label: "How should the hosts sound?", help: "Tone, pacing, accent and emotion, sent to OpenAI as voice instructions.", keywords: "tone accent style voice instructions", fallback: "voice-provider" },
  { id: "local-voices-from", section: "audio", label: "Local voices from", help: "The built-in voice or a speech server.", keywords: "kokoro speech server offline", fallback: "voice-provider" },
  { id: "builtin-voice", section: "audio", label: "Built-in voice", help: "Kokoro, a small open voice model that runs inside BrewLM.", keywords: "kokoro offline download", fallback: "voice-provider" },
  { id: "speech-server", section: "audio", label: "Speech server", help: "A local server that makes the voices.", keywords: "tts server local offline", fallback: "voice-provider" },
  { id: "live-model", section: "audio", desktop: true, live: true, label: "Real-time voice model", help: "The model Studio → Live talks with: GPT-Live 1 through OpenRouter.", keywords: "live realtime real-time voice conversation talk gpt-live openrouter speech" },
  { id: "live-voice", section: "audio", desktop: true, live: true, label: "Live voice", help: "The voice Studio → Live speaks with.", keywords: "live realtime voice speaker marin cedar", fallback: "live-model" },

  // Usage & Cost
  { id: "usage", section: "usage", label: "Usage & Cost", help: "Tokens used and money spent over time, by model and feature. Export as CSV.", keywords: "tokens spend cost money price bill csv export" },

  // Data & Storage
  { id: "keep-recordings", section: "data", label: "Keep audio & video recordings", help: "Saves each recording as compressed audio so you can play it back.", keywords: "mic microphone record recording lecture audio video storage space" },
  { id: "keep-original-audio", section: "data", label: "Also keep the original audio", help: "Keeps each audio or video file exactly as you added it.", keywords: "mic microphone recording raw file storage space" },
  { id: "figure-reading", section: "data", label: "Describe figures and diagrams", help: "Describes pictures, diagrams and charts in slides, Word documents and PDFs.", keywords: "images charts pdf slides powerpoint word documents" },
  { id: "database", section: "data", label: "Database", help: "Where your library is stored on this computer.", keywords: "folder location path files storage data reveal", desktop: true },
  { id: "export-backup", section: "data", label: "Export backup", help: "A .zip of your notebooks and their media to archive or move.", keywords: "backup save zip download", desktop: true },
  { id: "import-backup", section: "data", label: "Import backup", help: "Replaces all current data with a backup file.", keywords: "restore backup upload", desktop: true },
  { id: "auto-empty-trash", section: "data", label: "Auto-empty Trash", help: "Permanently delete notebooks after they've been in the Trash this long.", keywords: "delete deleted bin storage cleanup" },
  { id: "factory-reset", section: "data", label: "Factory reset", help: "Erase every notebook, source, chat and setting on this machine.", keywords: "delete erase wipe reset everything" },
  { id: "largest-items", section: "data", label: "Largest items", help: "The sources and recordings taking the most space.", keywords: "storage space disk size big files delete" },


  // Sync
  { id: "sync-signin", section: "sync", label: "Sign in or sign up", help: "Use the same email on every device. New accounts get 14 days free. We'll email you a sign-in link.", keywords: "account login log in sign up register email another device" },
  { id: "sync-account", section: "sync", label: "Account and plan", help: "Your BrewLM account, plan and trial.", keywords: "subscription billing upgrade plus pro max plans" },
  { id: "sync-cancel", section: "sync", label: "Cancel plan", help: "Stop your plan renewing.", keywords: "cancel subscription unsubscribe refund money back stop billing end plan" },
  { id: "sync-storage", section: "sync", label: "Sync storage", help: "How much of your sync storage is used.", keywords: "space quota full" },
  { id: "sync-what", section: "sync", label: "What syncs", help: "Choose which notebooks' files sync when your library is bigger than your plan.", keywords: "choose pick notebooks files storage full space too big this device" },
  { id: "sync-setup", section: "sync", label: "Turn on sync", help: "Create a sync password; your library is encrypted with it.", keywords: "encryption password start" },
  { id: "sync-unlock", section: "sync", label: "Unlock sync", help: "Enter your sync password, recovery key or a code from another device.", keywords: "password recovery key forgot" },
  { id: "sync-status", section: "sync", label: "Sync status", help: "When your library last synced, and any problem.", keywords: "last synced error" },
  { id: "sync-add-device", section: "sync", label: "Add a device", help: "A one-time code for your new device, instead of your password.", keywords: "link device phone laptop qr" },
  { id: "sync-api-keys", section: "sync", label: "Sync API keys", help: "Your AI provider keys, encrypted, so other devices work without re-entering them.", keywords: "api key keys" },
  { id: "sync-new-notebooks", section: "sync", label: "Sync new notebooks", help: "Whether new notebooks sync or stay on this device.", keywords: "local only this device" },
  { id: "sync-password", section: "sync", label: "Sync password", help: "Change it on every device at once.", keywords: "change password encryption" },
  { id: "sync-recovery-key", section: "sync", label: "Recovery key", help: "Make a new recovery key; the old one stops working.", keywords: "lost forgot password" },
  { id: "sync-sign-out", section: "sync", label: "Sign out", help: "Stop syncing here. Your notebooks stay on this device.", keywords: "log out logout disconnect" },

  // Sharing
  { id: "shared-links", section: "sharing", label: "Shared links", help: "Read-only links to your notebooks: see, update or stop them.", keywords: "share link public publish" },

  // About & Updates
  { id: "version", section: "about", label: "Version", help: "Which version of BrewLM you're running.", keywords: "about release build" },
  { id: "check-updates", section: "about", label: "Check for updates on launch", help: "Look for a new version each time BrewLM opens.", keywords: "update upgrade automatic", desktop: true },
  { id: "update-status", section: "about", label: "Update status", help: "Check for a new version now and install it.", keywords: "update upgrade download install", desktop: true },
  { id: "tour", section: "about", label: "Take the tour", help: "A three-minute look around, with a sample notebook.", keywords: "help guide tutorial onboarding welcome introduction getting started learn how" },
  { id: "links", section: "about", label: "Links", help: "GitHub repository, releases, license and third-party notices.", keywords: "github source code license agpl open source credits download" },
];

export interface SettingHit {
  entry: SettingEntry;
  /** The help line to show, cut around the first match if it's long. */
  snippet: string;
  /** Query words, for bolding. */
  terms: string[];
}

/** Lowercase words of the query; "api key" stays two words that must both match. */
function termsOf(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^\p{L}\p{N}/.+-]+/u)
    .map((t) => t.replace(/^[.+-]+|[.+-]+$/g, ""))
    .filter(Boolean);
}

/** Whether `term` starts a word in `text` (so "mic" finds "microphone" but not "dynamic"). */
function startsWord(text: string, term: string): boolean {
  let i = text.indexOf(term);
  while (i >= 0) {
    if (i === 0 || !/[\p{L}\p{N}]/u.test(text[i - 1])) return true;
    i = text.indexOf(term, i + 1);
  }
  return false;
}

/** The help text, or a piece of it starting near the first matched word when that's far in. */
function snippetOf(help: string, terms: string[]): string {
  const lower = help.toLowerCase();
  const at = Math.min(...terms.map((t) => lower.indexOf(t)).filter((i) => i >= 0), Infinity);
  if (!Number.isFinite(at) || at < 70) return help;
  const start = help.lastIndexOf(" ", at - 25);
  return start > 0 ? `…${help.slice(start + 1)}` : help;
}

/**
 * Settings matching every word of the query, best first: a word in the label
 * counts most, then keywords, then the section name and help text.
 */
export function searchSettings(
  query: string,
  isAvailable: (e: SettingEntry) => boolean = () => true
): SettingHit[] {
  const terms = termsOf(query);
  if (!terms.length) return [];
  const hits: { hit: SettingHit; score: number; order: number }[] = [];
  SETTINGS_INDEX.forEach((entry, order) => {
    if (!isAvailable(entry)) return;
    const label = entry.label.toLowerCase();
    const keywords = (entry.keywords ?? "").toLowerCase();
    const section = SECTION_LABELS[entry.section].toLowerCase();
    const help = entry.help.toLowerCase();
    let score = 0;
    for (const t of terms) {
      const s = startsWord(label, t) ? 4 : startsWord(keywords, t) ? 3 : startsWord(section, t) ? 2 : startsWord(help, t) ? 1 : 0;
      if (!s) return;
      score += s;
    }
    if (label === query.trim().toLowerCase()) score += 5;
    hits.push({ hit: { entry, snippet: snippetOf(entry.help, terms), terms }, score, order });
  });
  return hits.sort((a, b) => b.score - a.score || a.order - b.order).map((h) => h.hit);
}

/** Split text into plain and matched pieces, matching query words at the start of words. */
export function markMatches(text: string, terms: string[]): { text: string; hit: boolean }[] {
  if (!terms.length) return [{ text, hit: false }];
  const escaped = [...terms].sort((a, b) => b.length - a.length).map((t) => t.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&"));
  const re = new RegExp(`(?<![\\p{L}\\p{N}])(${escaped.join("|")})`, "giu");
  const out: { text: string; hit: boolean }[] = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    const i = m.index ?? 0;
    if (i > last) out.push({ text: text.slice(last, i), hit: false });
    out.push({ text: m[0], hit: true });
    last = i + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last), hit: false });
  return out;
}

// Revealing a setting: open the Disclosure it sits in, scroll to it, highlight it.

const opened = new Set<string>();
const OPEN_EVENT = "brewlm:settings-open-group";

/** Open a Disclosure by id, whether it's on screen yet or mounts later (Disclosure reads takeOpenGroup). */
export function openSettingsGroup(id: string): void {
  opened.add(id);
  window.dispatchEvent(new CustomEvent(OPEN_EVENT, { detail: id }));
}

/** True once if this Disclosure was asked to open before it mounted. */
export function takeOpenGroup(id: string): boolean {
  return opened.delete(id);
}

/** Listen for openSettingsGroup; returns the unsubscribe. */
export function onOpenSettingsGroup(fn: (id: string) => void): () => void {
  const handler = (e: Event) => fn((e as CustomEvent<string>).detail);
  window.addEventListener(OPEN_EVENT, handler);
  return () => window.removeEventListener(OPEN_EVENT, handler);
}

export const entryById = (id: string): SettingEntry | undefined => SETTINGS_INDEX.find((e) => e.id === id);
