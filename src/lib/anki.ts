/**
 * Flashcards and quizzes as an Anki import file: tab-separated text with
 * Anki's file headers (Anki 2.1.55+ reads them, so the import needs no
 * settings). File → Import in Anki, then pick the file.
 *
 * Cards are Basic notes; a quiz question becomes a card with its options on
 * the front and the answer and explanation on the back. Each card's source
 * goes on the back, small, so it can be looked up.
 */
import type { DeckItem, Flashcard, QuizQuestion } from "./studyDeck";

/** Text for an HTML field on one line: escaped, line breaks as <br>, no tabs. */
function field(t: string): string {
  return t
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\t/g, " ")
    .replace(/\r?\n/g, "<br>");
}

const sourceLine = (s?: string) => (s ? `<br><br><small>Source: ${field(s)}</small>` : "");

/** A deck name Anki takes: no "::" (that nests decks), no line breaks. */
const deckName = (t: string) => t.replace(/::/g, " ").replace(/\s+/g, " ").trim() || "BrewLM";

export function ankiText(kind: "flashcards" | "quiz", items: DeckItem[], title: string): string {
  const rows = items.map((it) => {
    if (kind === "flashcards") {
      const c = it as Flashcard;
      return `${field(c.front)}\t${field(c.back)}${sourceLine(c.source)}`;
    }
    const q = it as QuizQuestion;
    const letter = (i: number) => String.fromCharCode(65 + i);
    const front = `${field(q.question)}<br><br>${q.options.map((o, i) => `${letter(i)}. ${field(o)}`).join("<br>")}`;
    const answer = q.options[q.answerIndex] ?? "";
    const back = `<b>${letter(q.answerIndex)}. ${field(answer)}</b>${q.explanation ? `<br><br>${field(q.explanation)}` : ""}${sourceLine(q.source)}`;
    return `${front}\t${back}`;
  });
  return [
    "#separator:tab",
    "#html:true",
    "#notetype:Basic",
    `#deck:BrewLM::${deckName(title)}`,
    "#columns:Front\tBack",
    ...rows,
  ].join("\n") + "\n";
}
