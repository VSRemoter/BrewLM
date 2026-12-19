/**
 * Studio Live's model and voice choices (Settings → Audio → Live), apart from
 * live.ts so settings.ts can check saved values without loading the session code.
 */

/** Real-time voice models Live can talk to (OpenRouter's realtime alpha). */
export const LIVE_MODELS: { id: string; label: string; perMinute: number }[] = [
  { id: "openai/gpt-live-1", label: "GPT-Live 1", perMinute: 0.05 },
];

export const DEFAULT_LIVE_MODEL = LIVE_MODELS[0].id;

/** GPT-Live's built-in voices (OpenAI's session.start schema). */
export const LIVE_VOICES = [
  "marin", "cedar", "alloy", "ash", "ballad", "beacon", "bossa", "brise", "calandria", "cinder",
  "compas", "coral", "delta", "destello", "echo", "flitz", "gleam", "halo", "harema", "hornero",
  "juni", "luciernaga", "meridian", "nira", "noeul", "nuri", "pearl", "quartz", "ripple", "sage",
  "shida", "shimmer", "sillage", "stone", "tempo", "verse", "vesper", "willow",
];

export const DEFAULT_LIVE_VOICE = "marin";

/** "marin" → "Marin". */
export function liveVoiceLabel(v: string): string {
  return v.charAt(0).toUpperCase() + v.slice(1);
}

/** OpenRouter's price a minute for `model`, when known. */
export function livePerMinute(model: string): number | null {
  return LIVE_MODELS.find((m) => m.id === model)?.perMinute ?? null;
}
