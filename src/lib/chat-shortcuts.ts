import { isAltGraph } from "./push-to-talk";

/** Editing stays in the composer. Only a shortcut claimed by the host consumes a key.
 * A modifier can be pressed outside the page and released inside it. */
export function forwardChatShortcuts(doc: Document, options: AddEventListenerOptions) {
  const view = doc.defaultView;
  // Resizing the pane can make the editor reclaim focus after Alt+M.
  // The picker handles its own arrows, style shortcut and Escape until it closes.
  doc.addEventListener("focusin", event => {
    if (!view || doc.documentElement.inert || !(event.target instanceof view.Element)) return;
    if (!event.target.closest('[data-testid="composer-editor"]')) return;
    view.frameElement?.ownerDocument.querySelector<HTMLElement>("[data-model-picker-content]")?.focus({ preventScroll: true });
  }, options);
  let composing = false;
  doc.addEventListener("compositionstart", () => { composing = true; }, options);
  doc.addEventListener("compositionend", () => { composing = false; }, options);

  function offer(event: KeyboardEvent) {
    const frame = view?.frameElement;
    if (!frame || doc.documentElement.inert || event.defaultPrevented) return;
    const { key, code, ctrlKey, altKey, metaKey, shiftKey, repeat } = event;
    if (event.type === "keyup") {
      // Push to talk ends on either release, even if both modifiers are up.
      if (!/^(?:Control|Alt)(?:Left|Right)$/.test(code)) return;
    } else {
      // Cloning a keyboard event loses the layout's modifier state.
      if (isAltGraph(event)) return;
      if (composing || event.isComposing || event.keyCode === 229 || key === "Escape" || code === "Escape") return;
      if (!ctrlKey && !metaKey && !altKey && !/^F\d+$/.test(code || key)) return;
      if ((ctrlKey || metaKey) && !altKey && /^(?:Key[ABCIUVXYZ]|Enter|NumpadEnter)$/.test(code)) return;
    }
    const copy = new KeyboardEvent(event.type, { key, code, ctrlKey, altKey, metaKey, shiftKey, repeat, bubbles: true, cancelable: true });
    if (frame.dispatchEvent(copy)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  view?.addEventListener("keydown", offer, options);
  view?.addEventListener("keyup", offer, options);
}
