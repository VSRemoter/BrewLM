/**
 * SVG path data → PDF path operators, with every point passed through an
 * affine matrix on the way (so the caller can place, scale and flip it).
 * Covers the whole path syntax; quadratic curves become cubic ones and arcs
 * become cubic segments, since PDF only has those.
 */
import { n } from "./writer";

/** [a, b, c, d, e, f]: x' = a·x + c·y + e, y' = b·x + d·y + f (SVG and PDF order). */
export type Matrix = [number, number, number, number, number, number];

export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

/** The matrix that applies `inner` first, then `outer`. */
export function multiply(outer: Matrix, inner: Matrix): Matrix {
  const [a, b, c, d, e, f] = outer;
  const [A, B, C, D, E, F] = inner;
  return [a * A + c * B, b * A + d * B, a * C + c * D, b * C + d * D, a * E + c * F + e, b * E + d * F + f];
}

export const apply = (m: Matrix, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

/** An SVG transform attribute ("translate(1,2) scale(0.5)") as one matrix. */
export function parseTransform(t: string | undefined): Matrix {
  let m: Matrix = IDENTITY;
  if (!t) return m;
  const re = /(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)/g;
  for (let x = re.exec(t); x; x = re.exec(t)) {
    const v = x[2].split(/[\s,]+/).filter(Boolean).map(Number);
    let k: Matrix = IDENTITY;
    switch (x[1]) {
      case "matrix":
        if (v.length === 6) k = v as Matrix;
        break;
      case "translate":
        k = [1, 0, 0, 1, v[0] ?? 0, v[1] ?? 0];
        break;
      case "scale":
        k = [v[0] ?? 1, 0, 0, v[1] ?? v[0] ?? 1, 0, 0];
        break;
      case "rotate": {
        const r = ((v[0] ?? 0) * Math.PI) / 180;
        const [cx, cy] = [v[1] ?? 0, v[2] ?? 0];
        k = multiply(multiply([1, 0, 0, 1, cx, cy], [Math.cos(r), Math.sin(r), -Math.sin(r), Math.cos(r), 0, 0]), [1, 0, 0, 1, -cx, -cy]);
        break;
      }
      case "skewX":
        k = [1, 0, Math.tan(((v[0] ?? 0) * Math.PI) / 180), 1, 0, 0];
        break;
      case "skewY":
        k = [1, Math.tan(((v[0] ?? 0) * Math.PI) / 180), 0, 1, 0, 0];
        break;
    }
    if (v.every(Number.isFinite)) m = multiply(m, k);
  }
  return m;
}

const ARGS: Record<string, number> = { m: 2, l: 2, h: 1, v: 1, c: 6, s: 4, q: 4, t: 2, a: 7, z: 0 };

/** The path's commands with their numbers, in order. */
function tokens(d: string): { cmd: string; args: number[] }[] {
  const out: { cmd: string; args: number[] }[] = [];
  const re = /([MmLlHhVvCcSsQqTtAaZz])|(-?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)/g;
  let cmd = "";
  let args: number[] = [];
  const push = () => {
    if (!cmd) return;
    const k = ARGS[cmd.toLowerCase()];
    if (k === 0) {
      out.push({ cmd, args: [] });
      return;
    }
    // Repeated argument groups repeat the command (a moveto's extra pairs are linetos).
    for (let i = 0; i + k <= args.length; i += k) {
      const c = i > 0 && cmd.toLowerCase() === "m" ? (cmd === "m" ? "l" : "L") : cmd;
      out.push({ cmd: c, args: args.slice(i, i + k) });
    }
  };
  for (let m = re.exec(d); m; m = re.exec(d)) {
    if (m[1]) {
      push();
      cmd = m[1];
      args = [];
      if (cmd === "z" || cmd === "Z") {
        push();
        cmd = "";
      }
    } else args.push(parseFloat(m[2]));
  }
  push();
  return out;
}

/** An arc as cubic curves (SVG's endpoint form, per the spec's conversion). */
function arcToCubics(x1: number, y1: number, rx: number, ry: number, angle: number, large: number, sweep: number, x2: number, y2: number): number[][] {
  if (rx === 0 || ry === 0) return [[x1, y1, x2, y2, x2, y2]];
  const phi = (angle * Math.PI) / 180;
  const cos = Math.cos(phi);
  const sin = Math.sin(phi);
  const dx = (x1 - x2) / 2;
  const dy = (y1 - y2) / 2;
  const xp = cos * dx + sin * dy;
  const yp = -sin * dx + cos * dy;
  rx = Math.abs(rx);
  ry = Math.abs(ry);
  const lambda = (xp * xp) / (rx * rx) + (yp * yp) / (ry * ry);
  if (lambda > 1) {
    rx *= Math.sqrt(lambda);
    ry *= Math.sqrt(lambda);
  }
  const sign = large === sweep ? -1 : 1;
  const num = rx * rx * ry * ry - rx * rx * yp * yp - ry * ry * xp * xp;
  const co = sign * Math.sqrt(Math.max(0, num / (rx * rx * yp * yp + ry * ry * xp * xp)));
  const cxp = (co * rx * yp) / ry;
  const cyp = (-co * ry * xp) / rx;
  const cx = cos * cxp - sin * cyp + (x1 + x2) / 2;
  const cy = sin * cxp + cos * cyp + (y1 + y2) / 2;
  const ang = (ux: number, uy: number, vx: number, vy: number) => {
    const a = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
    return a;
  };
  const t1 = ang(1, 0, (xp - cxp) / rx, (yp - cyp) / ry);
  let dt = ang((xp - cxp) / rx, (yp - cyp) / ry, (-xp - cxp) / rx, (-yp - cyp) / ry);
  if (!sweep && dt > 0) dt -= 2 * Math.PI;
  if (sweep && dt < 0) dt += 2 * Math.PI;
  const segs = Math.ceil(Math.abs(dt) / (Math.PI / 2));
  const out: number[][] = [];
  const delta = dt / segs;
  const kappa = (4 / 3) * Math.tan(delta / 4);
  let t = t1;
  for (let i = 0; i < segs; i++) {
    const c1 = Math.cos(t);
    const s1 = Math.sin(t);
    const c2 = Math.cos(t + delta);
    const s2 = Math.sin(t + delta);
    const pt = (px: number, py: number) => [cos * rx * px - sin * ry * py + cx, sin * rx * px + cos * ry * py + cy];
    const [ax, ay] = pt(c1 - kappa * s1, s1 + kappa * c1);
    const [bx, by] = pt(c2 + kappa * s2, s2 - kappa * c2);
    const [ex, ey] = pt(c2, s2);
    out.push([ax, ay, bx, by, ex, ey]);
    t += delta;
  }
  return out;
}

/** The path as PDF operators (m, l, c, h), every point through `m`. Painting is left to the caller. */
export function pathOps(d: string, m: Matrix = IDENTITY): string {
  const out: string[] = [];
  let x = 0;
  let y = 0;
  let sx = 0;
  let sy = 0;
  /** The last control point, for S and T. */
  let cx = 0;
  let cy = 0;
  let prev = "";
  const P = (px: number, py: number) => {
    const [a, b] = apply(m, px, py);
    return `${n(a)} ${n(b)}`;
  };
  for (const { cmd, args } of tokens(d)) {
    const rel = cmd === cmd.toLowerCase() && cmd !== "z";
    const ox = rel ? x : 0;
    const oy = rel ? y : 0;
    const c = cmd.toLowerCase();
    switch (c) {
      case "m":
        x = ox + args[0];
        y = oy + args[1];
        sx = x;
        sy = y;
        out.push(`${P(x, y)} m`);
        break;
      case "l":
        x = ox + args[0];
        y = oy + args[1];
        out.push(`${P(x, y)} l`);
        break;
      case "h":
        x = ox + args[0];
        out.push(`${P(x, y)} l`);
        break;
      case "v":
        y = oy + args[0];
        out.push(`${P(x, y)} l`);
        break;
      case "c": {
        const [x1, y1, x2, y2, ex, ey] = [ox + args[0], oy + args[1], ox + args[2], oy + args[3], ox + args[4], oy + args[5]];
        out.push(`${P(x1, y1)} ${P(x2, y2)} ${P(ex, ey)} c`);
        [cx, cy, x, y] = [x2, y2, ex, ey];
        break;
      }
      case "s": {
        const [x1, y1] = /[cs]/.test(prev) ? [2 * x - cx, 2 * y - cy] : [x, y];
        const [x2, y2, ex, ey] = [ox + args[0], oy + args[1], ox + args[2], oy + args[3]];
        out.push(`${P(x1, y1)} ${P(x2, y2)} ${P(ex, ey)} c`);
        [cx, cy, x, y] = [x2, y2, ex, ey];
        break;
      }
      case "q":
      case "t": {
        const [qx, qy] = c === "q" ? [ox + args[0], oy + args[1]] : /[qt]/.test(prev) ? [2 * x - cx, 2 * y - cy] : [x, y];
        const [ex, ey] = c === "q" ? [ox + args[2], oy + args[3]] : [ox + args[0], oy + args[1]];
        // A quadratic curve as a cubic one: controls two thirds of the way to the quadratic's.
        out.push(`${P(x + (2 / 3) * (qx - x), y + (2 / 3) * (qy - y))} ${P(ex + (2 / 3) * (qx - ex), ey + (2 / 3) * (qy - ey))} ${P(ex, ey)} c`);
        [cx, cy, x, y] = [qx, qy, ex, ey];
        break;
      }
      case "a": {
        const ex = ox + args[5];
        const ey = oy + args[6];
        for (const seg of arcToCubics(x, y, args[0], args[1], args[2], args[3], args[4], ex, ey)) out.push(`${P(seg[0], seg[1])} ${P(seg[2], seg[3])} ${P(seg[4], seg[5])} c`);
        x = ex;
        y = ey;
        break;
      }
      case "z":
        out.push("h");
        x = sx;
        y = sy;
        break;
    }
    prev = c;
  }
  return out.join(" ");
}
