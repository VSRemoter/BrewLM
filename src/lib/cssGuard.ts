/**
 * Keeps CSS in AI-made drawings (```svg fences, Mermaid diagrams) from
 * loading anything from outside the page.
 *
 * A stylesheet can fetch a web address as surely as an <img> can
 * (`background: url(https://…)`), and the app's policy allows images from
 * any https address (covers, thumbnails). A source that steers the AI could
 * otherwise put the notebook's text into such an address and have it sent the
 * moment the drawing shows. So every style attribute, <style> sheet and
 * presentation attribute that can name a resource keeps only references
 * inside the drawing (`url(#gradient)`); anything else is dropped.
 *
 * Values are read back through the browser's own CSS parser, so escapes
 * (`u\72l(…)`) are already resolved when they're checked; anything left
 * unusual (a backslash, a custom property, var()) is dropped rather than
 * puzzled over.
 */

/** Functions that can load a resource, besides url(). */
const LOADS = /(?:image-set|image|cross-fade|element|src|paint)\s*\(/i;

/** Could this CSS value load something from outside the page? */
export function cssValueSafe(value: string): boolean {
  if (/\\/.test(value)) return false;
  if (/var\s*\(|env\s*\(|attr\s*\(/i.test(value)) return false;
  if (LOADS.test(value)) return false;
  for (const m of value.matchAll(/url\(\s*(['"]?)\s*([^'")]*)/gi)) if (!m[2].trim().startsWith("#")) return false;
  // url( split by a comment or other trickery: refuse anything still mentioning it.
  return !/url\s*\(/i.test(value.replace(/url\(\s*(['"]?)\s*#[^)]*\)/gi, ""));
}

/** Drops every declaration that could load something. */
function cleanDeclarations(style: CSSStyleDeclaration): void {
  for (let i = style.length - 1; i >= 0; i--) {
    const prop = style.item(i);
    if (prop.startsWith("--") || !cssValueSafe(style.getPropertyValue(prop))) style.removeProperty(prop);
  }
}

/** A document with no window: nothing put in it loads or applies to the app. */
let inert: Document | null = null;
function inertDoc(): Document | null {
  if (typeof document === "undefined") return null;
  inert ??= document.implementation.createHTMLDocument("");
  return inert;
}

/** A style attribute's value with only safe declarations left ("" when none). */
export function cleanStyleAttr(value: string): string {
  const doc = inertDoc();
  if (!doc) return "";
  const probe = doc.createElement("div");
  probe.setAttribute("style", value);
  cleanDeclarations(probe.style);
  return probe.style.cssText;
}

// CSSRule.type values (stable across engines and jsdom).
const STYLE_RULE = 1;
const MEDIA_RULE = 4;
const KEYFRAMES_RULE = 7;
const SUPPORTS_RULE = 12;

/**
 * A <style> sheet with only safe rules and declarations left. Imports,
 * fonts, layers and anything else unusual are dropped; so are style rules
 * with nested rules (CSS nesting), rather than cleaned level by level.
 */
export function cleanStyleSheet(text: string): string {
  // A sheet of its own, in no document: parsed, never applied, nothing loaded
  // (replaceSync refuses @import too). Engines without one get nothing.
  let sheet: CSSStyleSheet;
  try {
    sheet = new CSSStyleSheet();
    sheet.replaceSync(text);
  } catch {
    return "";
  }
  {
    const walk = (rules: CSSRuleList): string[] => {
      const out: string[] = [];
      for (const rule of Array.from(rules)) {
        if (rule.type === STYLE_RULE) {
          const r = rule as CSSStyleRule;
          if ((r as { cssRules?: CSSRuleList }).cssRules?.length) continue;
          cleanDeclarations(r.style);
          if (r.style.length) out.push(`${r.selectorText}{${r.style.cssText}}`);
        } else if (rule.type === MEDIA_RULE || rule.type === SUPPORTS_RULE) {
          const r = rule as CSSMediaRule | CSSSupportsRule;
          const cond = rule.type === MEDIA_RULE ? (r as CSSMediaRule).media.mediaText : (r as CSSSupportsRule).conditionText;
          if (!cssValueSafe(cond)) continue;
          const inner = walk(r.cssRules);
          if (inner.length) out.push(`@${rule.type === MEDIA_RULE ? "media" : "supports"} ${cond}{${inner.join("")}}`);
        } else if (rule.type === KEYFRAMES_RULE) {
          const r = rule as CSSKeyframesRule;
          if (!/^[A-Za-z_][\w-]*$/.test(r.name)) continue;
          const frames = Array.from(r.cssRules)
            .map((f) => {
              const k = f as CSSKeyframeRule;
              cleanDeclarations(k.style);
              return `${k.keyText}{${k.style.cssText}}`;
            })
            .join("");
          out.push(`@keyframes ${r.name}{${frames}}`);
        }
        // Anything else (@import, @font-face, @layer, @page…): dropped.
      }
      return out;
    };
    try {
      return walk(sheet.cssRules).join("\n");
    } catch {
      return "";
    }
  }
}

/** Presentation attributes that can name a resource (they're parsed as CSS). */
const RESOURCE_ATTRS = new Set([
  "fill",
  "stroke",
  "filter",
  "clip-path",
  "mask",
  "marker-start",
  "marker-mid",
  "marker-end",
  "cursor",
  "src",
]);

/**
 * DOMPurify hooks for a purifier that cleans drawings: only #refs for links,
 * and CSS that can't load anything.
 */
export function guardDrawingCss(purify: {
  addHook: (
    hook: "uponSanitizeAttribute" | "uponSanitizeElement",
    cb: (node: Element, data: { attrName?: string; attrValue?: string; keepAttr?: boolean; tagName?: string }) => void
  ) => void;
}): void {
  purify.addHook("uponSanitizeAttribute", (_node, data) => {
    const name = (data.attrName ?? "").toLowerCase();
    const value = data.attrValue ?? "";
    if (name === "href" || name === "xlink:href") {
      if (!value.trim().startsWith("#")) data.keepAttr = false;
    } else if (name === "style") {
      const clean = cleanStyleAttr(value);
      if (clean) data.attrValue = clean;
      else data.keepAttr = false;
    } else if (RESOURCE_ATTRS.has(name) && !cssValueSafe(value)) {
      data.keepAttr = false;
    }
  });
  purify.addHook("uponSanitizeElement", (node, data) => {
    if (data.tagName === "style") node.textContent = cleanStyleSheet(node.textContent ?? "");
  });
}
