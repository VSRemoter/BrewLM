// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";

vi.mock("../../platform", () => ({ platform: { kind: "web" } }));
vi.mock("../../lib/db", () => ({}));
vi.mock("../ui", () => ({}));
import { placeCard } from "./TourGuide";

const card = { w: 336, h: 200 };
const inside = (p: { left: number; top: number }, v: { w: number; h: number }) =>
  p.left >= 12 && p.top >= 12 && p.left + card.w <= v.w - 12 && p.top + card.h <= v.h - 12;

describe("tour card placement", () => {
  const view = { w: 1280, h: 800 };
  it("keeps clear of what it points at", () => {
    expect(placeCard(view, { x: 570, y: 200, w: 150, h: 20 }, card, false).top).toBeGreaterThan(220); // under a label
    expect(placeCard(view, { x: 300, y: 700, w: 660, h: 50 }, card, false).top + card.h).toBeLessThan(700); // over the question box
    expect(placeCard(view, { x: 0, y: 48, w: 260, h: 460 }, card, false).left).toBeGreaterThan(260); // beside a panel
  });
  it("stays on screen for any target, on a computer and a phone", () => {
    for (const v of [view, { w: 375, h: 700 }, { w: 1024, h: 500 }])
      for (const a of [null, { x: 0, y: 0, w: v.w, h: v.h }, { x: v.w - 40, y: v.h - 30, w: 40, h: 30 }, { x: 0, y: 0, w: 20, h: 20 }])
        for (const narrow of [true, false]) expect(inside(placeCard(v, a, card, narrow), v), JSON.stringify({ v, a, narrow })).toBe(true);
  });
});
