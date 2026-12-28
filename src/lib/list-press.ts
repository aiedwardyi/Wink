const ROW = "[data-list-press]";
const hits = new WeakMap<PointerEvent, Element | null>();

type Target = { row: HTMLElement; key: string };
type Press = { id: number; start: Target; up?: Target };

function target(node: EventTarget | null): Target | undefined {
  const row = node instanceof Element ? node.closest<HTMLElement>(ROW) : null;
  return row ? { row, key: row.dataset.listPress! } : undefined;
}

function same(a: Target, b?: Target) {
  return a.row === b?.row && a.key === b.key;
}

let press: Press | undefined;

export function cancelListPress() {
  press = undefined;
}

/** Pointer capture can send the release to the button the finger has left. */
export function releaseTarget(event: PointerEvent) {
  const node = event.target;
  if (event.pointerType === "mouse" && node instanceof Element && !node.hasPointerCapture?.(event.pointerId)) return node;
  if (!hits.has(event)) hits.set(event, document.elementFromPoint(event.clientX, event.clientY));
  return hits.get(event) ?? null;
}

/** A compatibility click can outlive its menu, or land on a recycled button. */
export function watchListPress() {
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  let aim: { at: Target; x: number; y: number } | undefined;
  const reset = () => {
    aim = undefined;
    cancelListPress();
  };
  document.addEventListener("pointermove", (event) => {
    if (event.pointerType === "touch" || event.buttons) return;
    if (aim && event.clientX === aim.x && event.clientY === aim.y) return;
    const at = target(event.target);
    aim = at && { at, x: event.clientX, y: event.clientY };
  }, options);
  document.addEventListener("pointerdown", (event) => {
    const start = target(event.target);
    const moved = aim && event.pointerType !== "touch" && event.clientX === aim.x && event.clientY === aim.y && !same(aim.at, start);
    reset();
    if (start && !moved && document.hasFocus()) press = { id: event.pointerId, start };
  }, options);
  document.addEventListener("pointerup", (event) => {
    if (!press || press.id !== event.pointerId) return reset();
    press.up = target(releaseTarget(event));
  }, options);
  const click = (event: MouseEvent) => {
    const held = press;
    reset();
    if (!event.detail) return;
    const end = target(event.target);
    if (!end || (held && same(end, held.start) && same(end, held.up))) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  document.addEventListener("click", click, options);
  document.addEventListener("auxclick", click, options);
  document.addEventListener("pointercancel", reset, options);
  document.addEventListener("dragstart", reset, options);
  document.addEventListener("wheel", reset, options);
  window.addEventListener("blur", reset, { signal: controller.signal });
  return () => {
    controller.abort();
    reset();
  };
}
