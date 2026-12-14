import { beforeEach, describe, expect, it, vi } from "vitest";

const settings = new Map<string, string>();
vi.mock("./db", () => ({
  getDb: async () => ({ select: async () => [{ ok: 1 }] }),
  getSetting: async (k: string) => settings.get(k) ?? "",
  setSetting: async (k: string, v: string) => void settings.set(k, v),
}));
let made = 0;
vi.mock("./tourSamples", () => ({ createSample: async () => `sample-${++made}` }));

import { beginStops, ensureSample, finishTour, getTour, goToStop, panelFor, parseTour, pickGoal, skipTour, startTourAtLaunch } from "./tour";

const saved = () => parseTour(settings.get("tour") ?? "");

beforeEach(() => settings.clear());

describe("setup tour", () => {
  it("welcomes someone new, once, until they choose", async () => {
    await startTourAtLaunch({ empty: true, hold: false });
    expect(getTour().view.at).toBe("welcome");
    await startTourAtLaunch({ empty: true, hold: false }); // quit without choosing
    expect(getTour().view.at).toBe("welcome");
    await skipTour();
    expect(saved()?.status).toBe("skipped");
    await startTourAtLaunch({ empty: true, hold: false });
    expect(getTour().view.at).toBe("off");
  });

  it("never interrupts people who already had BrewLM, even after they empty it", async () => {
    await startTourAtLaunch({ empty: false, hold: false });
    expect(getTour().view.at).toBe("off");
    expect(saved()?.status).toBe("existing");
    await startTourAtLaunch({ empty: true, hold: false });
    expect(getTour().view.at).toBe("off");
  });

  it("waits for next time when a shared notebook is opening", async () => {
    await startTourAtLaunch({ empty: true, hold: true });
    expect(getTour().view.at).toBe("off");
    await startTourAtLaunch({ empty: true, hold: false });
    expect(getTour().view.at).toBe("welcome");
  });

  it("stays finished when a replay is skipped", async () => {
    await startTourAtLaunch({ empty: true, hold: false });
    await finishTour();
    await skipTour();
    expect(saved()?.status).toBe("done");
  });

  it("reuses the sample for the same goal, and makes another for a new one", async () => {
    await startTourAtLaunch({ empty: true, hold: false });
    await pickGoal("exam");
    const first = await ensureSample("exam", false);
    expect(await ensureSample("exam", false)).toBe(first);
    await pickGoal("work");
    const second = await ensureSample("work", false);
    expect(second).not.toBe(first);
    // Both are remembered as samples, so neither counts as the user's own.
    expect(Object.values(saved()!.samples)).toEqual([first, second]);
    expect(await ensureSample("exam", false)).toBe(first);
  });

  it("asks only the sample notebook to show a panel", () => {
    beginStops("a");
    goToStop("studio");
    expect(panelFor(getTour().view, "a")).toBe("studio");
    expect(panelFor(getTour().view, "b")).toBeNull();
  });

  it("ignores a damaged record", () => {
    expect(parseTour("{")).toBeNull();
    expect(parseTour('{"status":"??"}')).toBeNull();
    expect(parseTour('{"status":"done","goal":"x"}')).toEqual({ status: "done", goal: undefined, samples: {}, listHidden: false });
  });
});
