/**
 * Realistic heavy-user notebooks, made up but sized like the real thing, for
 * checking BrewLM at the scale its users work at (scale.test.ts, and the real
 * files writeTestNotebooks.test.ts makes for trying them in the app):
 *
 * - Med block: an 800-page review book, 60 lecture slide decks and 60
 *   one-hour lecture transcripts.
 * - PhD literature review: 150 papers.
 * - Bar prep: three 250-page outlines, five review-day transcripts (one of
 *   them five hours) and
 *   a scanned reading with no text layer.
 *
 * Each hides a few facts ("needles") deep inside, with the question a
 * student would ask about them, so retrieval can be checked end to end.
 * Deterministic: the same text every run.
 */

export interface FixtureSource {
  title: string;
  kind: "book" | "slides" | "transcript" | "paper" | "outline" | "scanned";
  /** What the app would store: `[Page N]` for PDFs, `[Slide N]` for decks, `[mm:00]` stamps for transcripts. */
  text: string;
  /** Pages (PDFs), slides (decks) or minutes (transcripts). */
  units: number;
  /** A scan's printed text, `[Page N]` per page: on paper only, so `text` is empty until the image reader reads it. */
  scanText?: string;
}

export interface Needle {
  question: string;
  /** A word only the passage that answers it contains. */
  answer: string;
  sourceTitle: string;
  /** Only findable once the image reader has read the source (a scan). */
  needsVision?: boolean;
}

export interface FixtureNotebook {
  name: string;
  sources: FixtureSource[];
  needles: Needle[];
}

/* ------------------------------- text maker ------------------------------- */

function rng(seed: number) {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 4294967296;
  };
}

const SYLLABLES = "ba be bi bo bu ca ce ci co da de di do fa fe fi ga ge go ha he hi ka ke ki ko la le li lo lu ma me mi mo mu na ne ni no pa pe pi po ra re ri ro sa se si so ta te ti to va ve vi vo za ze zi".split(" ");
const COMMON =
  "the of and to in is that for with as on by this are be it from at or an which can its these was more when also may have has not but their other most such into between than both only".split(" ");

/** A vocabulary of made-up technical words: real books have tens of thousands of distinct terms, not a few dozen. */
const VOCAB: string[] = (() => {
  const r = rng(7);
  const out = new Set<string>();
  while (out.size < 6000) {
    const n = 2 + Math.floor(r() * 3);
    let w = "";
    for (let i = 0; i < n; i++) w += SYLLABLES[Math.floor(r() * SYLLABLES.length)];
    out.add(w);
  }
  return [...out];
})();

/** Prose on one topic: mostly its own terms, some shared ones, sentences of 12–24 words. */
function prose(seed: number, words: number): string {
  const r = rng(seed);
  const topic = Array.from({ length: 250 }, () => VOCAB[Math.floor(r() * VOCAB.length)]);
  const out: string[] = [];
  let sentence: string[] = [];
  let len = 12 + Math.floor(r() * 12);
  for (let i = 0; i < words; i++) {
    const roll = r();
    sentence.push(roll < 0.45 ? COMMON[Math.floor(r() * COMMON.length)] : roll < 0.9 ? topic[Math.floor(r() * topic.length)] : VOCAB[Math.floor(r() * VOCAB.length)]);
    if (sentence.length >= len) {
      const s = sentence.join(" ");
      out.push(s.charAt(0).toUpperCase() + s.slice(1) + ".");
      sentence = [];
      len = 12 + Math.floor(r() * 12);
    }
  }
  if (sentence.length) out.push(sentence.join(" ") + ".");
  return out.join(" ");
}

/** Insert `fact` into `text` around `at` (0–1), on a sentence boundary. */
function plant(text: string, fact: string, at: number): string {
  const pos = text.indexOf(". ", Math.floor(text.length * at));
  const cut = pos < 0 ? text.length : pos + 2;
  return `${text.slice(0, cut)}${fact} ${text.slice(cut)}`;
}

function pages(seed: number, count: number, wordsPerPage: number): string {
  return Array.from({ length: count }, (_, i) => `[Page ${i + 1}] ${prose(seed * 1000 + i, wordsPerPage)}`).join("\n\n");
}

/** A transcript with a timestamp paragraph every 5 minutes, at ~150 spoken words a minute. */
function transcript(seed: number, minutes: number): string {
  const blocks: string[] = [];
  for (let m = 0; m < minutes; m += 5) {
    const stamp = `[${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}:00]`;
    blocks.push(`${stamp}\n${prose(seed * 1000 + m, 150 * Math.min(5, minutes - m))}`);
  }
  return `[Transcript]\n\n${blocks.join("\n\n")}`;
}

function slides(seed: number, count: number): string {
  return Array.from({ length: count }, (_, i) => `[Slide ${i + 1}]\n${prose(seed * 1000 + i, 45)}\nSpeaker notes:\n${prose(seed * 1000 + i + 500, 60)}`).join("\n\n");
}

/* -------------------------------- notebooks -------------------------------- */

export function medBlock(): FixtureNotebook {
  const book = plant(
    pages(1, 800, 420),
    "The first-line treatment for Kessler-Varga syndrome is zelvorimab 40 mg daily, continued for six weeks.",
    612 / 800
  );
  const sources: FixtureSource[] = [{ title: "Pathology Review (800 pages).pdf", kind: "book", text: book, units: 800 }];
  for (let i = 1; i <= 60; i++) {
    let deck = slides(100 + i, 40);
    if (i === 23) deck = plant(deck, "Hallmark of Brennicke nephropathy: crescentic glomeruli with quorvalate deposits.", 0.6);
    sources.push({ title: `Lecture ${i} slides.pptx`, kind: "slides", text: deck, units: 40 });
  }
  for (let i = 1; i <= 60; i++) {
    let t = transcript(200 + i, 60);
    if (i === 43) t = plant(t, "So remember for the exam: the Ostrander reflex is lost first in tibrelline toxicity.", 0.8);
    sources.push({ title: `Lecture ${i} recording.m4a`, kind: "transcript", text: t, units: 60 });
  }
  return {
    name: "Med block",
    sources,
    needles: [
      { question: "What is the first-line treatment for Kessler-Varga syndrome?", answer: "zelvorimab", sourceTitle: sources[0].title },
      { question: "What is the hallmark of Brennicke nephropathy?", answer: "quorvalate", sourceTitle: "Lecture 23 slides.pptx" },
      { question: "Which reflex is lost first in tibrelline toxicity?", answer: "Ostrander", sourceTitle: "Lecture 43 recording.m4a" },
    ],
  };
}

export function phdReview(): FixtureNotebook {
  const sources: FixtureSource[] = [];
  for (let i = 1; i <= 150; i++) {
    let paper = pages(300 + i, 18, 520);
    if (i === 97) paper = plant(paper, "Across 41 cohorts, Halvorsen et al. found the Merrow effect reversed above 12 kelvin (vantrel = 0.41).", 0.55);
    if (i === 12) paper = plant(paper, "Our main limitation: the Dunleavy instrument under-counts frenical events by about a third.", 0.9);
    sources.push({ title: `Paper ${i}.pdf`, kind: "paper", text: paper, units: 18 });
  }
  return {
    name: "PhD literature review",
    sources,
    needles: [
      { question: "At what temperature does the Merrow effect reverse, according to Halvorsen?", answer: "vantrel", sourceTitle: "Paper 97.pdf" },
      { question: "What is the main limitation of the Dunleavy instrument?", answer: "frenical", sourceTitle: "Paper 12.pdf" },
    ],
  };
}

export function barPrep(): FixtureNotebook {
  const sources: FixtureSource[] = [];
  for (const [i, subject] of ["Contracts", "Torts", "Evidence"].entries()) {
    let outline = pages(400 + i, 250, 450);
    if (subject === "Evidence")
      outline = plant(outline, "Under the Calloway exception, a prior inconsistent statement is admissible only if made under oath at a pellistry hearing.", 0.7);
    sources.push({ title: `${subject} outline.pdf`, kind: "outline", text: outline, units: 250 });
  }
  for (let i = 1; i <= 5; i++) {
    // Day 4 is a 5-hour marathon: its last hour is past where transcripts used to be cut off.
    const minutes = i === 4 ? 300 : 180;
    let t = transcript(500 + i, minutes);
    if (i === 4) t = plant(t, "And this is the one they always test: the Wexford rule voids any covenant signed during a gorrowind period.", 0.92);
    sources.push({ title: `Bar review day ${i} (${minutes / 60} h).mp4`, kind: "transcript", text: t, units: minutes });
  }
  const scan = plant(
    pages(450, 30, 300),
    "In Marlow v. Quenby the court held that a duty of candor attaches at the zarvenish stage of negotiations.",
    0.5
  );
  sources.push({ title: "Scanned casebook excerpt.pdf", kind: "scanned", text: "", units: 30, scanText: scan });
  return {
    name: "Bar prep",
    sources,
    needles: [
      { question: "When is a prior inconsistent statement admissible under the Calloway exception?", answer: "pellistry", sourceTitle: "Evidence outline.pdf" },
      // Near the end of a 5-hour recording: past where transcripts used to be cut off.
      { question: "What does the Wexford rule void?", answer: "gorrowind", sourceTitle: "Bar review day 4 (5 h).mp4" },
      // On a scanned page: readable only once the image reader has read it.
      {
        question: "What did the court hold in Marlow v. Quenby?",
        answer: "zarvenish",
        sourceTitle: "Scanned casebook excerpt.pdf",
        needsVision: true,
      },
    ],
  };
}

export const ALL_NOTEBOOKS = [medBlock, phdReview, barPrep];
