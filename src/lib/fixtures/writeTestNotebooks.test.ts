/**
 * Writes the heavy-user test notebooks (notebooks.ts) as real files, to add
 * to BrewLM and try by hand: `npm run test-notebooks` (files land in
 * test-notebooks/, which git ignores). Books, outlines, papers and slide decks
 * become PDFs, lecture transcripts .txt files, and the scanned reading a PDF
 * with no text layer. With MAKE_TEST_AUDIO=1 (macOS), a few lectures are also
 * spoken into .m4a recordings with `say` (three one-hour lectures and the
 * 5-hour review day); `say` runs about 7× real time, so that takes about an
 * hour.
 *
 * Skipped in normal test runs.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "vitest";
import { ALL_NOTEBOOKS, type FixtureSource } from "./notebooks";

const OUT = process.env.MAKE_TEST_NOTEBOOKS;

/** Text for a PDF string literal. */
const pdfString = (t: string) => t.replace(/[\\()]/g, (c) => `\\${c}`).replace(/[^\x20-\x7e]/g, "?");

/** Lines of at most `width` characters, broken between words. */
function wrap(text: string, width: number): string[] {
  const out: string[] = [];
  for (const para of text.split("\n")) {
    let line = "";
    for (const word of para.split(" ")) {
      if (line && line.length + word.length + 1 > width) {
        out.push(line);
        line = word;
      } else line = line ? `${line} ${word}` : word;
    }
    out.push(line);
  }
  return out;
}

/**
 * A minimal PDF: one page per entry, Helvetica text (or, for a "scan", grey
 * blocks where text would be, with no text layer at all).
 */
function pdf(pageTexts: string[], opts: { fontSize?: number; scanned?: boolean } = {}): Buffer {
  const size = opts.fontSize ?? 9;
  const lead = size * 1.25;
  const width = Math.floor(530 / (size * 0.5));
  const objs: string[] = ["<< /Type /Catalog /Pages 2 0 R >>", "", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  const kids: string[] = [];
  for (const text of pageTexts) {
    let stream: string;
    if (opts.scanned) {
      stream = "0.75 g\n" + Array.from({ length: 40 }, (_, i) => `40 ${740 - i * 17} ${300 + ((i * 97) % 230)} 9 re f`).join("\n");
    } else {
      const lines = wrap(text, width).slice(0, Math.floor(720 / lead));
      stream = `BT /F1 ${size} Tf 40 760 Td ${lead} TL\n${lines.map((l) => `(${pdfString(l)}) '`).join("\n")}\nET`;
    }
    objs.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${objs.length} 0 R >>`);
    kids.push(`${objs.length} 0 R`);
  }
  objs[1] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${kids.length} >>`;
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

/** The text of each `[Page N]` / `[Slide N]` section, markers dropped (the app adds its own when it reads the PDF). */
const sections = (text: string, marker: "Page" | "Slide") =>
  text
    .split(new RegExp(`\\[${marker} \\d+\\]\\s*`))
    .map((t) => t.trim())
    .filter(Boolean);

/** The file a source is written as: transcripts as text, everything else as a PDF. */
const fileName = (s: FixtureSource) =>
  `${s.title.replace(/\.(pdf|pptx|m4a|mp4)$/i, "").replace(/[/:]/g, "-")}.${s.kind === "transcript" ? "txt" : "pdf"}`;

function write(dir: string, s: FixtureSource) {
  const file = join(dir, fileName(s));
  if (s.kind === "scanned") writeFileSync(file, pdf(Array.from({ length: s.units }, () => ""), { scanned: true }));
  else if (s.kind === "slides") writeFileSync(file, pdf(sections(s.text, "Slide"), { fontSize: 14 }));
  else if (s.kind === "transcript") writeFileSync(file, s.text.replace(/^\[Transcript\]\s*/, ""));
  else writeFileSync(file, pdf(sections(s.text, "Page")));
}

/** Speak a transcript into an .m4a with macOS `say` (timestamps left out). */
function speak(dir: string, s: FixtureSource) {
  const base = s.title.replace(/\.(m4a|mp4)$/i, "").replace(/[/:]/g, "-");
  const script = join(dir, `${base}.speech.txt`);
  const aiff = join(dir, `${base}.aiff`);
  writeFileSync(script, s.text.replace(/\[[^\]]*\]/g, " "));
  execFileSync("say", ["-r", "170", "-f", script, "-o", aiff]);
  execFileSync("afconvert", ["-f", "m4af", "-d", "aac", "-b", "48000", aiff, join(dir, `${base}.m4a`)]);
  rmSync(aiff);
  rmSync(script);
}

it.skipIf(!OUT)(
  "writes the test notebooks as files",
  () => {
    for (const make of ALL_NOTEBOOKS) {
      const nb = make();
      const dir = join(OUT!, nb.name);
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
      for (const s of nb.sources) write(dir, s);
      writeFileSync(
        join(dir, "QUESTIONS.md"),
        `# ${nb.name}: questions to ask\n\nEach answer is hidden deep in one source.\n\n${nb.needles
          .map((n) => {
            const src = nb.sources.find((s) => s.title === n.sourceTitle)!;
            return `- **${n.question}**\n  Answer contains “${n.answer}”, from *${fileName(src)}*${src.kind === "transcript" ? " (or its recording)" : ""}.`;
          })
          .join("\n")}\n`
      );
      if (process.env.MAKE_TEST_AUDIO) {
        const audioDir = join(dir, "recordings");
        mkdirSync(audioDir, { recursive: true });
        const picks = nb.sources.filter(
          (s) => s.kind === "transcript" && (/^Lecture (1|2|43) recording/.test(s.title) || /day 4/.test(s.title))
        );
        for (const s of picks) speak(audioDir, s);
      }
    }
  },
  60 * 60 * 1000
);
