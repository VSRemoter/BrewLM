/**
 * Runs inside the hidden diagram frame (mermaid.ts), never in the app's page.
 * Mermaid draws in whatever document it runs in, to measure text, before it
 * hands back the svg; here that document's own policy lets nothing load from
 * outside, so a hostile diagram (a picture shape, a C4 sprite, CSS with a
 * url()) can't phone home while it's drawn. The app's page only ever gets the
 * finished svg, which it cleans again before showing it.
 */
import mermaid from "mermaid";

/** Labels may carry a little HTML (bold, line breaks), never anything that loads. */
const LABEL_PURIFY = {
  FORBID_TAGS: ["img", "image", "picture", "source", "video", "audio", "iframe", "object", "embed", "link", "style", "svg", "math", "a", "form", "input", "button"],
  FORBID_ATTR: ["src", "srcset", "href", "xlink:href", "background", "poster", "style"],
};

mermaid.initialize({
  startOnLoad: false,
  theme: "neutral",
  securityLevel: "strict",
  fontFamily: "inherit",
  dompurifyConfig: LABEL_PURIFY,
  // What a diagram's own %%{init}%% or front matter may not change.
  secure: [
    "secure",
    "securityLevel",
    "startOnLoad",
    "maxTextSize",
    "suppressErrorRendering",
    "maxEdges",
    "dompurifyConfig",
    "theme",
    "themeCSS",
    "themeVariables",
    "fontFamily",
    "altFontFamily",
  ],
});

let seq = 0;

async function draw(src: string, hostStyle: string): Promise<string> {
  const host = document.createElement("div");
  host.style.cssText = hostStyle;
  document.body.appendChild(host);
  try {
    return (await mermaid.render(`om-mmd-${seq++}`, src, host)).svg;
  } finally {
    host.remove();
  }
}

(window as unknown as { brewDiagram?: typeof draw }).brewDiagram = draw;
