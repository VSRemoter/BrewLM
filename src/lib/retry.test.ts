import { describe, expect, it } from "vitest";
import { isRetryable, withRetry } from "./retry";

const noWait = async () => {};

describe("isRetryable", () => {
  it("retries rate limits, server errors and dropped connections", () => {
    expect(isRetryable(new Error("HTTP 429"))).toBe(true);
    expect(isRetryable(new Error("HTTP 503 — overloaded"))).toBe(true);
    expect(isRetryable(new Error("API request failed (429): rate limited"))).toBe(true);
    expect(isRetryable(new Error("API request failed (502): bad gateway"))).toBe(true);
    expect(isRetryable(new TypeError("Load failed"))).toBe(true);
    expect(isRetryable(new TypeError("fetch failed"))).toBe(true);
    expect(isRetryable(new Error("The request timed out"))).toBe(true);
  });

  it("gives up at once on a bad key, no credit, a refused request or a cancel", () => {
    expect(isRetryable(new Error("HTTP 401"))).toBe(false);
    expect(isRetryable(new Error("API request failed (402): insufficient credits"))).toBe(false);
    expect(isRetryable(new Error("HTTP 400 — bad audio"))).toBe(false);
    expect(isRetryable(new Error("HTTP 413 — too large"))).toBe(false);
    expect(isRetryable(new DOMException("Aborted", "AbortError"))).toBe(false);
    expect(isRetryable(new Error("this recording couldn't be converted"))).toBe(false);
  });
});

describe("withRetry", () => {
  it("tries again after a blip and returns the answer", async () => {
    let calls = 0;
    const out = await withRetry(
      async () => {
        if (++calls < 3) throw new Error("HTTP 429");
        return "ok";
      },
      { wait: noWait }
    );
    expect(out).toBe("ok");
    expect(calls).toBe(3);
  });

  it("stops after the last delay with the last error", async () => {
    let calls = 0;
    await expect(
      withRetry(
        async () => {
          calls++;
          throw new Error(`HTTP 500 (${calls})`);
        },
        { wait: noWait, delays: [1, 1] }
      )
    ).rejects.toThrow("HTTP 500 (3)");
    expect(calls).toBe(3);
  });

  it("doesn't retry a failure that won't go away", async () => {
    let calls = 0;
    await expect(
      withRetry(
        async () => {
          calls++;
          throw new Error("HTTP 401");
        },
        { wait: noWait }
      )
    ).rejects.toThrow("HTTP 401");
    expect(calls).toBe(1);
  });

  it("waits between attempts", async () => {
    const waits: number[] = [];
    let calls = 0;
    await withRetry(
      async () => {
        if (++calls < 3) throw new Error("HTTP 503");
        return 1;
      },
      { delays: [1000, 4000], wait: async (ms) => void waits.push(ms) }
    );
    expect(waits).toHaveLength(2);
    expect(waits[0]).toBeGreaterThan(800);
    expect(waits[1]).toBeGreaterThan(3200);
  });
});
