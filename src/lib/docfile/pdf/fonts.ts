/**
 * The fonts a PDF is set in. A PDF has to carry its fonts, so documents use
 * a few families shipped with the app (all free to embed) and any font name
 * a request gives is matched to the closest of them:
 *
 * - Computer Modern (CMU Serif, CMU Typewriter): the classic LaTeX look, and
 *   the default — it matches the math, which is drawn in TeX's own fonts.
 * - Source Serif 4: a modern book serif (Georgia, Times, Garamond…).
 * - Inter: a clean sans (Arial, Helvetica, Calibri…).
 * - JetBrains Mono: code, next to the serif and sans families.
 * - DejaVu Sans: only for characters the others lack (arrows, symbols),
 *   loaded when the text needs it.
 *
 * Text is shaped with fontkit (kerning, ligatures), and each face is
 * embedded as a subset of the glyphs used (writer.ts).
 */
import type { Font, Glyph } from "fontkit";
import { EmbeddedFont } from "./writer";

export type Family = "cm" | "serif" | "sans" | "mono" | "cmtt" | "fallback";

/** The file for each face: [regular, italic, bold, bold italic]. */
export const FACE_FILES: Record<Family, [string, string, string, string]> = {
  cm: ["cmu-serif-500-roman.ttf", "cmu-serif-500-italic.ttf", "cmu-serif-700-roman.ttf", "cmu-serif-700-italic.ttf"],
  serif: ["SourceSerif4_400Regular.ttf", "SourceSerif4_400Regular_Italic.ttf", "SourceSerif4_700Bold.ttf", "SourceSerif4_700Bold_Italic.ttf"],
  sans: ["Inter_400Regular.ttf", "Inter_400Regular_Italic.ttf", "Inter_700Bold.ttf", "Inter_700Bold_Italic.ttf"],
  mono: ["JetBrainsMono_400Regular.ttf", "JetBrainsMono_400Regular_Italic.ttf", "JetBrainsMono_700Bold.ttf", "JetBrainsMono_700Bold_Italic.ttf"],
  cmtt: ["cmu-typewriter-text-500-roman.ttf", "cmu-typewriter-text-500-italic.ttf", "cmu-typewriter-text-700-roman.ttf", "cmu-typewriter-text-700-italic.ttf"],
  fallback: ["DejaVuSans.ttf", "DejaVuSans-Oblique.ttf", "DejaVuSans-Bold.ttf", "DejaVuSans-BoldOblique.ttf"],
};

/** Reads one of FACE_FILES' files. */
export type FontLoader = (file: string) => Promise<Uint8Array>;

/** The family a font name maps to (anything unknown is a serif). */
export function familyFor(name: string | undefined, fallback: Family = "cm"): Family {
  if (!name) return fallback;
  const t = name.toLowerCase();
  if (/computer modern|latin modern|\bcmu\b|latex|\btex\b|knuth|new cm|newcm/.test(t)) return /mono|typewriter|\btt\b/.test(t) ? "cmtt" : "cm";
  if (/mono|courier|consol|\bcode\b|menlo|monaco|typewriter|fira code|cascadia|ubuntu mono/.test(t)) return "mono";
  if (
    /sans|arial|helvetica|calibri|inter\b|segoe|roboto|verdana|tahoma|aptos|lato|montserrat|poppins|nunito|avenir|futura|gill|franklin|trebuchet|gothic|system|\bui\b|noto sans|ibm plex sans|source sans|raleway|ubuntu|geneva|lucida grande|work sans|manrope|dm sans|outfit|figtree|rubik|karla|mulish|quicksand|comic|candara|corbel|century gothic|open\s?sans/.test(t)
  )
    return "sans";
  return "serif";
}

/** The code font that goes with a body family. */
export const monoFor = (body: Family): Family => (body === "cm" ? "cmtt" : "mono");

/** A glyph placed in a run: font units scaled later by the run's size. */
export interface ShapedGlyph {
  glyph: Glyph;
  /** Advance including kerning, in 1/1000 em. */
  advance: number;
  /** The text the glyph stands for (for copying and search). */
  text: string;
  /** Code points before this glyph in the shaped string. */
  at: number;
}

/** One stretch of text in one face. */
export interface ShapedRun {
  face: Face;
  glyphs: ShapedGlyph[];
  /** Total advance, 1/1000 em. */
  width: number;
}

export class Face {
  readonly upm: number;
  embedded?: EmbeddedFont;
  private cache = new Map<string, ShapedGlyph[]>();

  constructor(
    readonly font: Font,
    readonly family: Family,
    readonly bold: boolean,
    readonly italic: boolean
  ) {
    this.upm = font.unitsPerEm;
  }

  /** In 1/1000 em. */
  get ascent() {
    return (this.font.ascent * 1000) / this.upm;
  }
  get descent() {
    return (-this.font.descent * 1000) / this.upm;
  }
  get xHeight() {
    return ((this.font.xHeight || this.font.ascent * 0.45) * 1000) / this.upm;
  }
  get capHeight() {
    return ((this.font.capHeight || this.font.ascent * 0.7) * 1000) / this.upm;
  }

  has(cp: number): boolean {
    return this.font.hasGlyphForCodePoint(cp);
  }

  /** Glyphs for text this face covers, with kerning and ligatures (none for code). */
  shape(text: string): ShapedGlyph[] {
    const hit = this.cache.get(text);
    if (hit) return hit;
    const code = this.family === "mono" || this.family === "cmtt";
    const run = this.font.layout(text, code ? { liga: false, calt: false, dlig: false } : undefined);
    const k = 1000 / this.upm;
    let at = 0;
    const out = run.glyphs.map((g, i) => {
      const cps = g.codePoints.length ? g.codePoints : [];
      const sg: ShapedGlyph = { glyph: g, advance: run.positions[i].xAdvance * k, text: String.fromCodePoint(...cps), at };
      at += Math.max(1, cps.length);
      return sg;
    });
    if (this.cache.size > 20000) this.cache.clear();
    this.cache.set(text, out);
    return out;
  }
}

const faceIndex = (bold: boolean, italic: boolean) => (bold ? 2 : 0) + (italic ? 1 : 0);

/** Every face a document uses, loaded up front so layout can measure without waiting. */
export class FontSet {
  private faces = new Map<string, Face>();
  private embedded: EmbeddedFont[] = [];

  constructor(private load: FontLoader) {}

  /** Loads the four faces of each family (fontkit is loaded on first use). */
  async prepare(families: Family[]): Promise<void> {
    const { create } = await import("fontkit");
    const jobs: Promise<void>[] = [];
    for (const fam of new Set(families)) {
      FACE_FILES[fam].forEach((file, i) => {
        const key = `${fam}-${i}`;
        if (this.faces.has(key)) return;
        jobs.push(
          this.load(file).then((bytes) => {
            const font = create(bytes) as Font;
            this.faces.set(key, new Face(font, fam, i >= 2, i % 2 === 1));
          })
        );
      });
    }
    await Promise.all(jobs);
  }

  hasFamily(fam: Family): boolean {
    return this.faces.has(`${fam}-0`);
  }

  face(fam: Family, bold = false, italic = false): Face {
    const f = this.faces.get(`${fam}-${faceIndex(bold, italic)}`) ?? this.faces.get(`${fam}-0`) ?? this.faces.get("cm-0") ?? [...this.faces.values()][0];
    if (!f) throw new Error("No fonts loaded");
    return f;
  }

  /** The embedded font for a face (one per face, made the first time it draws). */
  embed(face: Face): EmbeddedFont {
    if (!face.embedded) {
      face.embedded = new EmbeddedFont(face.font, this.embedded.length + 1);
      this.embedded.push(face.embedded);
    }
    return face.embedded;
  }

  get used(): EmbeddedFont[] {
    return this.embedded;
  }

  /**
   * Text shaped in `fam`, with characters it lacks taken from the fallback
   * family (when loaded) and dropped when nothing has them.
   */
  shape(text: string, fam: Family, bold = false, italic = false): ShapedRun[] {
    const main = this.face(fam, bold, italic);
    const back = this.hasFamily("fallback") ? this.face("fallback", bold, italic) : null;
    const runs: ShapedRun[] = [];
    let cur = "";
    let curFace: Face | null = null;
    const flush = () => {
      if (cur && curFace) {
        const glyphs = curFace.shape(cur);
        runs.push({ face: curFace, glyphs, width: glyphs.reduce((s, g) => s + g.advance, 0) });
      }
      cur = "";
    };
    for (const ch of text) {
      const cp = ch.codePointAt(0)!;
      // Joiners and variation selectors (emoji parts) draw nothing.
      if (cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f) || cp === 0xad) continue;
      const face = main.has(cp) ? main : back?.has(cp) ? back : null;
      if (!face) continue;
      if (face !== curFace) {
        flush();
        curFace = face;
      }
      cur += ch;
    }
    flush();
    return runs;
  }

  /** Whether some character in `text` isn't in any of `families` (so the fallback is needed). */
  missing(text: string, families: Family[]): boolean {
    const faces = families.filter((f) => this.hasFamily(f)).map((f) => this.face(f));
    for (const ch of text) {
      const cp = ch.codePointAt(0)!;
      if (cp < 0x20 || cp === 0xad || cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f)) continue;
      if (!faces.some((f) => f.has(cp))) return true;
    }
    return false;
  }
}
