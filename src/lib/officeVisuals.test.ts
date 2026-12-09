// @vitest-environment jsdom
import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { chartText, docxImages, extractFileText, pptxSlideImages } from "./extractors";

const PML = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const rels = (list: [string, string][]) =>
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${list
    .map(([type, target], i) => `<Relationship Id="rId${i + 1}" Type="${REL}/${type}" Target="${target}"/>`)
    .join("")}</Relationships>`;
const slide = (body: string) => `<p:sld ${PML}><p:cSld><p:spTree>${body}</p:spTree></p:cSld></p:sld>`;
const text = (t: string) => `<p:sp><p:txBody><a:p><a:r><a:t>${t}</a:t></a:r></a:p></p:txBody></p:sp>`;
const cell = (t: string) => `<a:tc><a:txBody><a:p><a:r><a:t>${t}</a:t></a:r></a:p></a:txBody></a:tc>`;
const table = (rows: string[][]) =>
  `<p:graphicFrame><a:graphic><a:graphicData><a:tbl>${rows.map((r) => `<a:tr>${r.map(cell).join("")}</a:tr>`).join("")}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;

const CHART = `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart>
<c:title><c:tx><c:rich><a:p><a:r><a:t>Revenue by year</a:t></a:r></a:p></c:rich></c:tx></c:title>
<c:plotArea><c:barChart><c:ser>
<c:tx><c:strRef><c:strCache><c:pt idx="0"><c:v>Revenue ($m)</c:v></c:pt></c:strCache></c:strRef></c:tx>
<c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>2023</c:v></c:pt><c:pt idx="1"><c:v>2024</c:v></c:pt></c:strCache></c:strRef></c:cat>
<c:val><c:numRef><c:numCache><c:pt idx="1"><c:v>140</c:v></c:pt><c:pt idx="0"><c:v>120</c:v></c:pt></c:numCache></c:numRef></c:val>
</c:ser></c:barChart></c:plotArea></c:chart></c:chartSpace>`;

/** Bytes that are big enough to count as a picture. */
const picture = (seed: number) => new Uint8Array(10_000).map((_, i) => (i * seed) % 251);

function deck(): Uint8Array {
  return zipSync({
    "ppt/slides/slide1.xml": strToU8(slide(text("Beta blockers") + table([["Drug", "Dose"], ["Atenolol", "50 mg"]]))),
    "ppt/slides/_rels/slide1.xml.rels": strToU8(rels([["chart", "../charts/chart1.xml"], ["image", "../media/image1.png"], ["image", "../media/logo.png"]])),
    "ppt/charts/chart1.xml": strToU8(CHART),
    "ppt/slides/slide2.xml": strToU8(slide(text("Second"))),
    "ppt/slides/_rels/slide2.xml.rels": strToU8(rels([["image", "../media/logo.png"], ["image", "../media/icon.png"], ["image", "../media/diagram.emf"]])),
    "ppt/slides/slide3.xml": strToU8(slide(text("Third"))),
    "ppt/slides/_rels/slide3.xml.rels": strToU8(rels([["image", "../media/logo.png"], ["image", "../media/image1.png"]])),
    "ppt/slides/slide4.xml": strToU8(slide(text("Fourth"))),
    "ppt/slides/_rels/slide4.xml.rels": strToU8(rels([["image", "../media/logo.png"]])),
    "ppt/media/image1.png": picture(3),
    "ppt/media/logo.png": picture(5),
    "ppt/media/icon.png": new Uint8Array(500),
    "ppt/media/diagram.emf": picture(7),
  });
}

describe("slide decks", () => {
  it("keeps table rows and reads chart data", async () => {
    const { text: out } = await extractFileText(new File([deck()], "lecture.pptx"));
    expect(out).toContain("[Slide 1]\nBeta blockers\nDrug | Dose\nAtenolol | 50 mg");
    expect(out).toContain("Chart: Revenue by year\nRevenue ($m): 2023 = 120, 2024 = 140");
  });

  it("lists the pictures worth describing, once each, without logos, icons or EMF", () => {
    const images = pptxSlideImages(deck());
    expect(images.map((i) => [i.slide, i.mime])).toEqual([[1, "image/png"]]);
  });

  it("reads a chart on its own", () => {
    expect(chartText(CHART)).toBe("Chart: Revenue by year\nRevenue ($m): 2023 = 120, 2024 = 140");
  });
});

describe("Word tables", () => {
  it("come out a row per line", async () => {
    const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
    const wc = (t: string) => `<w:tc><w:p><w:r><w:t>${t}</w:t></w:r></w:p></w:tc>`;
    const xml = `<w:document ${W}><w:body><w:p><w:r><w:t>Holdings</w:t></w:r></w:p><w:tbl><w:tr>${wc("Case")}${wc("Rule")}</w:tr><w:tr>${wc("Palsgraf")}${wc("Foreseeability")}</w:tr></w:tbl></w:body></w:document>`;
    const file = new File([zipSync({ "word/document.xml": strToU8(xml) })], "cases.docx");
    expect((await extractFileText(file)).text).toBe("Holdings\nCase | Rule\nPalsgraf | Foreseeability");
  });
});

describe("Word pictures", () => {
  it("leave a numbered marker where they sit, and are listed with the same numbers", async () => {
    const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
    const pic = (rid: string) => `<w:p><w:r><w:drawing><a:graphic><a:graphicData><a:blip r:embed="${rid}"/></a:graphicData></a:graphic></w:drawing></w:r></w:p>`;
    const para = (t: string) => `<w:p><w:r><w:t>${t}</w:t></w:r></w:p>`;
    const xml = `<w:document ${W}><w:body>${para("The nephron")}${pic("rId1")}${para("Icon next")}${pic("rId2")}${para("Then")}${pic("rId3")}</w:body></w:document>`;
    const rel = (id: string, target: string) => `<Relationship Id="${id}" Type="${REL}/image" Target="${target}"/>`;
    const zip = zipSync({
      "word/document.xml": strToU8(xml),
      "word/_rels/document.xml.rels": strToU8(
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rel("rId1", "media/nephron.png")}${rel("rId2", "media/icon.png")}${rel("rId3", "media/loop.jpg")}</Relationships>`
      ),
      "word/media/nephron.png": picture(3),
      "word/media/icon.png": new Uint8Array(300),
      "word/media/loop.jpg": picture(9),
    });
    const { text: out } = await extractFileText(new File([zip], "notes.docx"));
    expect(out).toBe("The nephron\n[Picture 1]\nIcon next\nThen\n[Picture 2]");
    expect(docxImages(zip).map((p) => [p.n, p.mime])).toEqual([
      [1, "image/png"],
      [2, "image/jpeg"],
    ]);
  });
});
