// The text a chat copy puts on the clipboard. The browser leaves list numbers out
// of a selection, because they are CSS markers and not text in the page.
import type { ClipboardEvent } from "react";

const INDENT = "    ";
const COPIED_STYLES = [
  "display", "flex-direction", "list-style-type", "color", "background-color", "font-family", "font-size", "font-style", "font-weight", "line-height", "text-align",
  "text-decoration-line", "text-transform", "white-space", "margin", "padding", "border-width", "border-style", "border-color", "border-radius",
];

interface NumberedItem {
  marker: string;
  /** The item's first text, which its number goes in front of. */
  text: Text;
}

function selectable(text: Text): boolean {
  return text.parentElement !== null && getComputedStyle(text.parentElement).userSelect !== "none";
}

function textsIn(item: Element): Text[] {
  const walker = document.createTreeWalker(item, NodeFilter.SHOW_TEXT);
  const texts: Text[] = [];
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (node instanceof Text && node.data.trim() && selectable(node)) texts.push(node);
  }
  return texts;
}

function numberOf(item: Element): number {
  const list = item.parentElement;
  if (!(list instanceof HTMLOListElement)) return 0;
  let passed = 0;
  for (let at: Element | null = item; at; at = at.previousElementSibling, passed += 1) {
    if (at instanceof HTMLLIElement && at.hasAttribute("value")) return at.value + passed;
  }
  return list.start + passed - 1;
}

/** The items whose number shows and whose start is selected. Words picked inside one item are not an item. */
function numberedItems(range: Range): NumberedItem[] {
  const common = range.commonAncestorContainer;
  const root = common instanceof Element ? common : common.parentElement;
  if (!root || range.collapsed) return [];
  const items = [...root.querySelectorAll("ol > li")];
  for (let item = root.closest("li"); item; item = item.parentElement?.closest("li") ?? null) {
    if (item.matches("ol > li")) items.unshift(item);
  }
  return items.flatMap((item) => {
    if (getComputedStyle(item).listStyleType !== "decimal") return [];
    const texts = textsIn(item);
    const text = texts[0];
    if (!text) return [];
    const start = text.data.search(/\S/);
    if (range.comparePoint(text, start) !== 0 || range.comparePoint(text, start + 1) !== 0) return [];
    const last = texts.findLast((each) => each.parentElement?.closest("li") === item) ?? text;
    if (item.contains(range.startContainer) && range.comparePoint(last, last.data.trimEnd().length) > 0) return [];
    let depth = 0;
    for (let outer = item.parentElement?.closest("li"); outer; outer = outer.parentElement?.closest("li")) depth += 1;
    return [{ marker: `${INDENT.repeat(depth)}${numberOf(item)}. `, text }];
  });
}

/** The selection as plain text, with the numbers of its numbered lists. */
export function selectedText(): string {
  const selection = window.getSelection();
  if (!selection?.rangeCount) return selection?.toString() ?? "";
  const range = selection.getRangeAt(0);
  const added: Element[] = [];
  let lead = "";
  try {
    for (const { marker, text } of numberedItems(range)) {
      // a selection that starts inside this text would leave out what goes in front of it
      if (text === range.startContainer) lead += marker;
      else {
        const span = document.createElement("span");
        span.style.whiteSpace = "pre";
        span.textContent = marker;
        text.before(span);
        added.push(span);
      }
    }
    return lead + selection.toString();
  } finally {
    // gone before the browser paints, so the chat never shows them
    for (const span of added) span.remove();
  }
}

function backgroundBehind(element: Element | null): string {
  for (let at = element; at; at = at.parentElement) {
    const color = getComputedStyle(at).backgroundColor;
    if (color !== "rgba(0, 0, 0, 0)") return color;
  }
  return "";
}

/** The selection as HTML that looks the same without the app's stylesheet. */
function selectedHtml(range: Range): string {
  // a page of its own, so copied pictures are not fetched again
  const page = document.implementation.createHTMLDocument("");
  const copy = (node: Node): Node | null => {
    if (!range.intersectsNode(node)) return null;
    if (node instanceof Text) {
      const text = node.data.slice(node === range.startContainer ? range.startOffset : 0, node === range.endContainer ? range.endOffset : undefined);
      return text && selectable(node) ? page.createTextNode(text) : null;
    }
    if (!(node instanceof HTMLElement) || node.matches("button:empty")) return null;
    const style = getComputedStyle(node);
    if (style.display === "none") return null;
    const out = page.importNode(node, false);
    out.removeAttribute("class");
    for (const name of COPIED_STYLES) out.style.setProperty(name, style.getPropertyValue(name));
    if (node instanceof HTMLImageElement) out.setAttribute("src", node.src);
    let first = true;
    for (const child of node.childNodes) {
      const copied = copy(child);
      if (!copied) continue;
      out.append(copied);
      if (first && node instanceof HTMLOListElement && child instanceof HTMLLIElement) {
        out.setAttribute("start", String(numberOf(child)));
        first = false;
      }
    }
    return node.hasChildNodes() && !out.hasChildNodes() ? null : out;
  };
  const common = range.commonAncestorContainer;
  let root = common instanceof Element ? common : common.parentElement;
  let list = root?.closest("ol, ul");
  for (; list; list = list.parentElement?.closest("ol, ul")) root = list;
  const holder = page.createElement("div");
  for (const node of root?.matches("ol, ul") ? [root] : root?.childNodes ?? []) {
    const copied = copy(node);
    if (!copied) continue;
    holder.append(copied);
    if (copied instanceof HTMLElement && node instanceof Element) copied.style.backgroundColor = backgroundBehind(node);
  }
  return holder.innerHTML;
}

/** Copy handler for a chat list. A selection with no numbered item stays the browser's own copy. */
export function copyNumbered(event: ClipboardEvent): void {
  const selection = window.getSelection();
  const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
  if (!range || !numberedItems(range).length) return;
  event.preventDefault();
  event.clipboardData.setData("text/plain", selectedText());
  event.clipboardData.setData("text/html", selectedHtml(range));
}
