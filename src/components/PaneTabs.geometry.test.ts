import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

// Paint never moves a box, so these stay out of the lock.
const PAINT = new Set(["color", "background", "background-color", "border-color", "border-radius", "box-shadow", "opacity", "outline-offset", "cursor", "z-index", "scale", "will-change", "pointer-events", "visibility", "user-select", "-webkit-user-select", "-webkit-touch-callout", "scrollbar-width"]);
const TAB_PART = /\.show-pane-tab(s|-close)?(?![\w-])|^\.show-pane-head$/;

function selectors(list: string) {
  const out: string[] = [];
  let depth = 0, current = "";
  for (const char of list) {
    if (char === "(") depth++;
    if (char === ")") depth--;
    if (char === "," && depth === 0) { out.push(current.trim()); current = ""; } else current += char;
  }
  return [...out, current.trim()];
}

/** Each rule on the tab strip, a tab or a part of one, keyed by its media and selector, with every declaration that is not paint. */
function tabRules() {
  const boxes: Record<string, string[]> = {};
  const pseudos: { selector: string; decls: string[] }[] = [];
  for (const sheet of ["src/components/ShowPane.css", "src/components/PaneTray.css"]) {
    const stack: string[] = [];
    let buffer = "";
    for (const char of readFileSync(sheet, "utf8").replace(/\/\*[\s\S]*?\*\//g, "")) {
      if (char === "{") { stack.push(buffer.trim()); buffer = ""; continue; }
      if (char !== "}") { buffer += char; continue; }
      const head = stack.pop()!, decls = buffer.split(";").map((decl) => decl.trim()).filter(Boolean);
      buffer = "";
      if (!decls.length || head.startsWith("@")) continue;
      for (const selector of selectors(head).filter((one) => TAB_PART.test(one) && !one.includes("[data-ghost]"))) {
        if (selector.includes("::")) { pseudos.push({ selector, decls }); continue; }
        const kept = decls.filter((decl) => !PAINT.has(decl.split(":")[0]!.trim()));
        const key = [...stack, selector].join(" ");
        if (kept.length) boxes[key] = [...(boxes[key] ?? []), ...kept];
      }
    }
  }
  return { boxes, pseudos };
}

it("the tab strip, each tab and its parts keep the boxes the drag reads", () => {
  expect(tabRules().boxes).toEqual({
    ".show-pane-head": [
      "display: flex",
      "flex-shrink: 0",
      "align-items: center",
      "gap: 4px",
      "height: var(--head)",
      "padding: 10px 6px 0 12px"
    ],
    ".show-pane-tabs": [
      "position: relative",
      "display: flex",
      "min-width: 0",
      "padding: 2px",
      "overflow-x: auto",
      "overflow-y: hidden"
    ],
    ".show-pane-tab": [
      "position: relative",
      "display: flex",
      "flex-shrink: 0",
      "align-items: center",
      "height: 26px",
      "font-size: 12px",
      "white-space: nowrap"
    ],
    ".show-pane-tab[data-selected]": [
      "font-weight: 500"
    ],
    ".show-pane-tab > [role=\"tab\"]": [
      "display: flex",
      "align-items: center",
      "gap: 6px",
      "min-width: 0",
      "max-width: 168px",
      "height: 100%",
      "padding: 0 2px 0 10px"
    ],
    ".show-pane-tab > [role=\"tab\"] > span": [
      "overflow: hidden",
      "text-overflow: ellipsis"
    ],
    ".show-pane-tab-close": [
      "display: inline-flex",
      "flex-shrink: 0",
      "align-items: center",
      "justify-content: center",
      "width: 18px",
      "height: 18px",
      "margin-right: 4px"
    ],
    "@media (max-width: 767px) .show-pane-head": [
      "height: auto",
      "padding: 6px 0 0 12px"
    ],
    "@media (max-width: 767px) .show-pane-tab": [
      "height: 32px"
    ],
    "@media (max-width: 767px) .show-pane-tab > [role=\"tab\"]": [
      "position: relative",
      "padding-left: 9px"
    ],
    "@media (max-width: 767px) .show-pane-tab-close": [
      "position: relative"
    ]
  });
});

it("a pseudo-element on a tab takes no room in the strip", () => {
  for (const { selector, decls } of tabRules().pseudos.filter(({ decls }) => decls.some((decl) => decl.startsWith("content:")))) {
    expect({ selector, absolute: decls.includes("position: absolute") }).toEqual({ selector, absolute: true });
  }
});
