import { beforeEach, describe, expect, it, vi } from "vitest";

const world = vi.hoisted(() => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
  // What a quit left behind: one link half read, one that had failed.
  store.set(
    "om.links",
    JSON.stringify([
      { id: "old1", notebookId: "nb", url: "https://old.org/1", state: "loading" },
      { id: "old2", notebookId: "nb", url: "https://old.org/2", state: "failed", error: "HTTP 404" },
    ])
  );
  return { store, pages: new Map<string, { ok: () => void; fail: (e: string) => void }>(), added: [] as string[], gone: false };
});
const saved = () => (JSON.parse(world.store.get("om.links") ?? "[]") as { url: string; state: string; error?: string }[]).map((l) => `${l.url} ${l.state}`);

vi.mock("./source", () => ({
  fetchLinkContent: (url: string) =>
    new Promise((resolve, reject) =>
      world.pages.set(url, { ok: () => resolve({ title: `T ${url}`, text: "text", finalUrl: url }), fail: (e) => reject(new Error(e)) })
    ),
}));
vi.mock("./db", () => ({
  notebookExists: async () => !world.gone,
  addSource: async (_nb: string, _t: string, title: string) => {
    world.added.push(title);
    return { id: title };
  },
}));
vi.mock("./rag", () => ({ indexInBackground: vi.fn() }));

import { addLinks, clearLinks, dropLink, retryLink } from "./linkQueue";

const tick = () => new Promise((r) => setTimeout(r, 0));
const idOf = (url: string) => (JSON.parse(world.store.get("om.links")!) as { id: string; url: string }[]).find((l) => l.url === url)!.id;

describe("links added in the background", () => {
  beforeEach(() => {
    world.added.length = 0;
    world.gone = false;
  });

  it("carries on with what a quit cut off, and keeps failures for a retry", async () => {
    addLinks("nb", ["https://new.org"]);
    expect(saved()).toEqual(["https://old.org/1 loading", "https://old.org/2 failed", "https://new.org loading"]);
    world.pages.get("https://old.org/1")!.ok();
    world.pages.get("https://new.org")!.fail("Failed to fetch");
    await tick();
    expect(world.store.get("om.links")).toContain("Couldn't reach that page");
    expect(world.added).toEqual(["T https://old.org/1"]);
    expect(saved()).toEqual(["https://old.org/2 failed", "https://new.org failed"]);
    retryLink(idOf("https://new.org"));
    world.pages.get("https://new.org")!.ok();
    await tick();
    expect(world.added).toContain("T https://new.org");
    clearLinks();
    expect(world.store.has("om.links")).toBe(false);
  });

  it("reads three at once, and one link only once", async () => {
    const urls = ["a", "b", "c", "d"].map((x) => `https://${x}.org`);
    addLinks("nb", urls);
    addLinks("nb", ["https://a.org"]);
    expect(saved()).toEqual(["https://a.org loading", "https://b.org loading", "https://c.org loading", "https://d.org waiting"]);
    world.pages.get("https://b.org")!.ok();
    await tick();
    await tick();
    expect(saved()).toContain("https://d.org loading");
    for (const u of ["a", "c", "d"]) world.pages.get(`https://${u}.org`)!.ok();
    await tick();
    expect(world.added).toHaveLength(4);
    expect(saved()).toEqual([]);
  });

  it("adds nothing for a link that was cancelled, or whose notebook is gone", async () => {
    addLinks("nb", ["https://x.org", "https://y.org"]);
    dropLink(idOf("https://x.org"));
    world.gone = true;
    world.pages.get("https://x.org")!.ok();
    world.pages.get("https://y.org")!.ok();
    await tick();
    expect(world.added).toEqual([]);
    expect(saved()).toEqual([]);
  });
});
