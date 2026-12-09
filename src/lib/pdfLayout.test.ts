import { describe, expect, it } from "vitest";
import { layoutPageText, type LayoutItem } from "./pdfLayout";

const SIZE = 10;
/** A run of words starting at x on the line at y, as pdf.js might hand it over (one piece per word). */
function words(text: string, x: number, y: number): LayoutItem[] {
  const out: LayoutItem[] = [];
  let at = x;
  for (const w of text.split(" ")) {
    const width = w.length * SIZE * 0.5;
    out.push({ str: w, x: at, y, w: width, size: SIZE });
    at += width + SIZE * 0.28;
  }
  return out;
}

describe("layoutPageText", () => {
  it("keeps lines and paragraphs", () => {
    const items = [
      ...words("Renal physiology", 50, 704),
      ...words("The nephron filters blood.", 50, 680),
      ...words("It has two parts.", 50, 668),
      ...words("Second paragraph starts here.", 50, 640),
    ];
    expect(layoutPageText(items)).toBe("Renal physiology\n\nThe nephron filters blood.\nIt has two parts.\n\nSecond paragraph starts here.");
  });

  it("keeps table cells apart", () => {
    const row = (y: number, a: string, b: string, c: string) => [...words(a, 50, y), ...words(b, 220, y), ...words(c, 380, y)];
    const items = [...row(500, "Drug", "Dose", "Half-life"), ...row(488, "Atenolol", "50 mg", "6 h"), ...row(476, "Metoprolol", "100 mg", "4 h")];
    expect(layoutPageText(items)).toBe("Drug | Dose | Half-life\nAtenolol | 50 mg | 6 h\nMetoprolol | 100 mg | 4 h");
  });

  it("reads a two-column page one column at a time", () => {
    const items: LayoutItem[] = [];
    for (let i = 0; i < 12; i++) {
      const y = 700 - i * 12;
      items.push(...words(`left column sentence number ${i} goes on`, 50, y));
      items.push(...words(`right column sentence number ${i} goes on`, 320, y));
    }
    const text = layoutPageText(items);
    const lines = text.split("\n").filter(Boolean);
    expect(lines[0]).toBe("left column sentence number 0 goes on");
    expect(lines[11]).toBe("left column sentence number 11 goes on");
    expect(lines[12]).toBe("right column sentence number 0 goes on");
    expect(text).not.toContain("|");
  });

  it("joins pieces split mid-word without a space", () => {
    const items: LayoutItem[] = [
      { str: "Hydro", x: 50, y: 500, w: 25, size: SIZE },
      { str: "chlorothiazide", x: 75, y: 500, w: 70, size: SIZE },
    ];
    expect(layoutPageText(items)).toBe("Hydrochlorothiazide");
  });

  it("is empty for a page with no text", () => {
    expect(layoutPageText([])).toBe("");
  });
});
