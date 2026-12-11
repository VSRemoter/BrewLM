/**
 * Where each Audio Overview turn starts in its audio file. Generation joins
 * one clip per turn into a single file and keeps no per-turn timings, so the
 * starts are estimated: the file's real length shared out by each turn's text
 * length, plus a little per turn for the pause between speakers.
 */

/** Characters' worth of time each turn gets on top of its text (the gap between speakers). */
const TURN_GAP_CHARS = 12;

/** Start time (seconds) of every turn, for a file `duration` seconds long. */
export function estimateTurnStarts(turns: readonly { text: string }[], duration: number): number[] {
  if (!turns.length || !(duration > 0)) return turns.map(() => 0);
  const weights = turns.map((t) => t.text.length + TURN_GAP_CHARS);
  const total = weights.reduce((a, b) => a + b, 0);
  const starts: number[] = [];
  let at = 0;
  for (const w of weights) {
    starts.push((at / total) * duration);
    at += w;
  }
  return starts;
}

/** The turn playing at `position` seconds: the last one that has started. */
export function turnAt(starts: readonly number[], position: number): number {
  let i = 0;
  while (i + 1 < starts.length && starts[i + 1] <= position) i++;
  return i;
}
