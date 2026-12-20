import { describe, expect, it, vi } from "vitest";

vi.mock("./db", () => ({ setSetting: vi.fn() }));
vi.mock("../platform", () => ({ platform: { kind: "desktop", setAppIcon: vi.fn() } }));

import {
  DEFAULT_LOOK_PREFS,
  DEFAULT_STYLE,
  FEEL_STOPS,
  feelIndex,
  parseLookPrefs,
  sanitizeCss,
} from "./look";
import { APP_ICONS, iconSvgFor, parseAppIcon } from "./appIcon";
import { isNotebookColor, notebookTintStyle } from "./notebookColors";
import { COVER_STYLES } from "./covers";

describe("look prefs", () => {
  it("a fresh install looks like it always did", () => {
    expect(parseLookPrefs("")).toEqual(DEFAULT_LOOK_PREFS);
    expect(DEFAULT_STYLE).toMatchObject({ shape: "soft", density: "cozy", leading: "normal", width: "medium" });
  });

  it("keeps what's valid and drops the rest", () => {
    const p = parseLookPrefs(
      JSON.stringify({ shape: "round", density: "huge", readFont: "serif", codeFont: "nope", darkTheme: "midnight", contrast: true, focusRings: "yes" })
    );
    expect(p.shape).toBe("round");
    expect(p.density).toBe("cozy");
    expect(p.readFont).toBe("serif");
    expect(p.codeFont).toBe("default");
    expect(p.darkTheme).toBe("midnight");
    expect(p.contrast).toBe(true);
    expect(p.focusRings).toBe(false);
  });

  it("survives garbage", () => {
    expect(parseLookPrefs("{not json")).toEqual(DEFAULT_LOOK_PREFS);
    expect(parseLookPrefs("[1,2]")).toEqual(DEFAULT_LOOK_PREFS);
  });
});

describe("settings from versions with Looks", () => {
  it("keep every detail the picked Look set", () => {
    const p = parseLookPrefs(
      JSON.stringify({ ...DEFAULT_STYLE, lookId: "study", leading: "airy", readFont: "serif", chatStyle: "transcript", codeTheme: "sepia" })
    );
    expect(p).toMatchObject({ leading: "airy", readFont: "serif", chatStyle: "transcript", codeTheme: "sepia" });
    expect(p).not.toHaveProperty("lookId");
  });
});

describe("feel slider", () => {
  it("each stop is found again, and a mix is no stop", () => {
    FEEL_STOPS.forEach((f, i) => expect(feelIndex(f)).toBe(i));
    expect(feelIndex(DEFAULT_STYLE)).toBe(2);
    expect(feelIndex({ shape: "sharp", density: "roomy", leading: "tight", width: "full" })).toBe(-1);
  });
});

describe("custom CSS", () => {
  it("keeps ordinary rules", () => {
    expect(sanitizeCss(".md h2 { color: var(--color-accent); }")).toBe(".md h2 { color: var(--color-accent); }");
  });

  it("takes out anything that could load from the network", () => {
    const evil = [
      "@import 'https://x.test/a.css';",
      "body { background: url(https://x.test/p.png) }",
      "body { background: URL ( 'https://x.test' ) }",
      "body { background: u\\72 l(https://x.test) }",
      "body { background: ur/**/l(https://x.test) }",
      "body { background-image: image-set('https://x.test/a.png' 1x) }",
      "body { background-image: -webkit-image-set('https://x.test/a.png' 1x) }",
      "</style><script>alert(1)</script>",
    ].join("\n");
    const out = sanitizeCss(evil);
    expect(out).not.toMatch(/url\s*\(/i);
    expect(out).not.toMatch(/@import/i);
    expect(out).not.toMatch(/image-set\(/i);
    expect(out).not.toMatch(/<\/?style/i);
  });
});

describe("app icons", () => {
  it("recolors every part of the icon in one pass", () => {
    for (const v of APP_ICONS.slice(1)) {
      const svg = iconSvgFor(v.id);
      expect(svg).not.toContain("#FF4B1F");
      expect(svg).toContain(v.base[0]);
    }
    // Cream's tile is white like the original mug, and its mug is orange: the tile must stay white.
    const cream = iconSvgFor("cream");
    expect(cream).toContain('stop-color="#FFFFFF"');
    expect(cream).toContain('fill="#F2541B"');
  });

  it("falls back to the house icon", () => {
    expect(parseAppIcon("nope")).toBe("classic");
    expect(parseAppIcon("matcha")).toBe("matcha");
  });
});

describe("notebook colors", () => {
  it("give a light and a dark shade, each with readable text", () => {
    expect(isNotebookColor("teal")).toBe(true);
    expect(isNotebookColor("plaid")).toBe(false);
    for (const c of COVER_STYLES) expect(isNotebookColor(c.color)).toBe(true);
    expect(notebookTintStyle("")).toBeUndefined();
    expect(notebookTintStyle("blue")).toMatchObject({ "--nb-light": "#2563eb", "--nb-light-ink": "#ffffff" });
    expect(notebookTintStyle("amber")).toMatchObject({ "--nb-dark-ink": "#111111" });
  });
});
