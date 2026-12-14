/**
 * "Connect OpenRouter": sign in on openrouter.ai and come back with a key, so
 * nobody has to find, copy and paste one. This is OpenRouter's OAuth PKCE
 * flow: the app makes up a secret (the verifier), sends only its hash along
 * with the user, and swaps the code they come back with for a key.
 *
 * Desktop: the browser returns to a one-off listener on this computer
 * (src-tauri/src/oauth.rs). Web, or when that can't start: OpenRouter shows a
 * code, which the user pastes.
 */
import { platform } from "../platform";

const AUTH_PAGE = "https://openrouter.ai/auth";
const API = "https://openrouter.ai/api/v1";
export const OPENROUTER_CREDITS = "https://openrouter.ai/settings/credits";

function base64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const secret = (bytes: number) => base64Url(crypto.getRandomValues(new Uint8Array(bytes)));

export async function challengeFor(verifier: string): Promise<string> {
  return base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}

export function authUrl(opts: { challenge: string; callbackUrl?: string; state?: string }): string {
  const q = new URLSearchParams();
  if (opts.callbackUrl) q.set("callback_url", opts.callbackUrl);
  q.set("code_challenge", opts.challenge);
  q.set("code_challenge_method", "S256");
  q.set("key_label", "BrewLM");
  if (opts.state) q.set("state", opts.state);
  return `${AUTH_PAGE}?${q}`;
}

/** What the user pasted: the code alone, or a whole address holding `code=…`. */
export function pastedCode(text: string): string {
  const t = text.trim();
  const m = /[?&]code=([^&\s#]+)/.exec(t);
  return m ? decodeURIComponent(m[1]) : t;
}

async function exchange(code: string, verifier: string): Promise<string> {
  const res = await platform.fetch(`${API}/auth/keys`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: "S256" }),
  });
  if (!res.ok)
    throw new Error(
      res.status === 403 || res.status === 400
        ? "OpenRouter didn't accept that code. It may have expired. Please try connecting again."
        : `OpenRouter couldn't finish connecting (error ${res.status}). Please try again in a moment.`
    );
  const { key } = (await res.json()) as { key?: string };
  if (!key) throw new Error("OpenRouter didn't send a key back. Please try connecting again.");
  return key;
}

export interface ConnectAttempt {
  /** The sign-in page, to open again if the browser didn't. */
  url: string;
  /** True: the user has to paste the code OpenRouter shows. False: the browser brings it back by itself. */
  needsCode: boolean;
  /** The key, once the browser came back (never settles when `needsCode`). */
  key: Promise<string>;
  /** Finish with a pasted code instead. */
  withCode(text: string): Promise<string>;
  cancel(): void;
}

/** Start connecting and open the sign-in page. `paste`: show a code instead of coming back by itself. */
export async function connectOpenRouter(paste = false): Promise<ConnectAttempt> {
  const verifier = secret(32);
  const challenge = await challengeFor(verifier);
  const state = secret(16);
  const waiting = paste ? null : await platform.oauth?.(state).catch(() => null);
  const url = authUrl({ challenge, callbackUrl: waiting?.callbackUrl, state: waiting ? state : undefined });
  const attempt: ConnectAttempt = {
    url,
    needsCode: !waiting,
    key: waiting ? waiting.code.then((c) => exchange(c, verifier)) : new Promise(() => {}),
    withCode: (text) => exchange(pastedCode(text), verifier),
    cancel: () => waiting?.cancel(),
  };
  await platform.openUrl(url);
  return attempt;
}

/** Whether this OpenRouter account has never paid, so most models would refuse to answer; null when unknown. */
export async function needsCredit(key: string): Promise<boolean | null> {
  try {
    const res = await platform.fetch(`${API}/key`, { headers: { Authorization: `Bearer ${key}` } });
    if (!res.ok) return null;
    const free = ((await res.json()) as { data?: { is_free_tier?: boolean } }).data?.is_free_tier;
    return typeof free === "boolean" ? free : null;
  } catch {
    return null;
  }
}

export type KeyProvider = "openrouter" | "openai" | "anthropic";

/** Whose key this is, from how it starts; null when it isn't one BrewLM knows. */
export function keyProvider(key: string): KeyProvider | null {
  const k = key.trim();
  if (k.length < 20 || /\s/.test(k)) return null;
  if (k.startsWith("sk-or-")) return "openrouter";
  if (k.startsWith("sk-ant-")) return "anthropic";
  return k.startsWith("sk-") ? "openai" : null;
}

const CHECK: Record<KeyProvider, (key: string) => [string, Record<string, string>]> = {
  openrouter: (k) => [`${API}/key`, { Authorization: `Bearer ${k}` }],
  openai: (k) => ["https://api.openai.com/v1/models", { Authorization: `Bearer ${k}` }],
  anthropic: (k) => [
    "https://api.anthropic.com/v1/models",
    { "x-api-key": k, "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true" },
  ],
};

/** Ask the provider whether the key works: "unknown" when it couldn't be asked (offline, an outage). */
export async function checkKey(provider: KeyProvider, key: string): Promise<"ok" | "refused" | "unknown"> {
  const [url, headers] = CHECK[provider](key.trim());
  try {
    const res = await platform.fetch(url, { headers });
    if (res.ok) return "ok";
    // 403 can be a key limited to some endpoints, which still chats.
    return res.status === 401 ? "refused" : "unknown";
  } catch {
    return "unknown";
  }
}
