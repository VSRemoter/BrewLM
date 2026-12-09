/**
 * What's happening to each source right now, for the Sources list: a
 * recording being prepared or transcribed, a book being indexed, or a step
 * that failed and can be retried. Kept in memory: the work itself runs in
 * this app session (a source left half-added by a quit says so on its own,
 * see RECORDING_PENDING in ingest.ts).
 */
import { useSyncExternalStore } from "react";

export type SourceStatus =
  /** Work under way; `progress` is 0–1 when known. */
  | { kind: "working"; label: string; progress?: number }
  /** A step that failed; `retry` says which one the Retry button runs (none: the file must be added again). */
  | { kind: "failed"; message: string; retry?: SourceAction; actionLabel?: string }
  /** Usable, but with a caveat (e.g. keyword search only), and maybe a step to run. */
  | { kind: "note"; message: string; retry?: SourceAction; actionLabel?: string };

/** What a source's button runs: transcribe it, index it, or read its scanned pages and figures. */
export type SourceAction = "transcribe" | "index" | "visuals";

const statuses = new Map<string, SourceStatus>();
let snapshot: ReadonlyMap<string, SourceStatus> = new Map();
const listeners = new Set<() => void>();
/** Notebooks whose sources a background job just changed in the database. */
const changeListeners = new Set<(notebookId: string) => void>();

function emit() {
  snapshot = new Map(statuses);
  for (const fn of listeners) fn();
}

export function setSourceStatus(id: string, status: SourceStatus | null): void {
  const prev = statuses.get(id);
  if (!status) {
    if (!prev) return;
    statuses.delete(id);
  } else {
    // Progress ticks that round to the same percent aren't worth a render.
    if (
      prev?.kind === "working" &&
      status.kind === "working" &&
      prev.label === status.label &&
      Math.round((prev.progress ?? -1) * 100) === Math.round((status.progress ?? -1) * 100)
    )
      return;
    statuses.set(id, status);
  }
  emit();
}

export function sourceStatus(id: string): SourceStatus | undefined {
  return statuses.get(id);
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Every source's status, re-rendering on each change. */
export function useSourceStatuses(): ReadonlyMap<string, SourceStatus> {
  return useSyncExternalStore(subscribe, () => snapshot, () => snapshot);
}

/** Tell open views that a background job changed this notebook's sources. */
export function announceSourcesChanged(notebookId: string): void {
  for (const fn of changeListeners) fn(notebookId);
}

/** Hear about sources changed by background jobs. Returns the unsubscribe. */
export function onSourcesChanged(fn: (notebookId: string) => void): () => void {
  changeListeners.add(fn);
  return () => changeListeners.delete(fn);
}
