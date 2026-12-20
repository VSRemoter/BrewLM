/**
 * Links being added to notebooks, read in the background: the Add links window
 * closes at once, and the Sources list shows each link until its page is in.
 * The list is kept on this device, so links cut off by a quit carry on when
 * their notebook is next opened, and one that failed waits to be retried.
 */
import { useMemo, useSyncExternalStore } from "react";
import { addSource, notebookExists } from "./db";
import { indexInBackground } from "./rag";
import { fetchLinkContent } from "./source";
import { announceSourcesChanged } from "./sourceStatus";

export interface PendingLink {
  id: string;
  notebookId: string;
  url: string;
  state: "waiting" | "loading" | "failed";
  error?: string;
}

const KEY = "om.links";
/** Links read at once: enough to be quick without hammering anything. */
const LANES = 3;
/** A site that never finishes answering gives up its place after this long. */
const TIMEOUT_MS = 180_000;

let links: PendingLink[] = load();
let running = 0;
const listeners = new Set<() => void>();

function load(): PendingLink[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    if (!Array.isArray(saved)) return [];
    return saved
      .filter((l): l is PendingLink => !!l && typeof l.id === "string" && typeof l.notebookId === "string" && typeof l.url === "string")
      .map((l) => (l.state === "failed" ? l : { id: l.id, notebookId: l.notebookId, url: l.url, state: "waiting" as const }));
  } catch {
    return [];
  }
}

function set(next: PendingLink[]): void {
  links = next;
  try {
    if (links.length) localStorage.setItem(KEY, JSON.stringify(links));
    else localStorage.removeItem(KEY);
  } catch {
    /* private window or full: the list still works until a quit */
  }
  for (const fn of listeners) fn();
}

const patch = (id: string, change: Partial<PendingLink>) => set(links.map((l) => (l.id === id ? { ...l, ...change } : l)));

/** Start reading these links into the notebook. One already on its way isn't added twice. */
export function addLinks(notebookId: string, urls: string[]): void {
  const here = links.filter((l) => l.notebookId === notebookId);
  const fresh = urls.filter((u) => !here.some((l) => l.url === u && l.state !== "failed"));
  set([
    ...links.filter((l) => !(l.notebookId === notebookId && l.state === "failed" && fresh.includes(l.url))),
    ...fresh.map((url) => ({ id: crypto.randomUUID(), notebookId, url, state: "waiting" as const })),
  ]);
  pump();
}

export function retryLink(id: string): void {
  patch(id, { state: "waiting", error: undefined });
  pump();
}

/** Take a link off the list. One being read is dropped when its page arrives. */
export function dropLink(id: string): void {
  set(links.filter((l) => l.id !== id));
}

/** Forget every link (the device is being erased). */
export function clearLinks(): void {
  set([]);
}

/** Fill the free lanes with waiting links. */
function pump(): void {
  while (running < LANES) {
    const next = links.find((l) => l.state === "waiting");
    if (!next) return;
    running++;
    patch(next.id, { state: "loading" });
    void read(next).finally(() => {
      running--;
      pump();
    });
  }
}

/** What went wrong, in words: a browser's own network errors only say "Failed to fetch" or "Load failed". */
function why(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return /^(failed to fetch|load failed|networkerror)|error sending request/i.test(msg)
    ? "Couldn't reach that page. Check the link and your connection."
    : msg;
}

async function read(link: PendingLink): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const page = await Promise.race([
      fetchLinkContent(link.url),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("That page took too long to load.")), TIMEOUT_MS);
      }),
    ]);
    // Taken off the list, or its notebook deleted, while it loaded.
    if (!links.some((l) => l.id === link.id)) return;
    if (!(await notebookExists(link.notebookId))) return dropLink(link.id);
    const src = await addSource(link.notebookId, "link", page.title, page.text, page.finalUrl);
    dropLink(link.id);
    announceSourcesChanged(link.notebookId);
    indexInBackground([src]);
  } catch (e) {
    patch(link.id, { state: "failed", error: why(e) });
  } finally {
    clearTimeout(timer);
  }
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  // A notebook is open: links left over from last time carry on.
  queueMicrotask(pump);
  return () => listeners.delete(fn);
}

/** The links on their way into this notebook, and the ones that couldn't be read. */
export function usePendingLinks(notebookId: string): PendingLink[] {
  const all = useSyncExternalStore(subscribe, () => links, () => links);
  return useMemo(() => all.filter((l) => l.notebookId === notebookId), [all, notebookId]);
}
