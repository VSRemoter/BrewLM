/**
 * Retrying the network steps of long jobs (embedding a textbook, taking notes
 * on it, transcribing a lecture). One rate limit or dropped connection used
 * to throw away the whole job; now the failed step is tried again after a
 * short wait, and only a failure that won't go away (a bad key, a refused
 * request) ends it at once.
 */

/** Waits before the 2nd, 3rd… attempt. */
export const RETRY_DELAYS_MS = [1500, 5000];

/**
 * Whether an error is worth another try: dropped connections, timeouts, rate
 * limits and server errors are; a bad key, no credit, a refused or too-large
 * request, and a cancel are not.
 */
export function isRetryable(e: unknown): boolean {
  if (e instanceof DOMException && e.name === "AbortError") return false;
  const msg = e instanceof Error ? e.message : String(e ?? "");
  if (/\bAbortError\b|cancel/i.test(msg)) return false;
  // "HTTP 429 — …" (media.ts) or "API request failed (429): …" (llm.ts).
  const status = /\bHTTP (\d{3})\b/.exec(msg)?.[1] ?? /\bfailed \((\d{3})\)/.exec(msg)?.[1];
  if (status) {
    const n = Number(status);
    return n === 408 || n === 409 || n === 425 || n === 429 || n >= 500;
  }
  // No status: a network failure or timeout — or a plain refusal worded for people.
  return /network|fetch|load failed|empty response|timed? ?out|timeout|connect|socket|reset|ECONN|EAI_AGAIN|temporar|overloaded|rate.?limit|too many requests|unavailable/i.test(msg);
}

/** `ms` milliseconds, ended early (with an AbortError) by `signal`. */
export function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException("Aborted", "AbortError"));
    const t = setTimeout(done, ms);
    function done() {
      signal?.removeEventListener("abort", stop);
      resolve();
    }
    function stop() {
      clearTimeout(t);
      reject(new DOMException("Aborted", "AbortError"));
    }
    signal?.addEventListener("abort", stop, { once: true });
  });
}

export interface RetryOptions {
  /** Waits between attempts (default RETRY_DELAYS_MS: three attempts in all). */
  delays?: number[];
  signal?: AbortSignal;
  /** Which errors get another try (default isRetryable). */
  retryable?: (e: unknown) => boolean;
  /** For tests: how to wait. */
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** `fn`, tried again after each delay while it fails with a retryable error. */
export async function withRetry<T>(fn: (attempt: number) => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const delays = opts.delays ?? RETRY_DELAYS_MS;
  const retryable = opts.retryable ?? isRetryable;
  const wait = opts.wait ?? pause;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (e) {
      if (attempt >= delays.length || opts.signal?.aborted || !retryable(e)) throw e;
      await wait(delays[attempt] * (0.85 + Math.random() * 0.3), opts.signal);
    }
  }
}
