/** A double click on a button inside [data-one-press] is one press: the rest of it does nothing, whatever stands there by then. */
export function watchOnePress() {
  const controller = new AbortController();
  // iPhones never count a double tap, and Chromium misses the quick and the slow ones.
  const TAP_MS = 400;
  // "brief" marks what opens over its own button: a tap this long after the first means what stands there now.
  const BRIEF_MS = 260;
  const TAP_PX = 24;
  const options = { capture: true, signal: controller.signal };
  let tap: { x: number; y: number; down: number; at: number } | undefined;
  let down = 0;
  let touch = false;
  let tapAgain = false;
  let answered: string | undefined;
  window.addEventListener("pointerdown", (event) => {
    touch = event.pointerType === "touch";
    down = event.timeStamp;
    tapAgain = touch && tap !== undefined && (answered === "brief" ? down - tap.down <= BRIEF_MS : down - tap.at <= TAP_MS) && Math.hypot(event.clientX - tap.x, event.clientY - tap.y) <= TAP_PX;
  }, options);
  window.addEventListener("pointerup", (event) => {
    tap = event.pointerType === "touch" ? { x: event.clientX, y: event.clientY, down, at: event.timeStamp } : undefined;
  }, options);
  window.addEventListener("pointercancel", () => { tap = undefined; }, options);
  const press = (event: MouseEvent) => {
    if (!event.detail) return;
    if (!(touch ? tapAgain : event.detail > 1)) {
      answered = event.target instanceof Element ? event.target.closest("button, a")?.closest<HTMLElement>("[data-one-press]")?.dataset.onePress : undefined;
    } else if (answered !== undefined) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };
  for (const name of ["mousedown", "click", "dblclick"] as const) window.addEventListener(name, press, options);
  return () => controller.abort();
}
