/**
 * The PDF file itself, written by hand: pages with their content streams,
 * TrueType fonts embedded as subsets (only the glyphs used, as Type0 /
 * CIDFontType2 fonts with Identity-H, widths and a ToUnicode map so text can
 * be searched and copied), link annotations, named destinations, an outline
 * (the bookmarks pane) and the document's info. Streams are Flate-compressed
 * with the zip library the app already uses (fflate). Fonts are read and
 * subset by fontkit (fonts.ts).
 */
import { zlibSync } from "fflate";
import type { Font, Glyph, Subset } from "fontkit";

/** A number for a content stream: at most 3 decimals, no trailing zeros. */
export function n(v: number): string {
  if (!Number.isFinite(v)) return "0";
  const r = Math.round(v * 1000) / 1000;
  return Object.is(r, -0) ? "0" : String(r);
}

/** A hex color (RRGGBB) as PDF operands "r g b". */
export function rgb(hex: string): string {
  const c = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  return c.map((v) => n(Number.isFinite(v) ? v : 0)).join(" ");
}

const enc = new TextEncoder();

/** A PDF text string: plain ASCII as a literal, anything else as UTF-16BE hex. */
export function pdfString(s: string): string {
  if (/^[\x20-\x7e]*$/.test(s)) return `(${s.replace(/[\\()]/g, (c) => `\\${c}`)})`;
  let hex = "FEFF";
  for (let i = 0; i < s.length; i++) hex += s.charCodeAt(i).toString(16).padStart(4, "0");
  return `<${hex.toUpperCase()}>`;
}

/** A PDF name, with anything outside the safe set escaped. */
const pdfName = (s: string) => `/${s.replace(/[^A-Za-z0-9_.-]/g, (c) => `#${c.charCodeAt(0).toString(16).padStart(2, "0")}`)}`;

/** One font as used in the file: glyphs are added as text is drawn, the subset is written at the end. */
export class EmbeddedFont {
  readonly resource: string;
  private subset: Subset;
  /** Original glyph id → id in the subset (also its CID). */
  private ids = new Map<number, number>();
  /** CID → advance width (1/1000 em) and the text it stands for. */
  private widths = new Map<number, number>();
  private unicode = new Map<number, string>();

  constructor(
    readonly font: Font,
    index: number
  ) {
    this.resource = `F${index}`;
    this.subset = font.createSubset();
  }

  /** The CID to draw a glyph with (adding it to the subset the first time). */
  cid(glyph: Glyph, text?: string): number {
    let id = this.ids.get(glyph.id);
    if (id === undefined) {
      id = this.subset.includeGlyph(glyph);
      this.ids.set(glyph.id, id);
      this.widths.set(id, (glyph.advanceWidth * 1000) / this.font.unitsPerEm);
    }
    if (!this.unicode.has(id)) {
      const t = text ?? String.fromCodePoint(...glyph.codePoints);
      if (t) this.unicode.set(id, t);
    }
    return id;
  }

  /** Advance width of a CID in 1/1000 em (what the viewer moves by without adjustments). */
  width(cid: number): number {
    return this.widths.get(cid) ?? 0;
  }

  /** Writes the font's objects; returns the Type0 font's object number. */
  write(w: PdfWriter): number {
    const f = this.font;
    const scale = 1000 / f.unitsPerEm;
    const bytes = this.subset.encode();
    const file = w.stream(bytes, `/Length1 ${bytes.length}`);
    // A subset's name starts with six capitals and a plus (tag from the font's name, stable per file).
    const base = (f.postscriptName ?? "Font").replace(/[^A-Za-z0-9-]/g, "");
    const tag = Array.from({ length: 6 }, (_, i) => String.fromCharCode(65 + ((base.charCodeAt(i % base.length) + i * 7 + this.resource.charCodeAt(1)) % 26))).join("");
    const name = `${tag}+${base}`;
    const bbox = f.bbox;
    const italic = f.italicAngle !== 0;
    const fixed = (f as unknown as { post?: { isFixedPitch?: number } }).post?.isFixedPitch ? 1 : 0;
    // Flags: symbolic (4) — needed for Identity-encoded CID fonts — plus fixed pitch (1), serif guess (2), italic (64).
    const flags = 4 | fixed | (italic ? 64 : 0);
    const descriptor = w.add(
      `<< /Type /FontDescriptor /FontName ${pdfName(name)} /Flags ${flags} /FontBBox [${[bbox.minX, bbox.minY, bbox.maxX, bbox.maxY].map((v) => n(v * scale)).join(" ")}] /ItalicAngle ${n(f.italicAngle)} /Ascent ${n(f.ascent * scale)} /Descent ${n(f.descent * scale)} /CapHeight ${n((f.capHeight || f.ascent) * scale)} /XHeight ${n((f.xHeight || 0) * scale)} /StemV 80 /FontFile2 ${file} 0 R >>`
    );
    const cids = [...this.widths.keys()].sort((a, b) => a - b);
    // Runs of consecutive CIDs share one [w1 w2 …] entry.
    const parts: string[] = [];
    for (let i = 0; i < cids.length; ) {
      let j = i;
      while (j + 1 < cids.length && cids[j + 1] === cids[j] + 1) j++;
      parts.push(`${cids[i]} [${cids.slice(i, j + 1).map((c) => n(this.widths.get(c)!)).join(" ")}]`);
      i = j + 1;
    }
    const cidFont = w.add(
      `<< /Type /Font /Subtype /CIDFontType2 /BaseFont ${pdfName(name)} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${descriptor} 0 R /DW 0 /W [${parts.join(" ")}] /CIDToGIDMap /Identity >>`
    );
    const toUnicode = w.stream(enc.encode(this.cmap()));
    return w.add(
      `<< /Type /Font /Subtype /Type0 /BaseFont ${pdfName(name)} /Encoding /Identity-H /DescendantFonts [${cidFont} 0 R] /ToUnicode ${toUnicode} 0 R >>`
    );
  }

  private cmap(): string {
    const hex4 = (v: number) => v.toString(16).padStart(4, "0").toUpperCase();
    const utf16 = (s: string) => {
      let out = "";
      for (let i = 0; i < s.length; i++) out += hex4(s.charCodeAt(i));
      return out;
    };
    const entries = [...this.unicode.entries()].sort((a, b) => a[0] - b[0]);
    const chunks: string[] = [];
    for (let i = 0; i < entries.length; i += 100) {
      const part = entries.slice(i, i + 100);
      chunks.push(`${part.length} beginbfchar\n${part.map(([cid, t]) => `<${hex4(cid)}> <${utf16(t)}>`).join("\n")}\nendbfchar`);
    }
    return `/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /Adobe-Identity-UCS def
/CMapType 2 def
1 begincodespacerange
<0000> <FFFF>
endcodespacerange
${chunks.join("\n")}
endcmap
CMapName currentdict /CMap defineresource pop
end
end`;
  }
}

/** Where a link or bookmark goes inside the file: a page and a height on it (PDF points from the bottom). */
export interface Dest {
  page: number;
  y: number;
}

export interface Link {
  /** [x1, y1, x2, y2] in PDF points. */
  rect: [number, number, number, number];
  uri?: string;
  dest?: string;
}

export interface OutlineEntry {
  title: string;
  level: number;
  dest: string;
}

export interface PdfPage {
  width: number;
  height: number;
  content: string[];
  links: Link[];
}

export interface PdfInfo {
  title?: string;
  author?: string;
  subject?: string;
  lang?: string;
  date?: Date;
}

/** Collects objects and writes the file. */
class PdfWriter {
  private objects: (Uint8Array | string)[] = [];

  /** Reserves an object number to fill in later. */
  reserve(): number {
    this.objects.push("");
    return this.objects.length;
  }

  set(num: number, body: string | Uint8Array): void {
    this.objects[num - 1] = body;
  }

  add(body: string): number {
    this.objects.push(body);
    return this.objects.length;
  }

  /** A Flate-compressed stream; `extra` goes in its dictionary. */
  stream(data: Uint8Array, extra = ""): number {
    const packed = zlibSync(data, { level: 9 });
    const head = enc.encode(`<< /Length ${packed.length} /Filter /FlateDecode${extra ? ` ${extra}` : ""} >>\nstream\n`);
    const tail = enc.encode("\nendstream");
    const out = new Uint8Array(head.length + packed.length + tail.length);
    out.set(head, 0);
    out.set(packed, head.length);
    out.set(tail, head.length + packed.length);
    this.objects.push(out);
    return this.objects.length;
  }

  finish(root: number, info: number): Uint8Array {
    const chunks: Uint8Array[] = [];
    let size = 0;
    const push = (b: Uint8Array) => {
      chunks.push(b);
      size += b.length;
    };
    // A binary comment so tools treat the file as binary.
    push(new Uint8Array([...enc.encode("%PDF-1.7\n%"), 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));
    const offsets: number[] = [];
    this.objects.forEach((body, i) => {
      offsets.push(size);
      push(enc.encode(`${i + 1} 0 obj\n`));
      push(typeof body === "string" ? enc.encode(body) : body);
      push(enc.encode("\nendobj\n"));
    });
    const xref = size;
    const rows = offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
    push(
      enc.encode(
        `xref\n0 ${this.objects.length + 1}\n0000000000 65535 f \n${rows}trailer\n<< /Size ${this.objects.length + 1} /Root ${root} 0 R /Info ${info} 0 R >>\nstartxref\n${xref}\n%%EOF\n`
      )
    );
    const out = new Uint8Array(size);
    let at = 0;
    for (const c of chunks) {
      out.set(c, at);
      at += c.length;
    }
    return out;
  }
}

const pdfDate = (d: Date) => {
  const p = (v: number) => String(v).padStart(2, "0");
  return `D:${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
};

/** The whole file from its pages, fonts, named destinations and outline. */
export function writePdf(opts: {
  pages: PdfPage[];
  fonts: EmbeddedFont[];
  dests: Map<string, Dest>;
  outline: OutlineEntry[];
  info: PdfInfo;
}): Uint8Array {
  const w = new PdfWriter();
  const catalog = w.reserve();
  const pagesRoot = w.reserve();
  const fontRefs = opts.fonts.map((f) => `/${f.resource} ${f.write(w)} 0 R`).join(" ");
  const resources = w.add(`<< /Font << ${fontRefs} >> /ProcSet [/PDF /Text] >>`);
  const pageNums = opts.pages.map(() => w.reserve());
  const destArray = (d: Dest) => `[${pageNums[Math.min(d.page, pageNums.length - 1)]} 0 R /XYZ null ${n(d.y)} null]`;

  opts.pages.forEach((p, i) => {
    const content = w.stream(enc.encode(p.content.join("\n")));
    const annots = p.links
      .map((l) => {
        const action = l.uri
          ? `/A << /Type /Action /S /URI /URI ${pdfString(l.uri)} >>`
          : l.dest && opts.dests.has(l.dest)
            ? `/Dest ${destArray(opts.dests.get(l.dest)!)}`
            : "";
        if (!action) return null;
        return w.add(`<< /Type /Annot /Subtype /Link /Rect [${l.rect.map(n).join(" ")}] /Border [0 0 0] ${action} >>`);
      })
      .filter((x): x is number => x !== null);
    w.set(
      pageNums[i],
      `<< /Type /Page /Parent ${pagesRoot} 0 R /MediaBox [0 0 ${n(p.width)} ${n(p.height)}] /Resources ${resources} 0 R /Contents ${content} 0 R${annots.length ? ` /Annots [${annots.map((a) => `${a} 0 R`).join(" ")}]` : ""} >>`
    );
  });
  w.set(pagesRoot, `<< /Type /Pages /Kids [${pageNums.map((p) => `${p} 0 R`).join(" ")}] /Count ${pageNums.length} >>`);

  // The outline: entries nest under the nearest earlier entry with a lower level.
  let outlines = "";
  const entries = opts.outline.filter((e) => opts.dests.has(e.dest));
  if (entries.length) {
    const root = w.reserve();
    const nums = entries.map(() => w.reserve());
    const parent: number[] = [];
    const stack: { level: number; idx: number }[] = [];
    entries.forEach((e, i) => {
      while (stack.length && stack[stack.length - 1].level >= e.level) stack.pop();
      parent[i] = stack.length ? stack[stack.length - 1].idx : -1;
      stack.push({ level: e.level, idx: i });
    });
    const kids = (p: number) => entries.map((_, i) => i).filter((i) => parent[i] === p);
    const count = (p: number): number => kids(p).reduce((k, c) => k + 1 + count(c), 0);
    entries.forEach((e, i) => {
      const sib = kids(parent[i]);
      const at = sib.indexOf(i);
      const mine = kids(i);
      const parts = [
        `/Title ${pdfString(e.title)}`,
        `/Parent ${parent[i] < 0 ? root : nums[parent[i]]} 0 R`,
        at > 0 ? `/Prev ${nums[sib[at - 1]]} 0 R` : "",
        at < sib.length - 1 ? `/Next ${nums[sib[at + 1]]} 0 R` : "",
        mine.length ? `/First ${nums[mine[0]]} 0 R /Last ${nums[mine[mine.length - 1]]} 0 R /Count ${e.level < 2 ? count(i) : -count(i)}` : "",
        `/Dest ${destArray(opts.dests.get(e.dest)!)}`,
      ];
      w.set(nums[i], `<< ${parts.filter(Boolean).join(" ")} >>`);
    });
    const top = kids(-1);
    w.set(root, `<< /Type /Outlines /First ${nums[top[0]]} 0 R /Last ${nums[top[top.length - 1]]} 0 R /Count ${count(-1)} >>`);
    outlines = ` /Outlines ${root} 0 R /PageMode /UseOutlines`;
  }

  const lang = opts.info.lang ? ` /Lang ${pdfString(opts.info.lang)}` : "";
  w.set(catalog, `<< /Type /Catalog /Pages ${pagesRoot} 0 R${outlines}${lang} /ViewerPreferences << /DisplayDocTitle true >> >>`);
  const date = pdfDate(opts.info.date ?? new Date());
  const info = w.add(
    `<< ${opts.info.title ? `/Title ${pdfString(opts.info.title)} ` : ""}${opts.info.author ? `/Author ${pdfString(opts.info.author)} ` : ""}${opts.info.subject ? `/Subject ${pdfString(opts.info.subject)} ` : ""}/Creator (BrewLM) /Producer (BrewLM) /CreationDate (${date}) /ModDate (${date}) >>`
  );
  return w.finish(catalog, info);
}
