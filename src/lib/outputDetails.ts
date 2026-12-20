/**
 * The Studio output details card (the "i" beside an output, shown with
 * Response details on): which model made it, the prompt, how long it took and
 * what it cost. Only what was recorded is shown; anything unknown or only
 * estimated says so ("NaN") instead of guessing.
 */
import { brewlmModelLabel } from "./brewlmAi";
import { PROVIDER_LABELS, TTS_PROVIDER_LABELS } from "./settings";
import type { Provider } from "./types";
import { fmtReplyCost, hasOutputDetails, type OutputStage, type OutputUsage } from "./usage";

/** What the card says about one value: the value, and an optional line on where it came from. */
export interface DetailValue {
  text: string;
  note?: string;
  /** The value is unknown (rendered as NaN). */
  unknown?: boolean;
}

export const UNKNOWN = "NaN";

const NOT_RECORDED = "This output was made before BrewLM recorded it.";

/** "BrewLM AI · Smart", "Anthropic · claude-sonnet-4-5". */
export function modelLabel(provider: Provider, model: string): string {
  const name = provider === "brewlm" ? brewlmModelLabel(model) : model;
  return `${PROVIDER_LABELS[provider] ?? provider} · ${name}`;
}

/** 950 ms → "0.95 s", 42 300 → "42 s", 125 000 → "2 min 5 s". */
export function fmtDuration(ms: number): string {
  if (ms < 1000) return `${(ms / 1000).toFixed(2)} s`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m} min ${s % 60} s` : `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}

export function detailsModels(u: OutputUsage): DetailValue {
  if (!hasOutputDetails(u)) return { text: UNKNOWN, unknown: true, note: NOT_RECORDED };
  if (!u.models!.length) return { text: UNKNOWN, unknown: true, note: "No model was recorded." };
  return {
    text: u.models!.map((m) => modelLabel(m.provider, m.model)).join("\n"),
    note: [
      // Outputs made on BrewLM AI before its host stopped being recorded still have one saved.
      u.servedBy?.length && u.models!.some((m) => m.provider === "openrouter") ? `Served by ${u.servedBy.join(", ")} through OpenRouter.` : "",
      u.partial ? "Revised from an output made before models were recorded: earlier ones aren't listed." : "",
    ]
      .filter(Boolean)
      .join(" ") || undefined,
  };
}

export function detailsDuration(u: OutputUsage): DetailValue {
  if (u.durationMs == null)
    return {
      text: UNKNOWN,
      unknown: true,
      note: u.partial ? "Revised from an output made before timing was recorded." : NOT_RECORDED,
    };
  const runs = u.runs ?? 1;
  const steps = u.stages?.length ? `${runs > 1 ? "Latest run: " : ""}${u.stages.map(fmtStage).join(" · ")}.` : "";
  return {
    text: fmtDuration(u.durationMs),
    note:
      [runs > 1 ? `Total of ${runs} runs: the first generation and ${runs - 1} revision${runs > 2 ? "s" : ""}.` : "", steps]
        .filter(Boolean)
        .join(" ") || undefined,
  };
}

/** "Sources 2 s", "Page: waiting 1 s, thinking 14 s, writing 2 min 5 s". */
export function fmtStage(s: OutputStage): string {
  if (s.ms != null) return `${s.label} ${fmtDuration(s.ms)}`;
  const parts = [
    s.waitMs ? `waiting ${fmtDuration(s.waitMs)}` : "",
    s.thinkMs ? `thinking ${fmtDuration(s.thinkMs)}` : "",
    s.writeMs ? `writing ${fmtDuration(s.writeMs)}` : "",
  ].filter(Boolean);
  return parts.length ? `${s.label}: ${parts.join(", ")}` : s.label;
}

/** Token counts, when every call that made the output reported them. */
export function detailsTokens(u: OutputUsage): DetailValue {
  if (u.calls === 0)
    return { text: UNKNOWN, unknown: true, note: "The model server didn't report token counts." };
  const parts = [`${u.input.toLocaleString("en-US")} in`, `${u.output.toLocaleString("en-US")} out`];
  if (u.cachedRead) parts.push(`${u.cachedRead.toLocaleString("en-US")} cache hit`);
  return { text: parts.join(" · ") };
}

const VOICE_FREE = new Set(["system", "local"]);

/**
 * What the output cost, only from amounts providers actually billed. A
 * provider that doesn't report a call's cost (Anthropic, OpenAI) or one only
 * priced from a list makes the total unknown: NaN, never an estimate.
 */
export function detailsCost(u: OutputUsage): DetailValue {
  if (!hasOutputDetails(u)) {
    // Older outputs: a cost with no estimate in it was billed in full.
    if (u.costUsd != null && !u.estimated) return { text: fmtReplyCost(u.costUsd), note: "Billed by the provider." };
    return { text: UNKNOWN, unknown: true, note: "No billed cost was recorded for this output." };
  }
  const voicePaid = u.voice && !VOICE_FREE.has(u.voice.provider) && u.voice.provider !== "brewlm";
  const voiceName = u.voice ? (TTS_PROVIDER_LABELS[u.voice.provider] ?? u.voice.provider) : "";
  if (u.unbilled?.length || u.billedUsd == null) {
    const who = (u.unbilled ?? []).map((p) => PROVIDER_LABELS[p] ?? p);
    return {
      text: UNKNOWN,
      unknown: true,
      note: [
        who.length
          ? `${who.join(" and ")} didn't report what ${who.length > 1 ? "their" : "its"} calls cost, and BrewLM doesn't guess.`
          : "Part of it was made before billed costs were recorded.",
        voicePaid ? `${voiceName} doesn't report what the voices cost either.` : "",
      ]
        .filter(Boolean)
        .join(" "),
    };
  }
  const onlyPlan = u.plan && (u.models ?? []).every((m) => m.provider === "brewlm");
  if (onlyPlan && !voicePaid) return { text: "Included in your plan", note: "BrewLM AI isn't billed per output." };
  if (voicePaid)
    return {
      text: UNKNOWN,
      unknown: true,
      note: `${voiceName} doesn't report what the voices cost.${
        onlyPlan ? " The writing was included in your plan." : ` The writing cost ${fmtReplyCost(u.billedUsd)}.`
      }`,
    };
  const allLocal = (u.models ?? []).length > 0 && (u.models ?? []).every((m) => m.provider === "local");
  const text = fmtReplyCost(u.billedUsd);
  return {
    text: u.plan ? `${text} + plan` : text,
    note: allLocal
      ? "Made on your own model server: nothing billed."
      : u.plan
        ? "Billed by the provider; the BrewLM AI calls were included in your plan."
        : "Billed by the provider.",
  };
}

/** What the card says when an output's details are missing in part or whole. */
export function detailsFootnote(u: OutputUsage): string {
  return hasOutputDetails(u)
    ? "Counts this output's own model calls. Indexing sources and the shared notebook summary are not included."
    : "This output was made before BrewLM recorded its model, prompt and time.";
}
