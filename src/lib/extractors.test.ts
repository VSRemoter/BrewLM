// @vitest-environment jsdom
import { zipSync, strToU8 } from "fflate";
import { describe, expect, it } from "vitest";
import { buildPptx } from "./docfile";
import { extractFileText } from "./extractors";

/** A .docx whose directory claims its text unpacks to `claimed` bytes. */
function docx(claimed?: number): File {
  const zip = zipSync({ "word/document.xml": strToU8("<w:document><w:body/></w:document>") });
  if (claimed !== undefined) {
    // Central directory entry (PK\1\2): uncompressed size at offset 24.
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    for (let i = 0; i < zip.length - 4; i++)
      if (view.getUint32(i, true) === 0x02014b50) view.setUint32(i + 24, claimed, true);
  }
  return new File([zip], "bomb.docx");
}

describe("zip bombs", () => {
  it("refuses an office file that would unpack to more than 300 MB", async () => {
    await expect(extractFileText(docx(400 * 1024 * 1024))).rejects.toThrow(/300 MB/);
  });
});

const PML = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const shape = (ph: string, text: string) =>
  `<p:sp><p:nvSpPr><p:nvPr>${ph}</p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp>`;
const notesRel = (target: string) =>
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="${target}"/></Relationships>`;

describe("pptx speaker notes", () => {
  it("adds each slide's notes after its text, following the slide's link to its notes page", async () => {
    const zip = zipSync({
      "ppt/slides/slide1.xml": strToU8(`<p:sld ${PML}><p:cSld><p:spTree>${shape("", "Calcium channels")}</p:spTree></p:cSld></p:sld>`),
      "ppt/slides/slide2.xml": strToU8(`<p:sld ${PML}><p:cSld><p:spTree></p:spTree></p:cSld></p:sld>`),
      "ppt/slides/slide3.xml": strToU8(`<p:sld ${PML}><p:cSld><p:spTree>${shape("", "No notes here")}</p:spTree></p:cSld></p:sld>`),
      // Notes pages numbered differently from their slides: the link decides.
      "ppt/slides/_rels/slide1.xml.rels": strToU8(notesRel("../notesSlides/notesSlide7.xml")),
      "ppt/slides/_rels/slide2.xml.rels": strToU8(notesRel("/ppt/notesSlides/notesSlide3.xml")),
      "ppt/notesSlides/notesSlide7.xml": strToU8(
        `<p:notes ${PML}><p:cSld><p:spTree>${shape('<p:ph type="sldImg"/>', "")}${shape('<p:ph type="body" idx="1"/>', "Ziconotide blocks Cav2.2 — on the exam")}${shape('<p:ph type="sldNum" idx="5"/>', "1")}</p:spTree></p:cSld></p:notes>`
      ),
      "ppt/notesSlides/notesSlide3.xml": strToU8(
        `<p:notes ${PML}><p:cSld><p:spTree>${shape('<p:ph type="body" idx="1"/>', "Only spoken")}</p:spTree></p:cSld></p:notes>`
      ),
    });
    const { text } = await extractFileText(new File([zip], "lecture.pptx"));
    expect(text).toBe(
      "[Slide 1]\nCalcium channels\nSpeaker notes:\nZiconotide blocks Cav2.2 — on the exam\n\n" +
        "[Slide 2]\nSpeaker notes:\nOnly spoken\n\n" +
        "[Slide 3]\nNo notes here"
    );
  });

  it("reads the notes of a deck BrewLM wrote (checked in real PowerPoint)", async () => {
    const bytes = buildPptx(
      [
        { layout: "title", title: "Pain pathways" },
        { layout: "bullets", title: "Nav1.8", bullets: [{ text: "Nociceptor sodium channel" }], notes: "Ask why it resists TTX.\nThat's a favourite question." },
      ],
      { title: "Pain" }
    );
    const { text } = await extractFileText(new File([bytes], "pain.pptx"));
    expect(text).toMatch(/\[Slide 2\]\nNav1\.8\nNociceptor sodium channel\n[^[]*Speaker notes:\nAsk why it resists TTX\.\nThat's a favourite question\.$/);
    expect(text).not.toMatch(/\[Slide 1\][^[]*Speaker notes/);
  });
});
