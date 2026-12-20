import { platform } from "../platform";
import { effectiveContext, ensureServerContext, loadLocalServer, localHeaders, replyCap } from "./local";
import { modelLimits, STANDARD_EFFORTS, type ModelLimits } from "./modelLimits";
import { cheapestPrefs, noteServedBy, openRouterPrefs, routingError } from "./routing";
import { openRouterApi, speaksOpenRouter } from "./brewlmAi";
import type { Provider, Thinking } from "./types";

export interface LlmMessage {
  /** "tool" carries one tool's result back to the model (agent.ts). */
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /** assistant: the tools the model asked to run in this message. */
  toolCalls?: ToolCall[];
  /** tool: the call this result answers. */
  toolCallId?: string;
  /**
   * assistant: provider blocks that must go back unchanged with its tool calls
   * (Anthropic's signed thinking blocks, OpenRouter's reasoning_details), or
   * the provider refuses the follow-up request.
   */
  replay?: unknown[];
  /**
   * system: also end a cache breakpoint here (explicit-cache providers). The
   * first system message always gets one; chat marks the end of its excerpts,
   * which only grow during a conversation, so the next turn re-reads them.
   */
  cacheBreak?: boolean;
}

/** A tool the model may call: a name, what it does, and its arguments as JSON Schema. */
export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** One call the model asked for. `arguments` is the raw JSON text it wrote (may be malformed). */
export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

/** Token accounting for one completion, when the provider reports it. */
export interface StreamUsage {
  input?: number;
  output?: number;
  /** Input tokens served from the provider's prompt cache (~90% cheaper). */
  cachedRead?: number;
  /** Input tokens written into the provider's prompt cache. */
  cachedWrite?: number;
  /** Real billed cost in USD, when the provider reports it (OpenRouter). */
  costUsd?: number;
  /** The provider OpenRouter routed the request to (e.g. "DeepInfra"). */
  servedBy?: string;
}

export interface StreamOptions {
  provider: Provider;
  apiKey: string;
  model: string;
  messages: LlmMessage[];
  /** Hard cap for deliberately short replies. Omit it: replies are sized to the model. */
  maxTokens?: number;
  jsonMode?: boolean;
  /** Sampling temperature (0–1). Undefined = provider default: never sent. */
  temperature?: number;
  /** Settings → Thinking effort. "auto" or undefined = the model's default: never sent. */
  thinking?: Thinking;
  /**
   * Most tokens to spend thinking, for steps where long thinking buys nothing
   * (the planning is done) and can eat the whole output allowance. OpenRouter
   * takes it as `reasoning.max_tokens` (and maps it for effort-only models);
   * OpenAI, Anthropic and local servers get "low" effort instead (a cap no
   * larger than what Low maps to on OpenRouter). Has no effect when thinking is Off.
   */
  thinkingBudget?: number;
  /** OpenRouter: the cheapest provider the user's routing rules allow, for long jobs where speed matters less. */
  cheapest?: boolean;
  /** Settings → Max output, in tokens. null or undefined = automatic. */
  maxOutput?: number | null;
  /** Abort mid-request to cancel generation; fetch + stream stop promptly. */
  signal?: AbortSignal;
  /** Called once the stream ends with provider-reported token usage (if any). */
  onUsage?: (usage: StreamUsage) => void;
  /**
   * Called as the model's reasoning streams in, with all of it so far ("" =
   * start over, after a retry). Reasoning is never part of the yielded text.
   */
  onReasoning?: (reasoning: string) => void;
  /**
   * Called when what was yielded so far turned out to be reasoning, not the
   * answer: drop it from what's shown. Only local servers that don't separate
   * a model's reasoning do this, on the first reply from such a model.
   */
  onDiscard?: () => void;
  /**
   * Groups requests that share a prompt prefix (the notebook id), so providers
   * that route between servers send them to the same one and its cache:
   * OpenRouter's `session_id`, OpenAI's `prompt_cache_key`.
   */
  cacheKey?: string;
  /**
   * Multi-turn chat: also cache the conversation up to the newest message, so
   * the next turn re-reads the whole history from cache, not just the system
   * prompt. Off for one-off requests (Studio), where it would only add the
   * cache-write surcharge on text that is never read again.
   */
  cacheHistory?: boolean;
  /** Tools the model may call (agent.ts). Omit for a plain reply. */
  tools?: ToolSpec[];
  /** "none": the tools stay defined (earlier calls need them) but the model must answer now. */
  toolChoice?: "auto" | "none";
  /**
   * Called once the stream ends when the model asked for tools, with its calls
   * and the provider blocks to send back with them. Only called when `tools` was sent.
   */
  onToolCalls?: (calls: ToolCall[], replay: unknown[]) => void;
  /**
   * Called when the reply was cut off at the output limit after writing text
   * (finish_reason "length" / stop_reason "max_tokens"), so a caller can ask
   * for the rest (document.ts writeInParts). Not called for complete replies.
   */
  onCutOff?: () => void;
}

/**
 * Prompt caching follows the message layout callers send. Leading system
 * messages are the prompt's prefix, in order: the FIRST is the stable part
 * (rules, sources) and gets the cache breakpoint; any later ones hold what
 * changes between messages (@-mentions), after the breakpoint so they never
 * invalidate it. Providers without explicit caching see them joined into one
 * system message, byte-identical to sending a single one.
 */
function leadingSystem(messages: LlmMessage[]): { system: SystemPart[]; rest: LlmMessage[] } {
  let i = 0;
  while (i < messages.length && messages[i].role === "system") i++;
  return {
    system: systemParts(messages.slice(0, i)),
    rest: messages.slice(i),
  };
}

/** One system message's text, and whether a cache breakpoint ends it. */
interface SystemPart {
  text: string;
  cacheBreak?: boolean;
}

const systemParts = (messages: LlmMessage[]): SystemPart[] =>
  messages.filter((m) => m.role === "system" && m.content.length > 0).map((m) => ({ text: m.content, cacheBreak: m.cacheBreak }));

/** The system prompt as one string, for providers that cache prefixes on their own. */
const joinedSystem = (system: SystemPart[]) => system.map((p) => p.text).join("\n\n");

const EPHEMERAL = { type: "ephemeral" } as const;

/** Most breakpoints a system prompt gets (Anthropic allows four in all; the newest message may take one). */
const MAX_SYSTEM_BREAKPOINTS = 3;

/** Text blocks for a system prompt: a breakpoint on the stable first one, and on any part marked for one. */
function cachedSystemBlocks(system: SystemPart[]) {
  let left = MAX_SYSTEM_BREAKPOINTS;
  return system.map((p, i) =>
    (i === 0 || p.cacheBreak) && left-- > 0 ? { type: "text", text: p.text, cache_control: EPHEMERAL } : { type: "text", text: p.text }
  );
}

/** A message with only text: no tool calls, not a tool's result. */
const plainMessage = (m: LlmMessage) => m.role !== "tool" && !m.toolCalls?.length;

/** One message in OpenAI's chat format (OpenAI, OpenRouter, BrewLM AI, local servers). */
function openAIMessage(m: LlmMessage): Record<string, unknown> {
  if (m.role === "tool") return { role: "tool", tool_call_id: m.toolCallId, content: m.content };
  if (m.role === "assistant" && m.toolCalls?.length) {
    return {
      role: "assistant",
      content: m.content || null,
      tool_calls: m.toolCalls.map((c) => ({
        id: c.id,
        type: "function",
        function: { name: c.name, arguments: c.arguments || "{}" },
      })),
      ...(m.replay?.length ? { reasoning_details: m.replay } : {}),
    };
  }
  return { role: m.role, content: m.content };
}

/** The conversation (OpenAI format), with a breakpoint on the newest message when `cacheHistory` asks for one. */
function cachedTurns(rest: LlmMessage[], cacheHistory: boolean | undefined) {
  return rest.map((m, i) => {
    if (!cacheHistory || i !== rest.length - 1 || !m.content) return openAIMessage(m);
    // Mid-agent-loop the newest message is a tool's result: caching up to it
    // lets the next round re-read the excerpts and earlier results at ~10%.
    if (m.role === "tool") {
      return { role: "tool", tool_call_id: m.toolCallId, content: [{ type: "text", text: m.content, cache_control: EPHEMERAL }] };
    }
    return plainMessage(m)
      ? { role: m.role, content: [{ type: "text", text: m.content, cache_control: EPHEMERAL }] }
      : openAIMessage(m);
  });
}

/** A tool call's arguments as an object; malformed JSON becomes {} (the tool then reports what's missing). */
export function parseToolArgs(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

type AnthropicTurn = { role: "user" | "assistant"; content: string | Record<string, unknown>[] };

/**
 * The conversation in Anthropic's format: tool calls become tool_use blocks
 * (after the thinking blocks they came with, which Anthropic requires back),
 * and results that follow one another share one user message.
 */
function anthropicTurns(rest: LlmMessage[], cacheHistory: boolean | undefined): AnthropicTurn[] {
  const out: AnthropicTurn[] = [];
  for (const m of rest) {
    if (m.role === "tool") {
      const block = { type: "tool_result", tool_use_id: m.toolCallId, content: m.content };
      const prev = out[out.length - 1];
      if (prev?.role === "user" && Array.isArray(prev.content) && prev.content.every((b) => b.type === "tool_result")) {
        prev.content.push(block);
      } else {
        out.push({ role: "user", content: [block] });
      }
      continue;
    }
    if (m.role === "assistant" && m.toolCalls?.length) {
      out.push({
        role: "assistant",
        content: [
          ...((m.replay ?? []) as Record<string, unknown>[]),
          ...(m.content.trim() ? [{ type: "text", text: m.content }] : []),
          ...m.toolCalls.map((c) => ({ type: "tool_use", id: c.id, name: c.name, input: parseToolArgs(c.arguments) })),
        ],
      });
      continue;
    }
    out.push({ role: m.role === "assistant" ? "assistant" : "user", content: m.content });
  }
  const last = out[out.length - 1];
  if (cacheHistory && last && typeof last.content === "string" && last.content) {
    last.content = [{ type: "text", text: last.content, cache_control: EPHEMERAL }];
  } else if (cacheHistory && last && Array.isArray(last.content) && last.content.length > 0) {
    // Mid-agent-loop: the newest tool result carries the breakpoint.
    const i = last.content.length - 1;
    last.content[i] = { ...last.content[i], cache_control: EPHEMERAL };
  }
  return out;
}

/**
 * Reasoning-model families (o1/o3/o4, gpt-5) reject sampling params and
 * `max_tokens` — the settings UI uses supportsTemperature() to hint, and
 * request builders use isReasoningModel() to send max_completion_tokens.
 */
function isReasoningModel(model: string): boolean {
  return /^(openai\/)?(o1|o3|o4|gpt-5)/i.test(model.trim());
}

/** A Claude model, on Anthropic ("claude-…") or OpenRouter ("anthropic/claude-…"). */
function isClaude(model: string): boolean {
  return /^(anthropic\/)?claude-/i.test(model.trim());
}

/**
 * Claude models that take a custom temperature: Claude 2 and 3, and Claude 4
 * up to 4.6. Later ones reject it (or take only the default), so any model
 * not listed, including ones released later, is sent none.
 */
function claudeTakesTemperature(model: string): boolean {
  const id = model.trim().replace(/^anthropic\//i, "");
  return /^claude-(?:(?:2|3|instant)[-.]|(?:opus|sonnet|haiku)-4(?:[-.][0-6])?(?:-\d{8})?(?:$|[@:[]))/i.test(id);
}

/** Reasoning-model families and newer Claude models reject sampling params like temperature. */
export function supportsTemperature(model: string): boolean {
  return !isReasoningModel(model) && (!isClaude(model) || claudeTakesTemperature(model));
}

/**
 * The temperature to send, or undefined to leave the model's default. A Claude
 * model that's thinking takes none either.
 */
function temperatureFor(opts: StreamOptions, limits: ModelLimits | null, effort: string | undefined): number | undefined {
  if (opts.temperature == null || !supportsTemperature(opts.model) || limits?.temperature === false) return undefined;
  if (effort && isClaude(opts.model)) return undefined;
  return opts.temperature;
}

/** True when an error came from an intentional AbortController cancel. */
export function isAbortError(e: unknown): boolean {
  return (
    e instanceof Error &&
    (e.name === "AbortError" || e.message === "The operation was aborted.")
  );
}

/**
 * Streams a chat completion, yielding text deltas.
 * Cloud providers are called directly from the webview — each allows
 * browser-direct access (Anthropic requires the dangerous-direct-browser-access header).
 * Local servers go through the Rust backend instead (no CORS setup needed).
 */
export async function* streamChat(opts: StreamOptions): AsyncGenerator<string> {
  if (opts.provider !== "local" && !opts.model.trim())
    throw new Error("Pick a model in Settings → AI Model, or type one with /model.");
  if (opts.provider === "anthropic") {
    yield* streamAnthropic(opts);
  } else {
    yield* streamOpenAICompatible(opts);
  }
}

/**
 * Output ceiling when Max output is automatic, lowered to what the model
 * allows. Reasoning models spend part of it thinking, so it's generous. It's a
 * cap, not a cost: only the tokens actually written are billed.
 */
export const AUTO_OUTPUT_TOKENS = 32_000;
/** Anthropic needs a cap even when the model's limits can't be looked up; every current Claude model allows this. */
const FALLBACK_ANTHROPIC_OUTPUT = 8192;
/** Below this, a reply is too short to be worth retrying for. */
const MIN_USEFUL_OUTPUT = 1024;

/** Rough prompt size in tokens (~3.5 characters each), the tools' definitions included. */
function promptTokens(messages: LlmMessage[], tools?: ToolSpec[]): number {
  const chars = (m: LlmMessage) => m.content.length + (m.toolCalls ?? []).reduce((n, c) => n + c.name.length + c.arguments.length, 0);
  const specs = tools?.length ? JSON.stringify(tools).length : 0;
  return Math.ceil((messages.reduce((n, m) => n + chars(m), 0) + specs) / 3.5);
}

/**
 * Tokens the model may write: `want` (Max output or the automatic ceiling),
 * never above a short-reply cap, the model's own limit, or the room left
 * beside the prompt in its context window. undefined = send no cap at all.
 */
function outputCap(want: number | undefined, opts: StreamOptions, ceiling?: number, context?: number): number | undefined {
  const room = context ? context - promptTokens(opts.messages, opts.tools) - 256 : undefined;
  const caps = [want, opts.maxTokens, ceiling, room].filter((n): n is number => typeof n === "number");
  return caps.length ? Math.max(256, Math.floor(Math.min(...caps))) : undefined;
}

/** The effort level to send, or undefined when Thinking is Auto or the model takes none. */
function effortFor(opts: StreamOptions, limits: ModelLimits | null, level = opts.thinking): string | undefined {
  if (!level || level === "auto") return undefined;
  // Unknown limits: OpenRouter drops parameters a model doesn't take; OpenAI only takes effort on reasoning models.
  const accepted =
    limits?.efforts ??
    (speaksOpenRouter(opts.provider) || (opts.provider === "openai" && isReasoningModel(opts.model)) ? STANDARD_EFFORTS : []);
  return accepted.includes(level) ? level : undefined;
}

/**
 * The thinking fields for a local server, or null on Auto (the model's own
 * default). Engines read different ones and ignore the rest, so both go:
 * `reasoning_effort` (Ollama, LM Studio, llama.cpp, Strata, vLLM for gpt-oss;
 * "none" turns thinking off on all of them — checked live on the first three)
 * and, for Off, `chat_template_kwargs.enable_thinking` (llama.cpp, vLLM,
 * SGLang, Strata: the Qwen-style switch). Models that only think on or off
 * take Low/Medium/High as on.
 */
export function localThinkingFields(level: Thinking | undefined): Record<string, unknown> | null {
  if (!level || level === "auto") return null;
  if (level === "off") return { reasoning_effort: "none", chat_template_kwargs: { enable_thinking: false } };
  return { reasoning_effort: level };
}

/**
 * An output limit a provider's error says the request went over, so it can be
 * retried under it: low OpenRouter credit, OpenAI's and Anthropic's per-model
 * caps, or a prompt plus cap that overflows the context window.
 */
function allowedOutput(message: string): number | undefined {
  const m =
    /can only afford (\d+)/i.exec(message) ??
    /supports at most (\d+) completion tokens/i.exec(message) ??
    /> (\d+), which is the maximum allowed/i.exec(message);
  if (m) return Number(m[1]);
  const ctx = /maximum context length is (\d+) tokens.*?\((\d+) in the messages/is.exec(message);
  if (ctx) return Number(ctx[1]) - Number(ctx[2]);
  // vLLM's newer wording: "…is 8192 tokens and your request has 6000 input tokens".
  const vllm = /maximum context length is (\d+) tokens.*?has (\d+) input tokens/is.exec(message);
  if (vllm) return Number(vllm[1]) - Number(vllm[2]) - 16;
  return undefined;
}

/* ------------------------ local chat templates' quirks ------------------------ */
/*
 * A local server runs the model's own chat template, and many on Hugging Face
 * only take part of what the API allows: no system message (Gemma 2, early
 * Mistral), or strictly alternating user and assistant turns. The server then
 * refuses the request. BrewLM sends those models the same text in the shape
 * they take: the system prompt at the top of the first user message, and
 * neighbouring turns by one speaker joined.
 */

/** Local models (server|model) that need the plain shape, learned from a refusal this session. */
const plainShape = new Set<string>();
/** Local models whose server leaves the reasoning in the answer with no opening tag, learned from a stray closing one. */
const bareReasoning = new Set<string>();

/** A server refusing the conversation's shape, in the words templates and servers use for it. */
export function templateRefused(message: string): boolean {
  if (/\btools?\b|tool[_ ]?choice/i.test(message)) return false;
  return /system (?:role|message|prompt)s?\b.{0,40}(?:not supported|unsupported|must be|not allowed|isn't supported|only)|(?:conversation )?roles? must alternate|only (?:the )?user(?:,| and) .{0,40}(?:roles?|supported)|after the optional system message|error rendering (?:the )?prompt|jinja|chat[_ ]template|applying prompt template/i.test(
    message
  );
}

type WireMessage = { role: string; content: unknown; tool_calls?: unknown; tool_call_id?: unknown };

/** The same conversation with no system messages and no two turns in a row by one speaker (tool calls and results are left as they are). */
export function plainShaped(messages: WireMessage[]): WireMessage[] {
  const text = (m: WireMessage) => (typeof m.content === "string" ? m.content : "");
  const system = messages.filter((m) => m.role === "system").map(text).filter(Boolean).join("\n\n");
  const out: WireMessage[] = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    const prev = out[out.length - 1];
    const plain = (x: WireMessage) => x.role !== "tool" && !x.tool_calls && typeof x.content === "string";
    if (prev && prev.role === m.role && plain(prev) && plain(m)) prev.content = `${text(prev)}\n\n${text(m)}`;
    else out.push({ ...m });
  }
  // A chat opening with the assistant (older turns were dropped to fit) still has to start with the user.
  if (out[0]?.role !== "user") out.unshift({ role: "user", content: system || "Let's continue." });
  else if (system) out[0].content = `${system}\n\n---\n\n${text(out[0])}`;
  return out;
}

function ranOutThinking(model: string, room: number | undefined): Error {
  const allowance = room ? `${room.toLocaleString()}-token output allowance` : "output allowance";
  return new Error(
    `“${model}” spent its whole ${allowance} thinking and never wrote an answer. ` +
      "Try again, set Thinking effort to Low in Settings → AI Model, or use a model that thinks less (or not at all) for this."
  );
}

/** Longest tail of `text` that could be the start of `tag` (a tag cut at a chunk edge). */
function partialTagLength(text: string, tag: string): number {
  const lower = text.toLowerCase();
  for (let k = Math.min(tag.length - 1, lower.length); k > 0; k--) {
    if (lower.endsWith(tag.slice(0, k))) return k;
  }
  return 0;
}

/** How models mark reasoning written into the answer, and what ends it. */
const THINK_MARKS: { open: string; close: string }[] = [
  { open: "<think>", close: "</think>" },
  { open: "<thinking>", close: "</thinking>" },
  { open: "<thought>", close: "</thought>" },
  { open: "<reasoning>", close: "</reasoning>" },
  { open: "<seed:think>", close: "</seed:think>" },
  { open: "[think]", close: "[/think]" }, // Magistral
  { open: "<|begin_of_thought|>", close: "<|end_of_thought|>" },
  { open: "<|channel>thought", close: "<channel|>" }, // Gemma 4
];
/** Ends reasoning whose opening tag was in the prompt, so never reached the answer (DeepSeek R1, QwQ…). */
const STRAY_CLOSE = "</think>";

/**
 * Splits a streamed answer into reasoning and the answer proper, for models
 * that write their reasoning inline as <think>…</think> (Qwen3, DeepSeek-R1
 * and others, when the server doesn't separate it). Only a tag at the very
 * start counts, so a reply that talks about the tag isn't swallowed. A tag cut
 * at a chunk edge is held back until the next chunk shows what it is.
 *
 * With `bare` (a model known to leave out the opening tag) everything up to
 * the closing tag is reasoning; with none, flush() hands it all back as the
 * answer.
 */
export class ThinkSplitter {
  private state: "start" | "inside" | "text" = "start";
  private pending = "";
  private close = "";
  /** Just left a think block: drop the blank lines before the answer. */
  private trimLead = false;
  /** Reasoning shown while waiting for a bare block's end, in case it never comes. */
  private unclosed = "";

  constructor(private bare = false) {}

  push(chunk: string): { text: string; reasoning: string } {
    this.pending += chunk;
    let reasoning = "";
    for (;;) {
      if (this.state === "start") {
        const lead = this.pending.trimStart().toLowerCase();
        if (!lead) return { text: "", reasoning };
        const mark = THINK_MARKS.find((m) => lead.startsWith(m.open));
        if (mark) {
          this.state = "inside";
          this.bare = false;
          this.close = mark.close;
          this.pending = this.pending.trimStart().slice(mark.open.length);
          continue;
        }
        if (THINK_MARKS.some((m) => m.open.startsWith(lead))) return { text: "", reasoning };
        this.state = this.bare ? "inside" : "text";
        if (this.bare) this.close = STRAY_CLOSE;
        continue;
      }
      if (this.state === "inside") {
        const end = this.pending.toLowerCase().indexOf(this.close);
        if (end >= 0) {
          reasoning += this.pending.slice(0, end);
          this.pending = this.pending.slice(end + this.close.length);
          this.state = "text";
          this.bare = false;
          this.trimLead = true;
          continue;
        }
        const keep = partialTagLength(this.pending, this.close);
        const more = this.pending.slice(0, this.pending.length - keep);
        reasoning += more;
        if (this.bare) this.unclosed += more;
        this.pending = this.pending.slice(this.pending.length - keep);
        return { text: "", reasoning };
      }
      if (this.trimLead) {
        this.pending = this.pending.trimStart();
        if (!this.pending) return { text: "", reasoning };
        this.trimLead = false;
      }
      const text = this.pending;
      this.pending = "";
      return { text, reasoning };
    }
  }

  /** The server sends the reasoning apart after all: what's in the answer is the answer. */
  notBare(): void {
    if (this.state === "start") this.bare = false;
  }

  /** After flush(): what it returned had been shown as reasoning, and was the answer. */
  wasAnswer = false;

  /** Whatever was held back, once the stream has ended (`cut`: at the output limit, so a bare block was still reasoning). */
  flush(cut = false): { text: string; reasoning: string } {
    const rest = this.pending;
    this.pending = "";
    if (this.state === "inside") {
      if (!this.bare || cut) return { text: "", reasoning: rest };
      this.wasAnswer = true;
      return { text: this.unclosed + rest, reasoning: "" };
    }
    return { text: this.trimLead ? rest.trimStart() : rest, reasoning: "" };
  }
}

/**
 * Reasoning in one OpenAI-style delta or message: `reasoning_content`
 * (llama.cpp, LM Studio, DeepSeek), `reasoning` (Ollama, OpenRouter), or
 * OpenRouter's `reasoning_details` when that's all a chunk carries.
 */
function reasoningOf(part: unknown): string {
  if (!part || typeof part !== "object") return "";
  const p = part as Record<string, unknown>;
  if (typeof p.reasoning_content === "string") return p.reasoning_content;
  if (typeof p.reasoning === "string") return p.reasoning;
  if (!Array.isArray(p.reasoning_details)) return "";
  return p.reasoning_details
    .map((d) => (d?.type === "reasoning.text" ? d.text : d?.type === "reasoning.summary" ? d.summary : ""))
    .filter((s): s is string => typeof s === "string")
    .join("");
}

/**
 * Tool calls in an OpenAI-style stream. Each arrives in pieces keyed by
 * `index` (the id and name first, then the arguments a fragment at a time);
 * some servers send a whole call in one chunk instead. Calls with no id get one.
 */
export class ToolCallCollector {
  private slots: { id: string; name: string; arguments: string }[] = [];

  add(list: unknown): void {
    if (!Array.isArray(list)) return;
    list.forEach((raw) => {
      if (!raw || typeof raw !== "object") return;
      const tc = raw as { index?: unknown; id?: unknown; function?: { name?: unknown; arguments?: unknown } };
      let i: number;
      if (typeof tc.index === "number" && tc.index >= 0 && tc.index < 64) i = tc.index;
      else if (typeof tc.id === "string" && tc.id) {
        const known = this.slots.findIndex((s) => s?.id === tc.id);
        i = known >= 0 ? known : this.slots.length;
      } else if (typeof tc.function?.name === "string" && tc.function.name) {
        i = this.slots.length; // no index or id but a name: a whole new call
      } else i = Math.max(0, this.slots.length - 1); // neither: more of the last call's arguments
      const slot = (this.slots[i] ??= { id: "", name: "", arguments: "" });
      if (typeof tc.id === "string" && tc.id) slot.id = tc.id;
      const name = tc.function?.name;
      if (typeof name === "string" && name && !slot.name.endsWith(name)) slot.name += name;
      const args = tc.function?.arguments;
      if (typeof args === "string") slot.arguments += args;
      else if (args && typeof args === "object") slot.arguments = JSON.stringify(args);
    });
  }

  done(): ToolCall[] {
    return this.slots
      .filter((s) => s && s.name)
      .map((s, i) => ({ id: s.id || `call_${i}_${Math.random().toString(36).slice(2, 10)}`, name: s.name, arguments: s.arguments }));
  }
}

/**
 * OpenRouter's reasoning_details, streamed in pieces. Models that think
 * (Gemini, Claude, OpenAI's o-series) need them sent back unchanged with
 * their tool calls; pieces of one detail share an `index` and are joined.
 */
export class ReasoningDetails {
  private list: Record<string, unknown>[] = [];

  add(items: unknown): void {
    if (!Array.isArray(items)) return;
    for (const raw of items) {
      if (!raw || typeof raw !== "object") continue;
      const d = raw as Record<string, unknown>;
      const prev =
        typeof d.index === "number" ? this.list.find((x) => x.index === d.index && x.type === d.type) : undefined;
      if (!prev) {
        this.list.push({ ...d });
        continue;
      }
      for (const k of ["text", "summary", "data"]) {
        if (typeof d[k] === "string") prev[k] = (typeof prev[k] === "string" ? prev[k] : "") + d[k];
      }
      for (const k of ["signature", "id", "format"]) if (d[k] != null) prev[k] = d[k];
    }
  }

  done(): unknown[] {
    return this.list;
  }
}

/**
 * The `thinking` field of an Anthropic request. Claude 4.6 to 4.8 only think
 * when asked (an effort level is set); later models think by default, so
 * asking changes nothing but `display`: from 4.7 on, thinking text comes back
 * empty unless a summary is asked for. The raw chain of thought is never sent.
 */
function claudeThinking(model: string, limits: ModelLimits | null, effort: string | undefined): Record<string, unknown> {
  if (!limits?.adaptiveThinking) return {};
  const claude4 = /claude-(?:opus|sonnet|haiku)-4[-.](\d+)/i.exec(model);
  if (claude4 && !effort) return {};
  const summarized = !claude4 || Number(claude4[1]) >= 7;
  return { thinking: summarized ? { type: "adaptive", display: "summarized" } : { type: "adaptive" } };
}

/** Non-streaming helper — returns the full completion text. */
export async function complete(opts: StreamOptions): Promise<string> {
  let out = "";
  const onDiscard = () => {
    out = "";
    opts.onDiscard?.();
  };
  for await (const delta of streamChat({ ...opts, onDiscard })) out += delta;
  return out;
}

/** Anthropic-family models routed via OpenRouter (or BrewLM AI) take explicit cache breakpoints. */
function openRouterClaude(opts: Pick<StreamOptions, "provider" | "model">): boolean {
  return speaksOpenRouter(opts.provider) && /anthropic|claude/i.test(opts.model);
}

/** Endpoint, headers and body of an OpenAI-compatible chat request (streamed). */
async function openAICompatibleRequest(opts: StreamOptions) {
  const local = opts.provider === "local" ? await loadLocalServer() : null;
  if (local && !local.baseUrl) throw new Error("Set your local server address in Settings → AI Model.");
  if (local && !opts.model.trim()) throw new Error("Pick a local model in Settings → AI Model.");
  const or = speaksOpenRouter(opts.provider) ? openRouterApi(opts.provider, opts.apiKey) : null;
  const base = local
    ? `${local.baseUrl}/chat/completions`
    : or
      ? `${or.base}/chat/completions`
      : "https://api.openai.com/v1/chat/completions";

  const headers: Record<string, string> = local
    ? localHeaders(local.key)
    : { "Content-Type": "application/json", Authorization: `Bearer ${or?.key ?? opts.apiKey}`, ...or?.headers };

  // Anthropic-family models routed via OpenRouter support explicit prompt
  // caching: a breakpoint after the stable system prefix (so repeat turns and
  // new chats in a notebook re-read the sources at ~10% cost), and in chats one
  // on the newest message (so the next turn re-reads the history too). Other
  // providers cache prefixes on their own; they get one plain system message.
  const { system, rest } = leadingSystem(opts.messages);
  const messages = openRouterClaude(opts)
    ? [
        ...(system.length ? [{ role: "system", content: cachedSystemBlocks(system) }] : []),
        ...cachedTurns(rest, opts.cacheHistory),
      ]
    : [...(system.length ? [{ role: "system", content: joinedSystem(system) }] : []), ...rest.map(openAIMessage)];

  const body: Record<string, unknown> = {
    model: opts.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
  };
  // Same key → same server → its cache. OpenRouter pins the provider from the
  // very first request (otherwise only after a cache hit, so turn 2 could land
  // on a provider whose cache is empty).
  if (opts.cacheKey && or) body.session_id = opts.cacheKey;
  if (opts.cacheKey && opts.provider === "openai") body.prompt_cache_key = opts.cacheKey;
  const limits = local ? null : await modelLimits(opts.provider, opts.apiKey, opts.model);
  // Local windows are small: the budget keeps room for the answer, sized to
  // what the server really loaded (usually known already; this is the backstop).
  // OpenAI publishes no limits, so automatic sends no cap and it allows the model's maximum.
  let localCtx = 0;
  if (local) {
    const s = { provider: "local" as const, localBaseUrl: local.baseUrl, localKey: local.key, model: opts.model, localContext: local.context };
    await ensureServerContext(s, { load: true });
    localCtx = effectiveContext(s);
  }
  const maxTokens = local
    ? outputCap(opts.maxOutput ?? replyCap(localCtx), opts, undefined, localCtx)
    : outputCap(opts.maxOutput ?? (opts.provider === "openai" ? undefined : AUTO_OUTPUT_TOKENS), opts, limits?.maxOutput, limits?.context);
  // o1/o3/gpt-5-class models reject `max_tokens` outright — the request fails.
  const capField = isReasoningModel(opts.model) ? "max_completion_tokens" : "max_tokens";
  if (maxTokens) body[capField] = maxTokens;
  const setEffort = (effort: string) => {
    if (or) body.reasoning = { effort };
    else body.reasoning_effort = effort;
  };
  let effort = local ? undefined : effortFor(opts, limits);
  if (effort) setEffort(effort);
  if (!local && opts.thinkingBudget && opts.thinking !== "off" && (!limits || limits.efforts.length > 0)) {
    if (or) body.reasoning = { max_tokens: opts.thinkingBudget };
    else {
      effort = effortFor(opts, limits, "low") ?? effort;
      if (effort) setEffort(effort);
    }
  }
  // Local servers take no token cap, so a thinking budget means low effort, Auto included:
  // a local model that thinks by default is the slowest place to think at length.
  const localThinking = local
    ? localThinkingFields(opts.thinkingBudget && opts.thinking !== "off" ? "low" : opts.thinking)
    : null;
  if (localThinking) Object.assign(body, localThinking);
  if (opts.jsonMode && opts.provider === "openai") {
    body.response_format = { type: "json_object" };
  }
  // Ask for token usage in the final stream chunk (cost visibility).
  if (opts.provider === "openai") body.stream_options = { include_usage: true };
  if (or) body.usage = { include: true };
  if (opts.provider === "openrouter") {
    // Settings → AI Model → Provider routing: who may serve this model, in what order.
    const prefs = await (opts.cheapest ? cheapestPrefs : openRouterPrefs)(opts.model);
    if (prefs) body.provider = prefs;
  }
  // Image-generation models (e.g. gemini-*-image) need both modalities requested.
  if (or && /image/i.test(opts.model)) {
    body.modalities = ["image", "text"];
  }
  const temperature = temperatureFor(opts, limits, effort);
  if (temperature != null) body.temperature = temperature;
  if (opts.tools?.length) {
    body.tools = opts.tools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
    body.tool_choice = opts.toolChoice ?? "auto";
  }
  /** This model on this server, for what's learned about it. */
  const localId = local ? `${local.baseUrl}|${opts.model}` : "";
  if (localId && plainShape.has(localId)) body.messages = plainShaped(messages as WireMessage[]);
  return { local, localId, base, headers, body, capField, limits, effort, setEffort, localThinking };
}

/**
 * Write the stable system prefix into the prompt cache before the real
 * request, while the user is still typing, so the first message of a chat
 * starts answering at once instead of first reading every source. It sends
 * exactly what the real request will (system prompt, thinking and effort
 * settings, so the entry matches) with a placeholder for the conversation, and
 * asks for no answer. Explicit caches only: Claude on Anthropic or OpenRouter.
 * Elsewhere it does nothing, since those providers cache prefixes from real
 * requests on their own. Returns the billed usage, or null when nothing was
 * sent or it failed; it never throws.
 */
export async function prewarmCache(opts: StreamOptions): Promise<StreamUsage | null> {
  const system = opts.messages.filter((m) => m.role === "system" && m.content);
  if (system.length === 0) return null;
  const warm: StreamOptions = {
    ...opts,
    messages: [...system, { role: "user", content: "warmup" }],
    cacheHistory: false,
  };
  try {
    if (opts.provider === "anthropic" && opts.model.trim()) {
      const { body } = await anthropicRequest(warm);
      // max_tokens 0: prefill only (the cache write), no reply and no output billed.
      body.max_tokens = 0;
      body.stream = false;
      const res = await fetch(ANTHROPIC_MESSAGES, {
        method: "POST",
        headers: anthropicHeaders(opts.apiKey),
        body: JSON.stringify(body),
        signal: opts.signal,
      });
      if (!res.ok) return null;
      const u = ((await res.json()) as { usage?: Record<string, number> }).usage ?? {};
      return { input: u.input_tokens, output: u.output_tokens ?? 0, cachedRead: u.cache_read_input_tokens, cachedWrite: u.cache_creation_input_tokens };
    }
    if (openRouterClaude(opts)) {
      const { base, headers, body, capField } = await openAICompatibleRequest(warm);
      // OpenRouter wants at least one output token; one is all it may write.
      body[capField] = 1;
      body.stream = false;
      delete body.stream_options;
      const res = await fetch(base, { method: "POST", headers, body: JSON.stringify(body), signal: opts.signal });
      if (!res.ok) return null;
      const u = ((await res.json()) as { usage?: Record<string, any> }).usage ?? {};
      return {
        input: u.prompt_tokens,
        output: u.completion_tokens,
        cachedRead: u.prompt_tokens_details?.cached_tokens,
        cachedWrite: u.prompt_tokens_details?.cache_write_tokens,
        costUsd: typeof u.cost === "number" ? u.cost : undefined,
      };
    }
  } catch {
    /* warming is best-effort: the real request simply reads cold */
  }
  return null;
}

/** Whether prewarmCache can do anything for this provider and model. */
export function canPrewarm(provider: Provider, model: string): boolean {
  return (provider === "anthropic" && !!model.trim()) || openRouterClaude({ provider, model });
}

async function* streamOpenAICompatible(opts: StreamOptions): AsyncGenerator<string> {
  const { local, localId, base, headers, body, capField, limits, effort, setEffort, localThinking } = await openAICompatibleRequest(opts);

  // A reasoning model can spend the whole output allowance thinking and stop
  // ("length") before writing a word. Nothing has been shown yet then, so try
  // once more with more room (within the model's limit) and its thinking turned down.
  let retriedThinking = false;
  let shrinks = 0;
  /** A local server refused the thinking fields: asked again without them. */
  let droppedThinking = false;
  /** Change the request to one the server may take after it refused this one; false when there's nothing left to try. */
  const adjusted = (message: string, badRequest: boolean): boolean => {
    // The model's chat template doesn't take this conversation's shape: the same text in the plain one.
    if (local && !plainShape.has(localId) && templateRefused(message)) {
      plainShape.add(localId);
      body.messages = plainShaped(body.messages as WireMessage[]);
      return true;
    }
    // A strict local server that doesn't know the thinking fields: the answer matters more than the setting.
    if (local && localThinking && !droppedThinking && badRequest) {
      for (const k of Object.keys(localThinking)) delete body[k];
      droppedThinking = true;
      return true;
    }
    // Asked for more output than the model, the context window or the credit allows: retry under that.
    const allowed = allowedOutput(message);
    const current = body[capField] as number | undefined;
    const least = local ? 256 : MIN_USEFUL_OUTPUT;
    if (shrinks < 2 && allowed !== undefined && allowed >= least && (current === undefined || allowed < current)) {
      body[capField] = allowed;
      shrinks++;
      return true;
    }
    return false;
  };
  for (;;) {
    // BrewLM AI goes through the app's own fetch too: the desktop app's origin isn't on the sync server's CORS list.
    const res = await (local || opts.provider === "brewlm" ? platform.fetch : fetch)(base, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: opts.signal,
    }).catch((e) => {
      if (local && !isAbortError(e)) throw new Error(`Couldn't reach your local server at ${local.baseUrl}. Is it running?`);
      throw e;
    });
    if (!res.ok) {
      const message = await apiError(res);
      if (adjusted(message, res.status === 400 || res.status === 422)) continue;
      throw new Error((opts.provider === "openrouter" && (await routingError(message, opts.model))) || message);
    }
    if (!res.body) throw new Error("Empty response body");

    // Image-capable models return binary output in `images` (or typed content
    // parts), not in `content` — collect them and emit as markdown image embeds
    // after the text stream ends.
    const images: string[] = [];
    const pushImage = (url: string | null) => {
      if (url && !images.includes(url)) images.push(url);
    };
    let usage: StreamUsage = {};
    let servedBy: string | undefined;
    let wroteText = false;
    let finishReason: string | undefined;
    // Reasoning arrives in its own field, or inline as <think>…</think>.
    if (retriedThinking) opts.onReasoning?.("");
    let reasoning = "";
    const addReasoning = (r: string) => {
      if (!r) return;
      reasoning += r;
      opts.onReasoning?.(reasoning);
    };
    const split = new ThinkSplitter(!!local && bareReasoning.has(localId) && body.reasoning_effort !== "none");
    /** An error sent inside the stream, after the server had already answered 200. */
    let streamError = "";
    /** The answer so far, kept while it may turn out to be reasoning (a local server with no reasoning of its own). */
    let soFar = "";
    /** The next text opens the answer: drop the blank lines before it. */
    let trimNext = false;
    const calls = new ToolCallCollector();
    const details = new ReasoningDetails();

    for await (const payload of sseLines(res.body)) {
      if (payload === "[DONE]") break;
      try {
        const json = JSON.parse(payload);
        if (json.error) streamError = errorText(json.error);
        // Your own OpenRouter key only: on BrewLM AI who runs the model isn't yours to pick, so it isn't shown.
        if (opts.provider === "openrouter" && typeof json.provider === "string") servedBy = json.provider;
        const choice = json.choices?.[0];
        if (typeof choice?.finish_reason === "string") finishReason = choice.finish_reason;
        const separate = reasoningOf(choice?.delta ?? choice?.message);
        if (separate) split.notBare();
        addReasoning(separate);
        if (opts.tools?.length) {
          const part = choice?.delta ?? choice?.message;
          calls.add(part?.tool_calls);
          details.add(part?.reasoning_details);
        }
        const delta = choice?.delta?.content ?? choice?.message?.content;
        // some providers stream content as typed parts
        const texts = typeof delta === "string" ? [delta] : [];
        if (Array.isArray(delta)) {
          for (const part of delta) {
            if (part?.type === "text" && typeof part.text === "string") texts.push(part.text);
            else pushImage(imagePartUrl(part));
          }
        }
        for (const t of texts) {
          const out = split.push(t);
          addReasoning(out.reasoning);
          if (!out.text) continue;
          // A closing tag with no opening one: what came before it was the model
          // thinking (its template puts <think> in the prompt). Said once; from
          // then on this model's replies are read that way from the start.
          if (local && !reasoning) {
            // Only the newest text can complete the tag.
            const from = Math.max(0, soFar.length - STRAY_CLOSE.length);
            soFar += out.text;
            const at = soFar.slice(from).toLowerCase().indexOf(STRAY_CLOSE);
            if (at >= 0 && !soFar.toLowerCase().includes("<think>")) {
              bareReasoning.add(localId);
              addReasoning(soFar.slice(0, from + at).trim() || " ");
              opts.onDiscard?.();
              wroteText = false;
              trimNext = true;
              out.text = soFar.slice(from + at + STRAY_CLOSE.length);
            }
          }
          if (trimNext) {
            out.text = out.text.trimStart();
            if (!out.text) continue;
            trimNext = false;
          }
          wroteText = true;
          yield out.text;
        }
        const imgs = choice?.delta?.images ?? choice?.message?.images;
        if (Array.isArray(imgs)) for (const img of imgs) pushImage(imagePartUrl(img));
        // Final usage chunk (arrives with empty choices when include_usage is set).
        const u = json.usage;
        if (u && typeof u === "object") {
          usage = {
            input: u.prompt_tokens ?? u.input_tokens ?? usage.input,
            output: u.completion_tokens ?? u.output_tokens ?? usage.output,
            cachedRead: u.prompt_tokens_details?.cached_tokens ?? u.cache_read_input_tokens ?? usage.cachedRead,
            cachedWrite: u.prompt_tokens_details?.cache_write_tokens ?? u.cache_creation_input_tokens ?? usage.cachedWrite,
            // OpenRouter reports the real billed amount when usage:include is set.
            costUsd: typeof u.cost === "number" ? u.cost : usage.costUsd,
          };
        }
      } catch {
        // partial JSON chunk — ignore
      }
    }
    const tail = split.flush(finishReason === "length");
    addReasoning(tail.reasoning);
    if (tail.text) {
      // Expected reasoning first, but it never ended: that was the answer all along.
      if (split.wasAnswer) {
        reasoning = "";
        opts.onReasoning?.("");
      }
      wroteText = true;
      yield tail.text;
    }
    if (servedBy) noteServedBy(opts.model, servedBy);
    if (usage.input !== undefined || usage.output !== undefined) opts.onUsage?.({ ...usage, servedBy });
    for (const url of images) yield `\n\n![generated image](${url})\n\n`;
    const asked = calls.done();
    if (streamError) {
      if (!wroteText && !asked.length && adjusted(streamError, true)) continue;
      throw new Error(local ? `Your local server reported a problem: ${streamError}` : streamError);
    }
    if (opts.tools?.length && asked.length > 0) opts.onToolCalls?.(asked, details.done());

    if (finishReason === "length" && wroteText) opts.onCutOff?.();
    const ranOut = finishReason === "length" && !wroteText && images.length === 0 && asked.length === 0;
    if (!ranOut) return;
    const room = body[capField] as number | undefined;
    // Local: a reasoning model filled a small window with thinking. Once more with it off.
    if (!retriedThinking && local && body.reasoning_effort !== "none" && !droppedThinking) {
      retriedThinking = true;
      Object.assign(body, localThinkingFields("off"));
      continue;
    }
    if (!retriedThinking && !local) {
      retriedThinking = true;
      const more = room && outputCap(room * 2, { ...opts, maxTokens: undefined }, limits?.maxOutput, limits?.context);
      if (more) body[capField] = more;
      const low = effortFor(opts, limits, "low");
      if (low) setEffort(low);
      // Retry only if it changes something.
      if (more !== room || (low && low !== effort)) continue;
    }
    throw ranOutThinking(opts.model, room);
  }
}

/** Pull an image URL/data-URI out of an OpenAI-style image part. */
function imagePartUrl(part: unknown): string | null {
  if (!part || typeof part !== "object") return null;
  const p = part as Record<string, unknown>;
  const nested = p.image_url as Record<string, unknown> | string | undefined;
  const url =
    (typeof nested === "string" ? nested : (nested?.url as string | undefined)) ??
    (typeof p.url === "string" ? p.url : undefined);
  if (url && (url.startsWith("data:image/") || url.startsWith("http"))) return url;
  if (typeof p.b64_json === "string") return `data:image/png;base64,${p.b64_json}`;
  return null;
}

const ANTHROPIC_MESSAGES = "https://api.anthropic.com/v1/messages";

function anthropicHeaders(apiKey: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    "x-api-key": apiKey,
    "anthropic-version": "2023-06-01",
    "anthropic-dangerous-direct-browser-access": "true",
  };
}

/** Body of an Anthropic Messages request (streamed). */
async function anthropicRequest(opts: StreamOptions) {
  const system = systemParts(opts.messages);
  const rest = opts.messages.filter((m) => m.role !== "system");

  const limits = await modelLimits("anthropic", opts.apiKey, opts.model);
  // A thinking budget: Claude's adaptive thinking takes no token cap, so think at low effort.
  const effort =
    opts.thinkingBudget && opts.thinking !== "off"
      ? (effortFor(opts, limits, "low") ?? effortFor(opts, limits))
      : effortFor(opts, limits);
  const temperature = temperatureFor(opts, limits, effort);
  const body: Record<string, unknown> = {
    model: opts.model,
    // Anthropic requires a cap: the model's own limit, or one every Claude model allows.
    max_tokens: outputCap(
      opts.maxOutput ?? AUTO_OUTPUT_TOKENS,
      opts,
      limits?.maxOutput ?? FALLBACK_ANTHROPIC_OUTPUT,
      limits?.context
    ),
    stream: true,
    ...(temperature != null ? { temperature } : {}),
    ...(effort ? { output_config: { effort } } : {}),
    ...claudeThinking(opts.model, limits, effort),
    // A breakpoint at the end of the stable system prefix: repeat turns and new
    // chats re-read the sources at ~10% input cost. In chats a second one on
    // the newest message caches the history for the next turn.
    system: system.length ? cachedSystemBlocks(system) : undefined,
    messages: anthropicTurns(rest, opts.cacheHistory),
  };
  if (opts.tools?.length) {
    body.tools = opts.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
    body.tool_choice = { type: opts.toolChoice ?? "auto" };
  }
  return { body, limits, effort };
}

async function* streamAnthropic(opts: StreamOptions): AsyncGenerator<string> {
  const { body, limits, effort } = await anthropicRequest(opts);

  // Same recovery as the OpenAI-compatible path: shrink to a cap the API names,
  // or retry once with thinking turned down when it ran out before writing.
  let retriedThinking = false;
  let shrinks = 0;
  for (;;) {
    const res = await fetch(ANTHROPIC_MESSAGES, {
      method: "POST",
      headers: anthropicHeaders(opts.apiKey),
      body: JSON.stringify(body),
      signal: opts.signal,
    });
    if (!res.ok) {
      const message = await apiError(res);
      const allowed = allowedOutput(message);
      if (shrinks < 2 && allowed !== undefined && allowed >= MIN_USEFUL_OUTPUT && allowed < (body.max_tokens as number)) {
        body.max_tokens = allowed;
        shrinks++;
        continue;
      }
      throw new Error(message);
    }
    if (!res.body) throw new Error("Empty response body");

    if (retriedThinking) opts.onReasoning?.("");
    const { wroteText, stopReason, toolCalls, replay } = yield* readAnthropicStream(res.body, opts);
    if (opts.tools?.length && stopReason === "tool_use" && toolCalls.length > 0) {
      opts.onToolCalls?.(toolCalls, replay);
      return;
    }
    if (stopReason === "max_tokens" && wroteText) opts.onCutOff?.();
    if (stopReason !== "max_tokens" || wroteText) return;
    const low = effortFor(opts, limits, "low");
    if (!retriedThinking && low && low !== effort) {
      retriedThinking = true;
      body.output_config = { effort: low };
      continue;
    }
    throw ranOutThinking(opts.model, body.max_tokens as number);
  }
}

/** Yield one Anthropic stream's text; report whether any was written and why it stopped. */
async function* readAnthropicStream(
  stream: ReadableStream<Uint8Array>,
  opts: StreamOptions
): AsyncGenerator<string, { wroteText: boolean; stopReason?: string; toolCalls: ToolCall[]; replay: unknown[] }> {
  const usage: StreamUsage = {};
  let wroteText = false;
  let stopReason: string | undefined;
  let reasoning = "";
  // With tools: the reply's thinking blocks (sent back with its tool calls,
  // signatures intact) and its tool_use blocks, by content-block index.
  const keep = !!opts.tools?.length;
  const thinkingBlocks = new Map<number, Record<string, unknown>>();
  const toolBlocks = new Map<number, { id: string; name: string; json: string }>();
  for await (const payload of sseLines(stream)) {
    try {
      const json = JSON.parse(payload);
      const at = typeof json.index === "number" ? json.index : -1;
      if (json.type === "content_block_delta" && json.delta?.type === "text_delta") {
        if (json.delta.text) wroteText = true;
        yield json.delta.text as string;
      } else if (json.type === "content_block_delta" && json.delta?.type === "thinking_delta") {
        if (typeof json.delta.thinking === "string" && json.delta.thinking) {
          reasoning += json.delta.thinking;
          opts.onReasoning?.(reasoning);
          const b = thinkingBlocks.get(at);
          if (b) b.thinking = String(b.thinking ?? "") + json.delta.thinking;
        }
      } else if (json.type === "content_block_delta" && json.delta?.type === "signature_delta") {
        const b = thinkingBlocks.get(at);
        if (b && typeof json.delta.signature === "string") b.signature = String(b.signature ?? "") + json.delta.signature;
      } else if (json.type === "content_block_delta" && json.delta?.type === "input_json_delta") {
        const t = toolBlocks.get(at);
        if (t && typeof json.delta.partial_json === "string") t.json += json.delta.partial_json;
      } else if (json.type === "content_block_start" && json.content_block?.type === "thinking") {
        // Interleaved thinking: several blocks in one reply, each its own paragraph.
        if (reasoning && !reasoning.endsWith("\n\n")) reasoning += "\n\n";
        if (keep) thinkingBlocks.set(at, { type: "thinking", thinking: json.content_block.thinking ?? "", signature: json.content_block.signature ?? "" });
      } else if (json.type === "content_block_start" && json.content_block?.type === "redacted_thinking") {
        if (keep) thinkingBlocks.set(at, { type: "redacted_thinking", data: json.content_block.data });
      } else if (json.type === "content_block_start" && json.content_block?.type === "tool_use") {
        if (keep) toolBlocks.set(at, { id: String(json.content_block.id ?? ""), name: String(json.content_block.name ?? ""), json: "" });
      } else if (json.type === "message_start") {
        const u = json.message?.usage;
        if (u) {
          usage.input = u.input_tokens ?? usage.input;
          usage.output = u.output_tokens ?? usage.output;
          usage.cachedRead = u.cache_read_input_tokens ?? usage.cachedRead;
          usage.cachedWrite = u.cache_creation_input_tokens ?? usage.cachedWrite;
        }
      } else if (json.type === "message_delta") {
        if (typeof json.delta?.stop_reason === "string") stopReason = json.delta.stop_reason;
        const u = json.usage;
        if (u) {
          // message_delta carries cumulative output tokens (and possibly cache stats).
          usage.output = u.output_tokens ?? usage.output;
          usage.cachedRead = u.cache_read_input_tokens ?? usage.cachedRead;
          usage.cachedWrite = u.cache_creation_input_tokens ?? usage.cachedWrite;
          usage.input = u.input_tokens ?? usage.input;
        }
      } else if (json.type === "message_stop") {
        break;
      } else if (json.type === "error") {
        throw new Error(json.error?.message ?? "Anthropic stream error");
      }
    } catch (e) {
      if (e instanceof SyntaxError) continue;
      throw e;
    }
  }
  opts.onUsage?.(usage);
  const byIndex = <T,>(m: Map<number, T>) => [...m.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
  const toolCalls = byIndex(toolBlocks)
    .filter((t) => t.id && t.name)
    .map((t) => ({ id: t.id, name: t.name, arguments: t.json || "{}" }));
  return { wroteText, stopReason, toolCalls, replay: byIndex(thinkingBlocks) };
}

export async function* sseLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith("data:")) {
          yield trimmed.slice(5).trim();
        }
      }
    }
    if (buffer.trim().startsWith("data:")) {
      yield buffer.trim().slice(5).trim();
    }
  } finally {
    // Close the network stream when iteration ends early (break or abort).
    try {
      await reader.cancel();
    } catch {
      /* already closed */
    }
    reader.releaseLock();
  }
}

/** An error object's words: {message}, a plain string, or whatever it is as JSON. */
function errorText(error: unknown): string {
  if (typeof error === "string") return error;
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === "string" && message ? message : JSON.stringify(error);
}

async function apiError(res: Response): Promise<string> {
  let detail = "";
  try {
    const json = await res.json();
    detail = json.error ? errorText(json.error) : typeof json.message === "string" ? json.message : JSON.stringify(json);
  } catch {
    detail = await res.text().catch(() => "");
  }
  return `API request failed (${res.status}): ${detail || res.statusText}`;
}

/**
 * Drop inline reasoning from a finished response: a leading <think>…</think>
 * block, or everything up to a stray </think> whose opening tag was part of
 * the prompt template (some DeepSeek-R1 builds).
 */
export function stripThinking(text: string): string {
  const lead = text.trimStart();
  const mark = THINK_MARKS.find((m) => lead.toLowerCase().startsWith(m.open));
  if (mark) {
    const end = lead.toLowerCase().indexOf(mark.close);
    if (end >= 0) return lead.slice(end + mark.close.length).trimStart();
  }
  return text.replace(/^\s*[\s\S]*?<\/think(?:ing)?>\s*/i, "");
}

/** Extract the first complete JSON value from a model response. */
export function extractJson(text: string): string {
  text = stripThinking(text);
  // Strip markdown fences if present
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced ? fenced[1] : text;

  const start = candidate.search(/[[{]/);
  if (start === -1) return candidate.trim();
  const open = candidate[start];
  const close = open === "[" ? "]" : "}";
  const end = candidate.lastIndexOf(close);
  if (end === -1 || end < start) return candidate.trim();
  return candidate.slice(start, end + 1).trim();
}
