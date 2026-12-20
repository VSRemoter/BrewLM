/**
 * BrewLM's look-and-feel beyond colors: corner shape, density, line spacing,
 * reading width, reading and code fonts, chat style and code block colors.
 *
 * They live with the personal extras (match system light/dark, accessibility,
 * custom CSS) in one JSON setting, `look` (LookPrefs). They take effect as
 * data attributes and CSS variables on <html>, so nothing re-renders:
 * index.css does the rest.
 */
import { applyCustomColors } from "./customTheme";
import { applyFont, FONTS } from "./fonts";
import { applyTheme, THEMES } from "./themes";

export type Shape = "sharp" | "soft" | "round";
export type Density = "compact" | "cozy" | "roomy";
export type Leading = "tight" | "normal" | "airy";
export type ReadWidth = "narrow" | "medium" | "wide" | "full";
export type ChatStyle = "bubbles" | "tinted" | "transcript";
export type ChatSide = "right" | "left";
export type CodeTheme = "theme" | "dark" | "light" | "sepia";

/** The style details: everything besides the theme and interface font. */
export interface LookStyle {
  shape: Shape;
  density: Density;
  leading: Leading;
  width: ReadWidth;
  /** Font id from fonts.ts for chat replies and reports; "" = the interface font. */
  readFont: string;
  /** Id from CODE_FONTS. */
  codeFont: string;
  chatStyle: ChatStyle;
  chatSide: ChatSide;
  codeTheme: CodeTheme;
}

/** Everything in the `look` setting. */
export interface LookPrefs extends LookStyle {
  /** Follow the system's light/dark appearance: `theme` in light, darkTheme in dark. */
  matchSystem: boolean;
  darkTheme: string;
  /** Accessibility: stronger text and borders. */
  contrast: boolean;
  /** Accessibility: a bold outline on whatever has keyboard focus. */
  focusRings: boolean;
  /** Accessibility: no animations, whatever the system says. */
  reduceMotion: boolean;
  /** Power users' own CSS, applied last (sanitized: nothing it says can load from the network). */
  customCss: string;
}

export const SHAPES: { id: Shape; name: string }[] = [
  { id: "sharp", name: "Sharp" },
  { id: "soft", name: "Soft" },
  { id: "round", name: "Round" },
];
export const DENSITIES: { id: Density; name: string }[] = [
  { id: "compact", name: "Compact" },
  { id: "cozy", name: "Comfortable" },
  { id: "roomy", name: "Roomy" },
];
export const LEADINGS: { id: Leading; name: string }[] = [
  { id: "tight", name: "Tight" },
  { id: "normal", name: "Normal" },
  { id: "airy", name: "Airy" },
];
export const WIDTHS: { id: ReadWidth; name: string }[] = [
  { id: "narrow", name: "Narrow" },
  { id: "medium", name: "Medium" },
  { id: "wide", name: "Wide" },
  { id: "full", name: "Full" },
];
export const CHAT_STYLES: { id: ChatStyle; name: string }[] = [
  { id: "bubbles", name: "Bubbles" },
  { id: "tinted", name: "Soft bubbles" },
  { id: "transcript", name: "Transcript" },
];
export const CHAT_SIDES: { id: ChatSide; name: string }[] = [
  { id: "right", name: "Right" },
  { id: "left", name: "Left" },
];
export const CODE_THEMES: { id: CodeTheme; name: string; bg: string; ink: string }[] = [
  { id: "theme", name: "Theme", bg: "", ink: "" },
  { id: "dark", name: "Dark", bg: "#16161b", ink: "#e6e6eb" },
  { id: "light", name: "Light", bg: "#f4f4f6", ink: "#1f1f24" },
  { id: "sepia", name: "Sepia", bg: "#f4ecd8", ink: "#4a3a28" },
];
/** Monospace stacks for code: system-installed families only, like fonts.ts. */
export const CODE_FONTS: { id: string; name: string; stack: string }[] = [
  { id: "default", name: "SF Mono", stack: "var(--font-mono)" },
  { id: "menlo", name: "Menlo", stack: "Menlo, Consolas, ui-monospace, monospace" },
  { id: "monaco", name: "Monaco", stack: 'Monaco, "Lucida Console", ui-monospace, monospace' },
  { id: "courier", name: "Courier", stack: '"Courier New", Courier, ui-monospace, monospace' },
];

/** The Feel slider: one stop sets corner shape, density, line spacing and reading width together. */
export const FEEL_STOPS: { name: string; shape: Shape; density: Density; leading: Leading; width: ReadWidth }[] = [
  { name: "Roomy", shape: "round", density: "roomy", leading: "airy", width: "narrow" },
  { name: "Cozy", shape: "round", density: "cozy", leading: "airy", width: "medium" },
  { name: "Balanced", shape: "soft", density: "cozy", leading: "normal", width: "medium" },
  { name: "Snug", shape: "soft", density: "compact", leading: "normal", width: "wide" },
  { name: "Compact", shape: "sharp", density: "compact", leading: "tight", width: "wide" },
];

/** The stop matching these details, or -1 when they're a mix of their own. */
export function feelIndex(s: Pick<LookStyle, "shape" | "density" | "leading" | "width">): number {
  return FEEL_STOPS.findIndex(
    (f) => f.shape === s.shape && f.density === s.density && f.leading === s.leading && f.width === s.width
  );
}

/** The stop sharing the most details with these, for the slider's knob when they're a mix. */
export function nearestFeel(s: Pick<LookStyle, "shape" | "density" | "leading" | "width">): number {
  let best = 2;
  let bestScore = -1;
  FEEL_STOPS.forEach((f, i) => {
    const score = (["shape", "density", "leading", "width"] as const).filter((k) => f[k] === s[k]).length;
    if (score > bestScore) [best, bestScore] = [i, score];
  });
  return best;
}

/** What a fresh install gets. */
export const DEFAULT_STYLE: LookStyle = {
  shape: "soft",
  density: "cozy",
  leading: "normal",
  width: "medium",
  readFont: "",
  codeFont: "default",
  chatStyle: "bubbles",
  chatSide: "right",
  codeTheme: "theme",
};

export const DEFAULT_LOOK_PREFS: LookPrefs = {
  ...DEFAULT_STYLE,
  matchSystem: false,
  darkTheme: "copper",
  contrast: false,
  focusRings: false,
  reduceMotion: false,
  customCss: "",
};

/* ------------------------------ validation ------------------------------ */

const ids = <T extends string>(list: { id: T }[]) => list.map((x) => x.id) as string[];
function oneOf<T extends string>(raw: unknown, list: { id: T }[], fallback: T): T {
  return typeof raw === "string" && ids(list).includes(raw) ? (raw as T) : fallback;
}
const fontId = (raw: unknown, fallback: string) =>
  typeof raw === "string" && FONTS.some((f) => f.id === raw) ? raw : fallback;
const themeId = (raw: unknown, fallback: string) =>
  typeof raw === "string" && THEMES.some((t) => t.id === raw) ? raw : fallback;

/** A style read from the settings table: unknown values fall back to the default. */
export function parseStyle(o: Record<string, unknown>): LookStyle {
  return {
    shape: oneOf(o.shape, SHAPES, DEFAULT_STYLE.shape),
    density: oneOf(o.density, DENSITIES, DEFAULT_STYLE.density),
    leading: oneOf(o.leading, LEADINGS, DEFAULT_STYLE.leading),
    width: oneOf(o.width, WIDTHS, DEFAULT_STYLE.width),
    readFont: o.readFont === "" ? "" : fontId(o.readFont, ""),
    codeFont: oneOf(o.codeFont, CODE_FONTS, DEFAULT_STYLE.codeFont),
    chatStyle: oneOf(o.chatStyle, CHAT_STYLES, DEFAULT_STYLE.chatStyle),
    chatSide: oneOf(o.chatSide, CHAT_SIDES, DEFAULT_STYLE.chatSide),
    codeTheme: oneOf(o.codeTheme, CODE_THEMES, DEFAULT_STYLE.codeTheme),
  };
}

function asObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
}

/** The stored `look` setting ("" on a fresh install → defaults). */
export function parseLookPrefs(raw: unknown): LookPrefs {
  const o = asObject(raw);
  if (!o) return { ...DEFAULT_LOOK_PREFS };
  return {
    ...parseStyle(o),
    matchSystem: o.matchSystem === true,
    darkTheme: themeId(o.darkTheme, DEFAULT_LOOK_PREFS.darkTheme),
    contrast: o.contrast === true,
    focusRings: o.focusRings === true,
    reduceMotion: o.reduceMotion === true,
    customCss: typeof o.customCss === "string" ? o.customCss.slice(0, CSS_MAX) : "",
  };
}

/** The appearance parts of Settings this module reads and writes. */
export interface AppearanceSettings {
  theme: string;
  font: string;
  customBg: string;
  customText: string;
  customAccent: string;
  look: LookPrefs;
}

/* ------------------------------ custom CSS ------------------------------ */

export const CSS_MAX = 20000;

/**
 * Custom CSS with everything that could reach outside the app taken out:
 * url(), @import and the image functions that take a bare string as an
 * address. Comments and backslash escapes go first so nothing can be spelled
 * around the filters.
 */
export function sanitizeCss(css: string): string {
  return css
    .slice(0, CSS_MAX)
    .replace(/\/\*[\s\S]*?(\*\/|$)/g, "")
    .replace(/\\/g, "")
    .replace(/<\/?\s*style[^>]*>/gi, "")
    .replace(/@import\b[^;]*;?/gi, "")
    .replace(/@namespace\b[^;]*;?/gi, "")
    .replace(/\b(url|src|image-set|-webkit-image-set|image|cross-fade|-webkit-cross-fade|element|expression)\s*\(/gi, "blocked(");
}

/* ------------------------------ applying ------------------------------ */

const LEADING_VALUES: Record<Leading, string> = { tight: "1.45", normal: "1.625", airy: "1.85" };
const WIDTH_VALUES: Record<ReadWidth, string> = { narrow: "36rem", medium: "42rem", wide: "54rem", full: "100%" };

let lastMotion: boolean | null = null;

/** Puts the style details on <html> (data attributes + CSS variables); index.css does the rest. */
export function applyLookPrefs(p: LookPrefs): void {
  const root = document.documentElement;
  const d = root.dataset;
  d.shape = p.shape;
  d.density = p.density;
  d.chatStyle = p.chatStyle;
  d.chatSide = p.chatSide;
  d.code = p.codeTheme;
  const flag = (key: string, on: boolean, value: string) => {
    if (on) d[key] = value;
    else delete d[key];
  };
  flag("contrast", p.contrast, "high");
  flag("focus", p.focusRings, "strong");
  flag("motion", p.reduceMotion, "reduce");
  root.style.setProperty("--read-leading", LEADING_VALUES[p.leading]);
  root.style.setProperty("--read-width", WIDTH_VALUES[p.width]);
  const read = p.readFont ? FONTS.find((f) => f.id === p.readFont) : undefined;
  if (read) root.style.setProperty("--font-read", read.stack);
  else root.style.removeProperty("--font-read");
  root.style.setProperty("--font-code", (CODE_FONTS.find((f) => f.id === p.codeFont) ?? CODE_FONTS[0]).stack);
  const code = CODE_THEMES.find((c) => c.id === p.codeTheme);
  if (code?.bg) {
    root.style.setProperty("--code-theme-bg", code.bg);
    root.style.setProperty("--code-theme-ink", code.ink);
  } else {
    root.style.removeProperty("--code-theme-bg");
    root.style.removeProperty("--code-theme-ink");
  }
  applyCustomCss(p.customCss);
  if (lastMotion !== p.reduceMotion) {
    lastMotion = p.reduceMotion;
    window.dispatchEvent(new Event("brewlm:motion"));
  }
}

function applyCustomCss(css: string): void {
  const id = "brewlm-custom-css";
  let el = document.getElementById(id) as HTMLStyleElement | null;
  const clean = sanitizeCss(css).trim();
  if (!clean) {
    el?.remove();
    return;
  }
  if (!el) {
    el = document.createElement("style");
    el.id = id;
  }
  // Always last in <head>, after Custom Blend's palette, so it wins ties.
  document.head.appendChild(el);
  if (el.textContent !== clean) el.textContent = clean;
}

const DARK_QUERY = "(prefers-color-scheme: dark)";
const systemDark = () => window.matchMedia?.(DARK_QUERY).matches ?? false;

/** The theme on screen: the dark slot while Match system is on and the system is dark. */
export function activeThemeFor(s: Pick<AppearanceSettings, "theme" | "look">): string {
  return s.look.matchSystem && systemDark() ? s.look.darkTheme : s.theme;
}

let current: AppearanceSettings | null = null;
let listening = false;

/** Applies every appearance setting at once (launch, Settings, Sync). */
export function applyAppearance(s: AppearanceSettings): void {
  current = s;
  applyCustomColors({ bg: s.customBg, text: s.customText, accent: s.customAccent });
  applyTheme(activeThemeFor(s));
  applyFont(s.font);
  applyLookPrefs(s.look);
  if (!listening && window.matchMedia) {
    listening = true;
    window.matchMedia(DARK_QUERY).addEventListener("change", () => {
      if (current?.look.matchSystem) applyTheme(activeThemeFor(current));
    });
  }
}
