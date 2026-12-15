import { hapticTick, isPhone } from "./phone-swipe";

// The page handles Enter and clicks directly, without a browser submit event.
// Check that the draft cleared before buzzing. A stop or a newline leaves it alone.
export function chatSendFeedback(doc: Document, signal: AbortSignal) {
  const view = doc.defaultView;
  if (!view) return;
  const options = { capture: true, signal };
  let pending = false;
  const check = (target: EventTarget | null, click: boolean) => {
    if (pending || !isPhone() || !(target instanceof view.Element)) return;
    const form = target.closest("[data-chat-composer-form]");
    if (!form) return;
    const button = target.closest("button");
    if (click && (!button || button.disabled ||
        (button.type !== "submit" && !button.hasAttribute("data-chat-composer-transition-actions")))) return;
    const editor = form.querySelector('[data-testid="composer-editor"]');
    if (!editor || (!click && !editor.contains(target))) return;
    const text = editor.textContent?.trim();
    if (!text && button?.type !== "submit") return;
    pending = true;
    view.requestAnimationFrame(() => {
      pending = false;
      if (!signal.aborted && !editor.textContent?.trim()) hapticTick();
    });
  };
  doc.addEventListener("click", event => check(event.target, true), options);
  doc.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.isComposing && !event.shiftKey && !event.repeat) check(event.target, false);
  }, options);
}
