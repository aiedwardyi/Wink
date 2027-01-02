export function startFocusRing() {
  const root = document.documentElement;
  const origins = new WeakMap<EventTarget, string>();
  const current = () => root.dataset.pointerFocus ?? "";
  let next: string | undefined = "";

  const apply = (pointer: string, focused: Element | null) => {
    if (current() !== pointer) {
      if (pointer) root.dataset.pointerFocus = pointer;
      else delete root.dataset.pointerFocus;
    }
    if (!focused || focused === document.body) return;
    // The focus variants read these: a selector that looks up to <html> from every element styles the whole page anew on each change.
    focused.toggleAttribute("data-pointer-focused", Boolean(pointer));
    for (let group = focused.closest(".group"); group; group = group.parentElement?.closest(".group") ?? null) {
      group.toggleAttribute("data-mouse-within", pointer === "mouse");
    }
  };

  const point = (event: PointerEvent | DragEvent) => {
    next = ("pointerType" in event && event.pointerType) || "mouse";
    // Only on release do we know whether the click left focus where it was.
    if (event.type === "pointerup" && document.activeElement) origins.set(document.activeElement, next);
    if (event.target instanceof Element) {
      // An icon can open its button's menu without the button ever taking focus.
      const control = event.target.closest(":enabled, :any-link, [tabindex], :focus-within");
      origins.set(control ?? event.target, next);
    }
    apply(next, document.activeElement);
  };
  window.addEventListener("pointerdown", point, true);
  window.addEventListener("pointerup", point, true);
  window.addEventListener("drop", point, true);
  window.addEventListener("pointerover", (event) => {
    // Moving across a closing dialog can focus the hovered row, or leave the opener to regain focus.
    if (next !== undefined) next = event.pointerType;
    else if (event.target) origins.set(event.target, event.pointerType);
  }, true);

  window.addEventListener("keydown", (event) => {
    // Shortcuts can open a dialog from a clicked control. Tab and Escape only transfer focus.
    next = event.key === "Escape" ? undefined : "";
    if (event.target) origins.set(event.target, event.key === "Tab" || next === undefined ? current() : next);
  }, true);

  window.addEventListener("focus", (event) => {
    if (!(event.target instanceof Element)) return;
    const pointer = next ?? origins.get(event.target) ?? current();
    origins.set(event.target, pointer);
    apply(pointer, event.target);
  }, true);
}
