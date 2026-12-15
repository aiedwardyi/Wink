// Drag handles and Copy for the phone's Select text: phones draw neither for a
// selection a script made, so these stand in for them.

const EDGE = 8;
/** Touch box width in styles.css. */
const GRIP = 44;
const COPY_CLASS =
  "rounded-full border border-hairline/50 bg-card px-4 py-2 text-[14px] text-ink shadow-2xl shadow-black/60";

type End = "start" | "end";

export interface SelectHandles {
  owns(target: EventTarget | null): boolean;
  remove(): void;
}

function grip(end: End): HTMLElement {
  const el = document.createElement("div");
  el.setAttribute("data-select-handle", end);
  el.setAttribute("aria-hidden", "true");
  return el;
}

function lines(range: Range): DOMRect[] {
  return Array.from(range.getClientRects()).filter((rect) => rect.width || rect.height);
}

function caretAt(doc: Document, x: number, y: number): [Node, number] | null {
  const range = doc.caretRangeFromPoint?.(x, y);
  if (range) return [range.startContainer, range.startOffset];
  const position = doc.caretPositionFromPoint?.(x, y);
  return position ? [position.offsetNode, position.offset] : null;
}

export function frameTransform(frame: Element | null) {
  const zoom = document.body.currentCSSZoom || 1;
  if (!frame) return { left: 0, top: 0, scaleX: 1, scaleY: 1, zoom };
  const rect = frame.getBoundingClientRect();
  const scaleX = frame.clientWidth ? rect.width / frame.clientWidth : 1;
  const scaleY = frame.clientHeight ? rect.height / frame.clientHeight : 1;
  return {
    left: rect.left + frame.clientLeft * scaleX,
    top: rect.top + frame.clientTop * scaleY,
    scaleX,
    scaleY,
    zoom,
  };
}

export function toHostPoint(frame: Element | null, x: number, y: number) {
  const t = frameTransform(frame);
  return { x: (t.left + x * t.scaleX) / t.zoom, y: (t.top + y * t.scaleY) / t.zoom };
}

export function rectToHost(rect: DOMRect, doc: Document) {
  const t = frameTransform(doc.defaultView?.frameElement ?? null);
  return {
    left: (t.left + rect.left * t.scaleX) / t.zoom,
    right: (t.left + rect.right * t.scaleX) / t.zoom,
    top: (t.top + rect.top * t.scaleY) / t.zoom,
    bottom: (t.top + rect.bottom * t.scaleY) / t.zoom,
  };
}

export function pointToDoc(x: number, y: number, doc: Document) {
  const t = frameTransform(doc.defaultView?.frameElement ?? null);
  return {
    x: (x * t.zoom - t.left) / t.scaleX,
    y: (y * t.zoom - t.top) / t.scaleY,
  };
}

export async function copySelection(text: string, doc: Document): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // no clipboard off a secure page, or a refused write: the selection is still live
    return doc.execCommand?.("copy") ?? false;
  }
}

export function showSelectHandles(row: Element, content: Element, copyLabel: string, onCopy: () => void): SelectHandles {
  const doc = row.ownerDocument;
  const win = doc.defaultView ?? window;
  const layer = document.createElement("div");
  layer.setAttribute("data-select-handles", "");
  const handles = { start: grip("start"), end: grip("end") };
  const copy = document.createElement("button");
  copy.type = "button";
  copy.setAttribute("data-select-copy", "");
  copy.className = COPY_CLASS;
  copy.textContent = copyLabel;
  layer.append(handles.start, handles.end, copy);
  document.body.append(layer);

  const current = () => {
    const sel = win.getSelection();
    const range = sel?.rangeCount ? sel.getRangeAt(0) : null;
    return range && !range.collapsed && content.contains(range.commonAncestorContainer) ? range : null;
  };

  const place = () => {
    const range = current();
    const rects = range ? lines(range).map((rect) => rectToHost(rect, doc)) : [];
    const first = rects[0];
    const last = rects.at(-1);
    layer.hidden = !first || !last;
    if (!first || !last) return;
    // the start box stays on screen while its dot keeps the anchor
    const shift = Math.max(0, GRIP - first.left);
    handles.start.style.transform = `translate(${first.left + shift}px, ${first.bottom}px)`;
    handles.start.style.setProperty("--grip-shift", `${shift}px`);
    handles.end.style.transform = `translate(${last.right}px, ${last.bottom}px)`;
    // above the first line, else below the last line and its hanging touch box
    const view = window.visualViewport;
    const zoom = document.body.currentCSSZoom || 1;
    const floor = (view ? view.offsetTop + view.height : window.innerHeight) / zoom - EDGE;
    const transcript = row.closest("[data-orbit-transcript], .messages-timeline-scroll");
    const transcriptTop = transcript ? rectToHost(transcript.getBoundingClientRect(), doc).top : 0;
    const ceiling = Math.max((view?.offsetTop ?? 0) / zoom, transcriptTop) + EDGE;
    const height = copy.offsetHeight;
    const width = copy.offsetWidth;
    const above = first.top - height - EDGE;
    const below = last.bottom + GRIP + EDGE;
    const top = above >= ceiling ? Math.min(above, floor - height) : below + height <= floor ? Math.max(below, ceiling) : ceiling;
    const middle = (Math.min(...rects.map((rect) => rect.left)) + Math.max(...rects.map((rect) => rect.right))) / 2;
    const minLeft = (view?.offsetLeft ?? 0) / zoom + EDGE;
    const maxLeft = (view ? view.offsetLeft + view.width : window.innerWidth) / zoom - width - EDGE;
    const left = Math.max(minLeft, Math.min(middle - width / 2, maxLeft));
    copy.style.transform = `translate(${left}px, ${top}px)`;
  };

  // the finger sits off the end it drags, so hit-testing keeps that gap
  let lift = 0;
  let nudge = 0;
  const grab = (end: End) => (e: TouchEvent) => {
    e.preventDefault();
    const touch = e.touches[0];
    const range = current();
    const rects = range ? lines(range).map((rect) => rectToHost(rect, doc)) : [];
    const line = end === "start" ? rects[0] : rects.at(-1);
    const zoom = document.body.currentCSSZoom || 1;
    lift = touch && line ? touch.clientY / zoom - (line.top + line.bottom) / 2 : 0;
    nudge = touch && line ? touch.clientX / zoom - (end === "start" ? line.left : line.right) : 0;
  };
  const drag = (end: End) => (e: TouchEvent) => {
    e.preventDefault();
    const touch = e.touches[0];
    const range = current();
    const sel = win.getSelection();
    if (!touch || !range || !sel) return;
    const zoom = document.body.currentCSSZoom || 1;
    const local = pointToDoc(touch.clientX / zoom - nudge, touch.clientY / zoom - lift, doc);
    const caret = caretAt(doc, local.x, local.y);
    if (!caret || !content.contains(caret[0])) return;
    const [at, atOffset] = caret;
    const [node, offset] = end === "end" ? [range.startContainer, range.startOffset] : [range.endContainer, range.endOffset];
    const pin = doc.createRange();
    pin.setStart(node, offset);
    pin.collapse(true);
    // the ends never cross or meet, so each handle keeps its side
    if (pin.comparePoint(at, atOffset) !== (end === "end" ? 1 : -1)) return;
    if (end === "end") sel.setBaseAndExtent(node, offset, at, atOffset);
    else sel.setBaseAndExtent(at, atOffset, node, offset);
    place();
  };
  for (const end of ["start", "end"] as const) {
    handles[end].addEventListener("touchstart", grab(end), { passive: false });
    handles[end].addEventListener("touchmove", drag(end), { passive: false });
  }
  // a press here must not collapse the selection it acts on
  layer.addEventListener("mousedown", (e) => e.preventDefault());
  copy.addEventListener("click", () => {
    // nothing copied keeps the selection for the phone's own copy
    void copySelection(win.getSelection()?.toString() ?? "", doc).then((ok) => { if (ok) onCopy(); });
  });
  document.addEventListener("selectionchange", place);
  document.addEventListener("scroll", place, true);
  if (doc !== document) {
    doc.addEventListener("selectionchange", place);
    doc.addEventListener("scroll", place, true);
  }
  window.addEventListener("resize", place);
  window.visualViewport?.addEventListener("resize", place);
  window.visualViewport?.addEventListener("scroll", place);
  place();

  return {
    owns: (target) => target instanceof Node && layer.contains(target),
    remove() {
      layer.remove();
      document.removeEventListener("selectionchange", place);
      document.removeEventListener("scroll", place, true);
      if (doc !== document) {
        doc.removeEventListener("selectionchange", place);
        doc.removeEventListener("scroll", place, true);
      }
      window.removeEventListener("resize", place);
      window.visualViewport?.removeEventListener("resize", place);
      window.visualViewport?.removeEventListener("scroll", place);
    },
  };
}
