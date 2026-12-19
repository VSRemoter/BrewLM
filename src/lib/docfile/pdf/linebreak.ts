/**
 * Breaking a paragraph into lines the way TeX does (Knuth and Plass): every
 * way of breaking it is weighed at once, so spacing stays even from line to
 * line instead of one loose line after a run of tight ones. Boxes are
 * unbreakable pieces (word parts, math), glue is stretchable space, and
 * penalties are possible breaks with a cost (a hyphen, a forced break).
 */

export interface Box<T> {
  t: "box";
  w: number;
  v: T;
}
export interface Glue<T> {
  t: "glue";
  w: number;
  stretch: number;
  shrink: number;
  v?: T;
}
export interface Penalty<T> {
  t: "pen";
  /** Width added when the line breaks here (a hyphen). */
  w: number;
  p: number;
  /** A hyphen: two in a row cost extra. */
  flagged: boolean;
  v?: T;
}
export type Item<T> = Box<T> | Glue<T> | Penalty<T>;

export const INF = 10000;

export interface BreakOptions {
  /** The worst badness a line may have (TeX's \tolerance: 100 = glue stretched fully). */
  tolerance: number;
  /** Extra stretch on every line (ragged text: the space at its open end). */
  lineStretch?: number;
  /** Extra cost for consecutive hyphenated lines, and for very different tightness on neighbouring lines. */
  doubleHyphen?: number;
  adjacent?: number;
  linePenalty?: number;
}

export interface Line {
  /** Index of the item the line breaks at (its last item is just before; glue there is dropped). */
  end: number;
  /** How far the glue stretched (>0) or shrank (<0), as a fraction of what it can. */
  ratio: number;
}

interface Node {
  pos: number;
  line: number;
  fitness: number;
  w: number;
  y: number;
  z: number;
  demerits: number;
  ratio: number;
  prev: Node | null;
}

/**
 * The best breaks, or null when no set of lines fits within the tolerance
 * (the caller tries again more loosely). `width(n)` is line n's width.
 */
export function breakLines<T>(items: Item<T>[], width: (line: number) => number, o: BreakOptions): Line[] | null {
  const lineStretch = o.lineStretch ?? 0;
  const dbl = o.doubleHyphen ?? 3000;
  const adj = o.adjacent ?? 3000;
  const lp = o.linePenalty ?? 10;
  // Running sums of widths, stretch and shrink up to each item.
  let sw = 0;
  let sy = 0;
  let sz = 0;
  let active: Node[] = [{ pos: 0, line: 0, fitness: 1, w: 0, y: 0, z: 0, demerits: 0, ratio: 0, prev: null }];

  const ratioFor = (a: Node, item: Item<T>): number => {
    let w = sw - a.w;
    if (item.t === "pen") w += item.w;
    const target = width(a.line);
    if (w < target) {
      const stretch = sy - a.y + lineStretch;
      return stretch > 0 ? (target - w) / stretch : INF;
    }
    if (w > target) {
      const shrink = sz - a.z;
      return shrink > 0 ? (target - w) / shrink : -INF;
    }
    return 0;
  };

  /** Sums after a break at i: the glue and penalties right after it are dropped. */
  const after = (i: number) => {
    let w = sw;
    let y = sy;
    let z = sz;
    for (let j = i; j < items.length; j++) {
      const it = items[j];
      if (it.t === "box") break;
      if (it.t === "glue") {
        w += it.w;
        y += it.stretch;
        z += it.shrink;
      } else if (it.p === -INF && j > i) break;
    }
    return { w, y, z };
  };

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const legal = item.t === "pen" ? item.p < INF : item.t === "glue" && i > 0 && items[i - 1].t === "box";
    if (legal) {
      const best: (Node | null)[] = [null, null, null, null];
      const bestD = [Infinity, Infinity, Infinity, Infinity];
      const next: Node[] = [];
      for (const a of active) {
        const r = ratioFor(a, item);
        const forced = item.t === "pen" && item.p === -INF;
        if (r < -1 || forced) {
          // Too tight from here on (or a forced break): this start can't reach further.
        } else next.push(a);
        const bad = r >= INF ? INF * 100 : 100 * Math.abs(r) ** 3;
        if (r >= -1 && bad <= o.tolerance) {
          const p = item.t === "pen" ? item.p : 0;
          let d = (lp + bad) ** 2;
          if (p >= 0) d += p * p;
          else if (p > -INF) d -= p * p;
          const fl = item.t === "pen" && item.flagged;
          const prevItem = items[a.pos];
          if (fl && a.pos > 0 && prevItem?.t === "pen" && prevItem.flagged) d += dbl;
          const fitness = r < -0.5 ? 0 : r <= 0.5 ? 1 : r <= 1 ? 2 : 3;
          if (Math.abs(fitness - a.fitness) > 1) d += adj;
          d += a.demerits;
          if (d < bestD[fitness]) {
            bestD[fitness] = d;
            best[fitness] = { pos: i, line: a.line + 1, fitness, w: 0, y: 0, z: 0, demerits: d, ratio: r, prev: a };
          }
        }
      }
      active = next;
      const s = after(i);
      for (const b of best) {
        if (!b) continue;
        b.w = s.w;
        b.y = s.y;
        b.z = s.z;
        active.push(b);
      }
      if (!active.length) return null;
    }
    if (item.t === "box") sw += item.w;
    else if (item.t === "glue") {
      sw += item.w;
      sy += item.stretch;
      sz += item.shrink;
    }
  }
  // The paragraph ends with a forced break: the best node there wins.
  let end: Node | null = null;
  for (const a of active) if (a.pos === items.length - 1 && (!end || a.demerits < end.demerits)) end = a;
  if (!end) return null;
  const lines: Line[] = [];
  for (let nd: Node | null = end; nd && nd.prev; nd = nd.prev) lines.unshift({ end: nd.pos, ratio: nd.ratio });
  return lines;
}
