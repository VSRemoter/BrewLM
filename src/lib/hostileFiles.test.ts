// @vitest-environment jsdom
import { gzipSync, zipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";

vi.mock("../platform", () => ({ platform: {} }));
vi.mock("./sync", () => ({ fetchThroughServer: vi.fn() }));

import { extractFileText } from "./extractors";
import { clipSource, clipTitle, MAX_SOURCE_CHARS, STORED_TITLE_MAX, TRUNCATED_NOTE } from "./textLimits";
import { gunzipIfCompressed, PageTooBig, readBody } from "./webFetch";

const MB = 1024 * 1024;
const file = (bytes: Uint8Array, name: string) => new File([bytes as BlobPart], name);

describe("files made to do harm", () => {
  it("refuses a Word file that unpacks to 400 MB, by its stated size", async () => {
    const bomb = zipSync({ "word/document.xml": new Uint8Array(100) });
    // The size the file list claims: 4 bytes, 24 past the entry's "PK\x01\x02".
    const entry = bomb.findIndex((_, i) => bomb[i] === 0x50 && bomb[i + 1] === 0x4b && bomb[i + 2] === 1 && bomb[i + 3] === 2);
    new DataView(bomb.buffer, bomb.byteOffset).setUint32(entry + 24, 400 * MB, true);
    await expect(extractFileText(file(bomb, "essay.docx"))).rejects.toThrow(/unpacks to more than 300 MB/);
  });

  it("never opens a plain zip, a program or a game", async () => {
    const zip = zipSync({ "a.txt": new Uint8Array(MB) });
    await expect(extractFileText(file(zip, "stuff.zip"))).rejects.toThrow(/aren't supported/);
    await expect(extractFileText(file(new Uint8Array([0x4d, 0x5a, 0x90, 0, 3, 0, 0, 0]), "game.exe"))).rejects.toThrow(/unsupported binary/);
    await expect(extractFileText(file(new Uint8Array(4096), "game.iso"))).rejects.toThrow(/unsupported binary/);
  });

  it("stops unpacking a compressed page past the limit, and reads an honest one", async () => {
    await expect(gunzipIfCompressed(gzipSync(new Uint8Array(12 * MB)), 2 * MB)).rejects.toBeInstanceOf(PageTooBig);
    const page = new TextEncoder().encode("<p>hello</p>");
    expect(new TextDecoder().decode(await gunzipIfCompressed(gzipSync(page)))).toBe("<p>hello</p>");
    expect(await gunzipIfCompressed(page)).toBe(page);
  });

  it("stops downloading a link past the limit, whatever size it claims", async () => {
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(c) {
        sent += MB;
        c.enqueue(new Uint8Array(MB));
      },
    });
    await expect(readBody(new Response(endless), 5 * MB)).rejects.toThrow(/over 200 MB/);
    expect(sent).toBeLessThan(10 * MB);
    await expect(readBody(new Response("x", { headers: { "content-length": String(900 * MB) } }))).rejects.toBeInstanceOf(PageTooBig);
    expect(new TextDecoder().decode(await readBody(new Response("fine")))).toBe("fine");
  });
});

describe("text limits", () => {
  it("shortens a runaway title and leaves the rest alone", () => {
    expect(clipTitle("Biology 101")).toBe("Biology 101");
    const long = clipTitle("😀".repeat(5000));
    expect(long.length).toBeLessThanOrEqual(STORED_TITLE_MAX);
    expect(long.endsWith("😀…")).toBe(true);
  });

  it("cuts a source past the limit, and says so", () => {
    const whole = "a".repeat(MAX_SOURCE_CHARS);
    expect(clipSource(whole)).toBe(whole);
    expect(clipSource(whole + "b".repeat(5000))).toBe(whole + TRUNCATED_NOTE);
    // Text an extractor already cut isn't cut again.
    expect(clipSource(whole + TRUNCATED_NOTE)).toBe(whole + TRUNCATED_NOTE);
  });
});
