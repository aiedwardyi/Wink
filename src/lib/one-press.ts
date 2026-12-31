/** A double click on a button inside [data-one-press] is one press: the rest of it does nothing, whatever stands there by then. */
export function watchOnePress() {
  const controller = new AbortController();
  // iPhones never count a double tap, and Chromium misses the quick and the slow ones.
  const TAP_MS = 400;
  const TAP_PX = 24;
  const options = { capture: true, signal: controller.signal };
  let tap: { x: number; y: number; at: number } | undefined;
  let touch = false;
  let tapAgain = false;
  let answered = false;
  window.addEventListener("pointerdown", (event) => {
    touch = event.pointerType === "touch";
    tapAgain = touch && tap !== undefined && event.timeStamp - tap.at <= TAP_MS && Math.hypot(event.clientX - tap.x, event.clientY - tap.y) <= TAP_PX;
  }, options);
  window.addEventListener("pointerup", (event) => {
    tap = event.pointerType === "touch" ? { x: event.clientX, y: event.clientY, at: event.timeStamp } : undefined;
  }, options);
  window.addEventListener("pointercancel", () => { tap = undefined; }, options);
  const press = (event: MouseEvent) => {
    if (!event.detail) return;
    if (!(touch ? tapAgain : event.detail > 1)) {
      answered = event.target instanceof Element && Boolean(event.target.closest("button, a")?.closest("[data-one-press]"));
    } else if (answered) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };
  for (const name of ["mousedown", "click", "dblclick"] as const) window.addEventListener(name, press, options);
  return () => controller.abort();
}
