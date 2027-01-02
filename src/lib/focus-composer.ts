export interface FocusComposerOptions {
  activatedElement?: Element | null;
  composer?: HTMLTextAreaElement | null;
  targetDocument?: Document;
  settingsOpen?: boolean;
  terminalOpen?: boolean;
  /** The person just used one of the message box's own buttons: an open pane beside it does not count, only keys that are in it. */
  ownButton?: boolean;
  onDeclined?: () => void;
}

export function composerNeedsTap(doc: Document = document): boolean {
  const win = doc.defaultView;
  return !win?.ogb && (win?.matchMedia?.("(pointer: coarse)").matches ?? false);
}

export function isSearchActive(doc: Document): boolean {
  const active = doc.activeElement;
  if (!active || active === doc.body) return false;
  if (active.closest('[role="search"], [data-search-results], [data-chat-find], [data-command-palette]')) {
    return true;
  }
  if (active instanceof (doc.defaultView?.HTMLInputElement ?? HTMLInputElement)) {
    const type = active.type.toLowerCase();
    const label = active.getAttribute("aria-label")?.toLowerCase() ?? "";
    const placeholder = active.getAttribute("placeholder")?.toLowerCase() ?? "";
    if (type === "search" || label.includes("search") || placeholder.includes("search")) {
      return true;
    }
  }
  return false;
}

export function isDialogActive(doc: Document): boolean {
  const active = doc.activeElement;
  if (active?.closest('[role="dialog"], [aria-modal="true"]')) return true;
  if (doc.querySelector('[role="dialog"], [aria-modal="true"], dialog[open]')) return true;
  return false;
}

export function isSettingsActive(doc: Document, settingsOpen = false): boolean {
  if (settingsOpen) return true;
  const active = doc.activeElement;
  if (active?.closest('[data-settings-panel], [data-settings-modal], aside[aria-label*="settings" i]')) return true;
  if (doc.querySelector('[data-settings-panel], [data-settings-modal], aside[aria-label*="settings" i]')) return true;
  return false;
}

export function isTerminalActive(doc: Document, terminalOpen = false): boolean {
  if (terminalOpen) return true;
  const active = doc.activeElement;
  if (active?.closest('.orbit-terminal-overlay, [data-pane-terminal], [data-terminal]')) return true;
  if (doc.querySelector('.orbit-terminal-overlay[data-open="true"], .show-pane:not([data-closing]) > [data-pane-terminal]:not([data-kept])')) return true;
  return false;
}

export function isSidebarNavigationActive(doc: Document, activatedElement?: Element | null): boolean {
  const active = doc.activeElement;
  if (!active || active === doc.body) return false;
  const sidebar = active.closest("aside, nav, [data-sidebar]");
  if (!sidebar) return false;
  if (activatedElement && active !== activatedElement && !activatedElement.contains(active)) {
    return true;
  }
  if (active.matches('input, textarea, [contenteditable="true"]')) {
    return true;
  }
  return false;
}

export function focusComposer(doc: Document = document, target?: HTMLTextAreaElement | null): boolean {
  let composer: HTMLTextAreaElement | undefined;
  if (target !== undefined) {
    if (!target || target.disabled || target.ownerDocument !== doc) return false;
    composer = target;
  } else {
    const composers = [...doc.querySelectorAll<HTMLTextAreaElement>("[data-orbit-composer]:not(:disabled), [data-team-room] textarea:not(:disabled)")];
    composer = composers.find((candidate) => candidate.getClientRects().length > 0) ?? composers[0];
  }
  if (!composer) return false;

  const start = composer.selectionStart;
  const end = composer.selectionEnd;
  composer.focus({ preventScroll: true });
  if (typeof start === "number" && typeof end === "number") {
    composer.setSelectionRange(start, end);
  }
  const ancestors = new Set<Element>();
  for (let node = composer.parentElement; node; node = node.parentElement) ancestors.add(node);
  if (doc.scrollingElement) ancestors.add(doc.scrollingElement);
  const scrollLeft = new Map([...ancestors].map((el) => [el, el.scrollLeft] as const));
  composer.scrollIntoView?.({ block: "nearest" });
  // scrollIntoView walks every scrollable ancestor (the footgun documented in focus-message.ts); undo any horizontal drift it leaves behind.
  for (const [el, left] of scrollLeft) if (el.scrollLeft !== left) el.scrollLeft = left;
  return true;
}

export interface TranscriptClick {
  button: number;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
}

// Message rows span the full width with tabIndex -1, so only the bubble itself blocks.
const TRANSCRIPT_CLICK_BLOCK =
  'a, button, input, textarea, select, summary, details, label, img, pre, code, [role="button"], [contenteditable], [tabindex]:not([tabindex="-1"]), [data-orbit-message-content], [data-orbit-launch]';

export function shouldFocusComposerOnTranscriptClick(
  target: EventTarget | null,
  click: TranscriptClick,
  selectionCollapsed = true,
  container?: Element | null,
): boolean {
  if (composerNeedsTap(container?.ownerDocument ?? document)) return false;
  if (click.button !== 0) return false;
  // React bubbles portal clicks (the reaction picker) through the transcript even though the DOM target sits elsewhere.
  if (container && !(target instanceof Node && container.contains(target))) return false;
  if (click.shiftKey || click.ctrlKey || click.metaKey || click.altKey) return false;
  if (!selectionCollapsed) return false;
  // A keyboard-scrollable transcript is itself a [tabindex] match; only widgets inside it block.
  const blocker = target instanceof Element ? target.closest(TRANSCRIPT_CLICK_BLOCK) : null;
  return !blocker || blocker === container;
}

export function focusComposerIfAllowed(doc: Document, options: FocusComposerOptions): boolean {
  const active = doc.activeElement;
  const own = options.ownButton && (!active || active === doc.body || Boolean(options.composer?.closest("[data-composer-root]")?.contains(active)));
  return !composerNeedsTap(doc) &&
    !isDialogActive(doc) &&
    (own || (!isSettingsActive(doc, options.settingsOpen) && !isTerminalActive(doc, options.terminalOpen))) &&
    !isSearchActive(doc) &&
    !isSidebarNavigationActive(doc, options.activatedElement) &&
    focusComposer(doc, options.composer);
}

/** Typing goes on in the box after a send or a correction given up. Only in that same moment, so wherever the person goes next keeps the cursor. */
export function focusComposerOnSend(composer: HTMLTextAreaElement | null, doc: Document = document): boolean {
  return !composerNeedsTap(doc) && (doc.getSelection()?.isCollapsed ?? true) && focusComposer(doc, composer);
}

let scheduledFrame: number | null = null;

export function focusComposerOnActivation(options: FocusComposerOptions = {}): void {
  const { onDeclined } = options;
  const doc = options.targetDocument ?? (typeof document !== "undefined" ? document : null);
  if (!doc || composerNeedsTap(doc)) return onDeclined?.();

  const raf = doc.defaultView?.requestAnimationFrame ?? (typeof requestAnimationFrame !== "undefined" ? requestAnimationFrame : null);
  const caf = doc.defaultView?.cancelAnimationFrame ?? (typeof cancelAnimationFrame !== "undefined" ? cancelAnimationFrame : null);
  if (typeof raf !== "function") return onDeclined?.();

  if (scheduledFrame !== null && typeof caf === "function") {
    caf(scheduledFrame);
    scheduledFrame = null;
  }

  scheduledFrame = raf(() => {
    scheduledFrame = null;
    if (!focusComposerIfAllowed(doc, options)) onDeclined?.();
  });
}
