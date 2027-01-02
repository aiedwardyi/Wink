import { useEffect, type RefObject } from "react";
import { composerNeedsTap, focusComposer } from "./focus-composer";

const FIELD = 'textarea, [contenteditable="true"], input:not([type="button"], [type="checkbox"], [type="radio"], [type="range"], [type="color"], [type="file"])';
// Two, since a window's own autofocused field is in before the window can ask.
let fields: HTMLElement[] = [];

if (typeof document !== "undefined") {
  document.addEventListener("focusin", ({ target }) => {
    if (target instanceof HTMLElement && target.matches(FIELD)) fields = [target, ...fields.filter((field) => field !== target)].slice(0, 2);
  }, true);
  // A press beside every field ends the typing there. Safari leaves the cursor nowhere on a button too.
  document.addEventListener("pointerup", ({ target }) => {
    if (document.activeElement === document.body && target instanceof Element && !target.closest("button, a, label, [role], [tabindex]")) fields = [];
  }, true);
}

const takesKeys = (element: Element | null | undefined): element is HTMLElement =>
  element instanceof HTMLElement && element !== document.body && element.isConnected && !element.matches(":disabled")
  && !element.closest("[inert]") && element.checkVisibility?.({ visibilityProperty: true }) !== false;

/** Ask before `panel` takes the cursor. What comes back puts it where typing went before, unless the person has moved on. */
export function holdFocus(panel: Element | null): () => void {
  const active = document.activeElement;
  const last = panel?.contains(active) ? null : active;
  const typedIn = fields.find((field) => !panel?.contains(field));
  return () => {
    const now = document.activeElement;
    if (now && now !== document.body && !panel?.contains(now)) return;
    const wrote = last?.matches(FIELD);
    if (takesKeys(last) && (wrote || !last.matches("[data-pointer-focused]"))) return last.focus({ preventScroll: true });
    if (!wrote && composerNeedsTap()) return;
    if (takesKeys(typedIn)) typedIn.focus({ preventScroll: true });
    else focusComposer();
  };
}

/** For a window: call it above the effect that moves the cursor in. */
export function useReturnFocus(panel: RefObject<Element | null>, open: boolean) {
  useEffect(() => (open ? holdFocus(panel.current) : undefined), [open, panel]);
}
