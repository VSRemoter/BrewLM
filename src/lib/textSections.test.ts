import { describe, expect, it } from "vitest";
import { textSections } from "./textSections";

describe("textSections", () => {
  it("splits a PDF's text at its page markers", () => {
    const text = "[Page 1] one\n\n[Page 2] two\n\n[Page 3] three";
    const s = textSections(text);
    expect(s.map((x) => x.label)).toEqual(["Page 1", "Page 2", "Page 3"]);
    expect(s.map((x) => text.slice(x.start, x.end)).join("")).toBe(text);
    expect(text.slice(s[1].start, s[1].end)).toBe("[Page 2] two\n\n");
  });

  it("splits other text into sections that cover all of it, on paragraph breaks", () => {
    const para = "word ".repeat(1000).trim();
    const text = Array.from({ length: 30 }, () => para).join("\n\n");
    const s = textSections(text);
    expect(s.length).toBeGreaterThan(5);
    expect(s[0].label).toBe("Section 1");
    expect(s.map((x) => text.slice(x.start, x.end)).join("")).toBe(text);
    for (const x of s.slice(0, -1)) expect(text.slice(x.start, x.end).endsWith("\n\n")).toBe(true);
  });
});
