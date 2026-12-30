const paneBoxes = new WeakMap<HTMLElement, DOMRect>();

/** A strip that comes or goes above the chat moves its top edge, not the line being read. */
export function holdUnderStrip(el: HTMLElement, reading: boolean): boolean {
  const box = el.getBoundingClientRect();
  if (!box.height) return false;
  const before = paneBoxes.get(el);
  paneBoxes.set(el, box);
  // a chat that slides keeps its height
  if (!reading || !before || before.top === box.top || Math.abs(before.height - box.height) < 1) return false;
  el.scrollTop += box.top - before.top;
  return true;
}
