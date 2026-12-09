import { describe, expect, it } from "vitest";
import { ankiText } from "./anki";

describe("ankiText", () => {
  it("writes flashcards as tab-separated Basic notes with headers", () => {
    const out = ankiText("flashcards", [{ front: "Loop diuretic\tsite?", back: "Thick ascending limb\n(NKCC2)", source: "Renal.pdf p. 12" }], "Renal :: week 3");
    const lines = out.trimEnd().split("\n");
    expect(lines.slice(0, 4)).toEqual(["#separator:tab", "#html:true", "#notetype:Basic", "#deck:BrewLM::Renal week 3"]);
    expect(lines.at(-1)).toBe("Loop diuretic site?\tThick ascending limb<br>(NKCC2)<br><br><small>Source: Renal.pdf p. 12</small>");
  });

  it("puts a quiz question's options on the front and the answer on the back", () => {
    const out = ankiText("quiz", [{ question: "Which is a <beta> blocker?", options: ["Atenolol", "Amlodipine"], answerIndex: 0, explanation: "Ends in -olol." }], "Quiz");
    expect(out.trimEnd().split("\n").at(-1)).toBe(
      "Which is a &lt;beta&gt; blocker?<br><br>A. Atenolol<br>B. Amlodipine\t<b>A. Atenolol</b><br><br>Ends in -olol."
    );
  });
});
