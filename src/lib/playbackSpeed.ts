/**
 * One playback speed for every player (Audio Overviews, recordings): the
 * speed pill cycles it, and it's remembered across players and restarts.
 * Kept in localStorage, like the UI zoom: a per-device preference.
 */
import { useSyncExternalStore } from "react";

const KEY = "om.playbackRate";
export const SPEEDS = [1, 1.25, 1.5, 1.75, 2] as const;

function read(): number {
  try {
    const v = Number(localStorage.getItem(KEY));
    return (SPEEDS as readonly number[]).includes(v) ? v : 1;
  } catch {
    return 1;
  }
}

let speed = read();
const listeners = new Set<() => void>();

export function getSpeed(): number {
  return speed;
}

/** The speed after `s` in the cycle 1× → 1.25× → … → 2× → 1×. */
export function nextSpeed(s: number): number {
  const i = (SPEEDS as readonly number[]).indexOf(s);
  return SPEEDS[(i + 1) % SPEEDS.length];
}

export function setSpeed(s: number): void {
  speed = s;
  try {
    localStorage.setItem(KEY, String(s));
  } catch {
    // Private mode or full storage: the speed still applies for this run.
  }
  listeners.forEach((fn) => fn());
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function usePlaybackSpeed(): number {
  return useSyncExternalStore(subscribe, getSpeed);
}

/** "1×", "1.25×", "2×". */
export function speedLabel(s: number): string {
  return `${s}×`;
}
