// A frame takes window focus from its parent, but both still belong to the focused document.
export function trackWindowFocus() {
  const controller = new AbortController();
  const { signal } = controller;
  let focused = document.hasFocus();

  function filter(event: FocusEvent) {
    if (event.target !== event.currentTarget) return;
    const entering = event.type === "focus";
    const intoFrame = !entering && document.activeElement instanceof HTMLIFrameElement && document.hasFocus();
    if (entering === focused || intoFrame) {
      event.stopImmediatePropagation();
      return;
    }
    focused = entering;
  }

  function relay(event: FocusEvent) {
    if (event.target !== event.currentTarget || document.hasFocus() === focused) return;
    window.dispatchEvent(new FocusEvent(focused ? "blur" : "focus"));
  }

  function watch(frame: HTMLIFrameElement) {
    const view = frame.contentDocument?.defaultView;
    view?.addEventListener("blur", relay, { signal });
    view?.addEventListener("focus", relay, { signal });
  }

  window.addEventListener("blur", filter, { capture: true, signal });
  window.addEventListener("focus", filter, { capture: true, signal });
  document.querySelectorAll("iframe").forEach(watch);
  document.addEventListener("load", event => {
    if (event.target instanceof HTMLIFrameElement) watch(event.target);
  }, { capture: true, signal });
  return () => controller.abort();
}
