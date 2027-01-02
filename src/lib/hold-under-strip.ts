import { captureTranscriptAnchor, restoreTranscriptAnchor, type TranscriptAnchor } from "./bottom-follow";

const paneBoxes = new WeakMap<HTMLElement, { box: DOMRect; row: TranscriptAnchor | null; layoutTop?: number }>();

export function rememberReadingPlace(el: HTMLElement) {
  if ("onscrollend" in el) el.addEventListener("scrollend", readPlace, { once: true });
  else readPlace.call(el);
}

function readPlace(this: HTMLElement) {
  const pane = paneBoxes.get(this);
  if (pane && pane.layoutTop !== this.scrollTop && pane.box.width === this.getBoundingClientRect().width) {
    const line = pane.row?.line;
    if (line && Math.abs((line.range.getClientRects()[0]?.top ?? Infinity) - pane.box.top - line.top) <= 1) return;
    pane.row = captureTranscriptAnchor(this, "line");
    pane.layoutTop = undefined;
  }
}

/** A strip that comes or goes above the chat moves its top edge, not the line being read. */
export function holdUnderStrip(el: HTMLElement, reading: boolean): boolean {
  const box = el.getBoundingClientRect();
  if (!box.height) return false;
  const pane = paneBoxes.get(el);
  const before = pane?.box;
  const turned = reading && pane?.row && before?.width !== box.width && restoreTranscriptAnchor(el, pane.row);
  // a chat that slides keeps its height
  const strip = reading && before && before.width === box.width && before.top !== box.top && Math.abs(before.height - box.height) >= 1;
  if (strip) el.scrollTop += box.top - before.top;
  if (reading && !turned && !strip && pane?.row) readPlace.call(el);
  const row = reading ? pane?.row ?? captureTranscriptAnchor(el, "line") : null;
  paneBoxes.set(el, { box, row, layoutTop: el.scrollTop });
  return Boolean(turned || strip);
}
