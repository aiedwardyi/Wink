// Right-click menu on chat messages: react, reply or copy on a bot reply,
// reply or copy on his own, and Copy on selected text. Links, inputs and the
// composer keep the native menu. Same dismiss contract as the sidebar menus.
// On phones a hold opens it, and Select text hands one message back to the
// phone's own selection.
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type HTMLAttributes } from "react";
import { ChatBranches } from "@/lib/chat-branches";
import { createPortal, flushSync } from "react-dom";
import { ArrowUp, Copy, GitFork, MessageSquareReply, NotebookPen, Pin, PinOff, SmilePlus, TextCursor, Trash2, X } from "lucide-react";
import { EXTENDED_REACTIONS } from "../../shared/reactions";
import type { Message } from "@/state/store";
import { useI18n } from "@/lib/i18n";
import { isBottomFollowScroll } from "@/lib/bottom-follow";
import { cn } from "@/lib/cn";
import { MENU_ITEM_HOVER } from "@/lib/menu-style";
import { useBackLayer } from "@/lib/use-back-layer";
import { ReactionIcon } from "./ReactionIcon";
import { copySelection, pointToDoc, showSelectHandles } from "./select-handles";

declare global {
  interface WindowEventMap {
    "orbit:message-menu": CustomEvent<boolean>;
  }
}

/** Quick row on the bot menu, in Grok's order. */
export const QUICK_REACTIONS = ["👍", "👎", "❤️", "😂", "😮", "🔥"] as const;

export const HOLD_MS = 500;
export const HOLD_SLOP = 10;

export function copyShortcutHint(): string {
  const mac = /Mac/i.test(globalThis.navigator?.platform ?? "");
  return mac ? "Cmd+C" : "Ctrl+C";
}

/** Long-press selects text on touch-first devices, so the menu stays off there. */
export function isTouchPrimary(win: Window = window): boolean {
  return win.matchMedia?.("(pointer: coarse)").matches ?? false;
}

/** Links, images and editable fields keep today's native menu. */
export function keepsNativeMenu(target: Element): boolean {
  return target.closest("[data-testid=\"composer-editor\"], a[href], [data-file-link], img, input, textarea, select, [contenteditable=\"true\"]") !== null;
}

function holdsNative(target: Element): boolean {
  return keepsNativeMenu(target) || target.closest("img, [data-select-mode]") !== null;
}

let selecting: (() => void) | null = null;

export function endSelectMode(): void {
  selecting?.();
}

const words = new Intl.Segmenter(undefined, { granularity: "word" });

interface Word {
  node: Text;
  start: number;
  end: number;
}

function nearestWord(node: Text, offset: number): Word | null {
  let best: Word | null = null;
  let gap = Infinity;
  for (const s of words.segment(node.data)) {
    if (!s.isWordLike) continue;
    const end = s.index + s.segment.length;
    const d = offset < s.index ? s.index - offset : Math.max(0, offset - end);
    if (d < gap) [best, gap] = [{ node, start: s.index, end }, d];
  }
  return best;
}

function isDocElement(target: EventTarget | null, doc: Document = document): target is Element {
  const ctor = doc.defaultView?.Element ?? Element;
  return target instanceof ctor;
}

/** The word at a viewport point inside the message content, or null when none can be found there. */
function wordAt(content: Element, x: number, y: number): Word | null {
  const doc = content.ownerDocument;
  const win = doc.defaultView ?? window;
  const box = content.getBoundingClientRect();
  if (x < box.left || x > box.right || y < box.top || y > box.bottom) return null;
  const caret = doc.caretRangeFromPoint?.(x, y);
  if (!caret || !content.contains(caret.startContainer)) return null;
  const { startContainer: node, startOffset: offset } = caret;
  if (node instanceof win.Text) {
    const word = nearestWord(node, offset);
    if (word) return word;
  }
  // a caret between blocks or on wordless text: the next word after it, else the last one before
  const walker = doc.createTreeWalker(content, NodeFilter.SHOW_TEXT);
  let before: Word | null = null;
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    if (!(text instanceof win.Text)) continue;
    const after = caret.comparePoint(text, 0) > 0;
    const word = nearestWord(text, after ? 0 : text.length);
    if (word && after) return word;
    before = word ?? before;
  }
  return before;
}

/** Selects the held word, or the whole message, with drag handles and Copy, and lets the phone's own selection work there until a touch lands elsewhere. */
export function startSelectMode(row: HTMLElement, held: { x: number; y: number }, copyLabel: string): void {
  endSelectMode();
  const doc = row.ownerDocument;
  const win = doc.defaultView ?? window;
  // the row is unselectable until now, and caret hit-testing skips unselectable text
  row.setAttribute("data-select-mode", "");
  const content = row.querySelector("[data-orbit-message-content], [data-team-room-content], [data-peer-text], [data-user-message-body], [data-assistant-citation-source], [data-user-message-bubble]") ?? row;
  const box = row.getBoundingClientRect();
  const word = wordAt(content, box.left + held.x, box.top + held.y);
  const sel = win.getSelection();
  if (word) sel?.setBaseAndExtent(word.node, word.start, word.node, word.end);
  else sel?.selectAllChildren(content);
  const handles = showSelectHandles(row, content, copyLabel, () => end());
  let firstTouch = true;
  const onDown = (e: Event) => {
    if (handles.owns(e.target)) return;
    if (!(e.target instanceof win.Node && row.contains(e.target))) end();
    else if (e.type === "touchstart" && firstTouch) {
      // script selections have no native handles, so the first hold starts fresh
      handles.remove();
      sel?.removeAllRanges();
      firstTouch = false;
    }
  };
  const end = () => {
    handles.remove();
    row.removeAttribute("data-select-mode");
    const sel = win.getSelection();
    if (sel?.anchorNode && row.contains(sel.anchorNode)) sel.removeAllRanges();
    document.removeEventListener("touchstart", onDown, true);
    document.removeEventListener("mousedown", onDown, true);
    if (doc !== document) {
      doc.removeEventListener("touchstart", onDown, true);
      doc.removeEventListener("mousedown", onDown, true);
    }
    selecting = null;
    if (!window.ogb) window.dispatchEvent(new CustomEvent("orbit:back-layer", { detail: { key: "select-text" } }));
  };
  document.addEventListener("touchstart", onDown, true);
  document.addEventListener("mousedown", onDown, true);
  if (doc !== document) {
    doc.addEventListener("touchstart", onDown, true);
    doc.addEventListener("mousedown", onDown, true);
  }
  selecting = end;
  if (!window.ogb) window.dispatchEvent(new CustomEvent("orbit:back-layer", { detail: { key: "select-text", close: end } }));
}

interface Press {
  doc: Document;
  x: number;
  y: number;
  timer: ReturnType<typeof setTimeout> | null;
}
let press: Press | null = null;

function cancelPress(): void {
  if (press?.timer) clearTimeout(press.timer);
  press?.doc.removeEventListener("scroll", pressScrolled, true);
  press = null;
}

function pressScrolled(event: Event): void {
  if (press?.timer && !isBottomFollowScroll(event)) cancelPress();
}

/** Shared between React rows and the chat page's delegated touch events. */
export function messageHold(open: (x: number, y: number, opener: HTMLElement) => void) {
  return {
    start(e: TouchEvent | React.TouchEvent, opener: HTMLElement) {
      cancelPress();
      const doc = opener.ownerDocument;
      if (!isTouchPrimary() || e.touches?.length !== 1 || !isDocElement(e.target, doc) || holdsNative(e.target)) return;
      const { clientX: x, clientY: y } = e.touches[0]!;
      press = {
        doc, x, y,
        timer: setTimeout(() => {
          if (press) press.timer = null;
          doc.removeEventListener("scroll", pressScrolled, true);
          endSelectMode();
          if (opener.isConnected) open(x, y, opener);
        }, HOLD_MS),
      };
      doc.addEventListener("scroll", pressScrolled, true);
    },
    onTouchMove: (e: React.TouchEvent | TouchEvent) => {
      const touch = e.touches[0];
      if (!press?.timer) return;
      if (!touch || e.touches.length > 1 || Math.hypot(touch.clientX - press.x, touch.clientY - press.y) > HOLD_SLOP) cancelPress();
    },
    onTouchEnd: (e: React.TouchEvent | TouchEvent) => {
      // the menu opened under the finger, so the lift must not press it
      if (press && !press.timer && e.cancelable) e.preventDefault();
      cancelPress();
    },
    onTouchCancel: cancelPress,
    onContextMenuCapture: (e: React.MouseEvent | MouseEvent) => {
      if (press && isDocElement(e.target, press.doc) && !holdsNative(e.target)) e.preventDefault();
    },
  };
}

export function holdToOpen(open: ((x: number, y: number, opener: HTMLElement) => void) | null) {
  if (!open) return {};
  const { start, ...handlers } = messageHold(open);
  return {
    ...handlers,
    "data-hold-menu": "",
    onTouchStart: (e: React.TouchEvent<HTMLElement>) => start(e, e.currentTarget),
  };
}

/** Row props for the message menu: a hold on phones, right-click, and the ContextMenu key. Every message row spreads these. */
export function messageMenuProps(target: MessageMenuTarget | null, onMessageMenu: (menu: MessageMenuRequest) => void): HTMLAttributes<HTMLElement> {
  if (!target) return {};
  return {
    ...holdToOpen((x, y, opener) => onMessageMenu({ kind: "message", x, y, opener, target })),
    onContextMenu: (e) => {
      if (isTouchPrimary() || !(e.target instanceof Element)) return;
      const kind = contextClickKind(e.target, e.clientX, e.clientY);
      if (kind === "native") return;
      e.preventDefault();
      e.stopPropagation();
      onMessageMenu(kind === "selection"
        ? { kind, x: e.clientX, y: e.clientY, opener: e.currentTarget, text: window.getSelection()?.toString() ?? "" }
        : { kind, x: e.clientX, y: e.clientY, opener: e.currentTarget, target });
    },
    onKeyDown: (e) => {
      if (e.key !== "ContextMenu" && !(e.shiftKey && e.key === "F10")) return;
      if (e.target instanceof Element && keepsNativeMenu(e.target)) return;
      e.preventDefault();
      const rect = e.currentTarget.getBoundingClientRect();
      onMessageMenu({
        kind: "message",
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
        opener: e.currentTarget,
        target,
      });
    },
  };
}

/** The slice of Selection a right-click consults. */
export interface SelectionLike {
  isCollapsed: boolean;
  rangeCount: number;
  anchorNode: Node | null;
  toString(): string;
  getRangeAt(index: number): { isPointInRange(node: Node, offset: number): boolean };
}

export function selectionContainsPoint(sel: SelectionLike | null, node: Node | null, offset: number): boolean {
  if (!sel || !node) return false;
  for (let i = 0; i < sel.rangeCount; i++) {
    try {
      if (sel.getRangeAt(i).isPointInRange(node, offset)) return true;
    } catch {
      // a stale range answers for nothing
    }
  }
  return false;
}

/** Which menu a right-click wants: native, selection Copy, or the message menu. */
export function contextClickKind(
  target: Element,
  x: number,
  y: number,
  doc: Document = document,
): "native" | "selection" | "message" {
  if (keepsNativeMenu(target)) return "native";
  const sel = doc.getSelection?.() ?? null;
  if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !sel.toString()) return "message";
  // caretRangeFromPoint is Chromium-only: without it a selection in the same
  // transcript still favors Copy.
  const placeCaret = doc.caretRangeFromPoint?.bind(doc);
  if (!placeCaret) {
    const transcript = target.closest("[data-orbit-transcript], .messages-timeline-scroll");
    return transcript && sel.anchorNode && transcript.contains(sel.anchorNode) ? "selection" : "message";
  }
  const caret = placeCaret(x, y);
  return caret && selectionContainsPoint(sel, caret.startContainer, caret.startOffset) ? "selection" : "message";
}

export interface MessageMenuTarget {
  threadId: string;
  message: Message;
  copyText: string;
  user: boolean;
  pinned: boolean;
  canPin: boolean;
  canFork?: boolean;
  /** Pin reads as the team room's notice. */
  notice?: boolean;
  queued?: { sendNow?: () => void; cancel: () => void };
}

export type MessageMenuRequest =
  | { kind: "message"; x: number; y: number; opener: HTMLElement; target: MessageMenuTarget }
  | { kind: "selection"; x: number; y: number; opener: HTMLElement; text: string };

interface MenuBox {
  top: number;
  left: number;
}

export function clampPoint(x: number, y: number, width: number, height: number): MenuBox {
  const EDGE = 8;
  const zoom = document.body.currentCSSZoom || 1;
  return {
    top: Math.max(EDGE, Math.min(y, window.innerHeight / zoom - height - EDGE)),
    left: Math.max(EDGE, Math.min(x, window.innerWidth / zoom - width - EDGE)),
  };
}

/** Fixed at the pointer, pulled back off the window edges once measured. */
function useMenuPlacement(
  ref: React.RefObject<HTMLDivElement | null>,
  x: number,
  y: number,
  expanded = false,
): MenuBox {
  const [box, setBox] = useState(() => clampPoint(x, y, 0, 0));
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setBox(clampPoint(x, y, el.offsetWidth, el.offsetHeight));
  }, [ref, x, y, expanded]);
  return box;
}

function focusOpener(opener: HTMLElement): void {
  const doc = opener.ownerDocument;
  const win = doc.defaultView;
  if (doc !== document && win) {
    win.focus();
    if (!opener.isConnected) {
      doc.querySelector<HTMLElement>('[data-testid="composer-editor"], .messages-timeline-scroll')?.focus({ preventScroll: true });
      return;
    }
  }
  opener.focus({ preventScroll: true });
}

function heldInOpener(opener: HTMLElement, x: number, y: number) {
  const box = opener.getBoundingClientRect();
  const point = opener.ownerDocument === document ? { x, y } : pointToDoc(x, y, opener.ownerDocument);
  return { x: point.x - box.left, y: point.y - box.top };
}

function useMenuDismiss(ref: React.RefObject<HTMLDivElement | null>, opener: HTMLElement, onClose: () => void, closing: boolean): void {
  useLayoutEffect(() => {
    if (closing) return;
    const doc = opener.ownerDocument;
    const onDown = (e: Event) => {
      if (e.target instanceof Element && ref.current?.contains(e.target)) return;
      onClose();
      if (doc !== document && ref.current?.contains(document.activeElement)) focusOpener(opener);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      onClose();
      focusOpener(opener);
    };
    const onBlur = () => onClose();
    // a scroll moves the message without moving the pointer, so the menu
    // would point at the wrong row
    const transcript = doc === document ? opener.closest("[data-orbit-transcript]") : doc;
    // Moving focus from the phone composer to the menu shortens the chat.
    // The browser clamps scrollTop to the new end even with the finger still.
    const list = doc !== document && isTouchPrimary() ? opener.closest<HTMLElement>(".messages-timeline-scroll") : null;
    let previousTop = list?.scrollTop ?? 0;
    const onScroll = (event: Event) => {
      if (isBottomFollowScroll(event)) return;
      if (list && event.target === list) {
        const end = list.scrollHeight - list.clientHeight;
        const clamped = previousTop > end && Math.abs(list.scrollTop - end) < 1;
        previousTop = list.scrollTop;
        if (clamped) return;
      }
      const inMenu = Boolean(document.activeElement && ref.current?.contains(document.activeElement));
      onClose();
      if (inMenu) focusOpener(opener);
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("touchstart", onDown, true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", onBlur);
    transcript?.addEventListener("scroll", onScroll, doc !== document);
    if (doc !== document) {
      doc.addEventListener("mousedown", onDown, true);
      doc.addEventListener("touchstart", onDown, true);
      doc.addEventListener("keydown", onKey, true);
    }
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("touchstart", onDown, true);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onBlur);
      transcript?.removeEventListener("scroll", onScroll, doc !== document);
      if (doc !== document) {
        doc.removeEventListener("mousedown", onDown, true);
        doc.removeEventListener("touchstart", onDown, true);
        doc.removeEventListener("keydown", onKey, true);
      }
    };
  }, [ref, opener, onClose, closing]);
}

/** Close, then put focus back on the opener unless the action already moved it. */
function closeMenu(opener: HTMLElement, menu: HTMLElement | null, onClose: () => void): void {
  const active = document.activeElement;
  const movedHost = active instanceof HTMLElement && active !== document.body && !menu?.contains(active);
  const frameDoc = opener.ownerDocument;
  const frameActive = frameDoc !== document ? frameDoc.activeElement : null;
  const movedFrame = frameDoc !== document && frameActive !== null && frameActive !== frameDoc.body && frameActive !== opener;
  onClose();
  if (!movedHost && !movedFrame) focusOpener(opener);
}

/** Arrow keys walk the menu's buttons; Enter clicks the focused one. */
export function menuKeyDown(ref: React.RefObject<HTMLDivElement | null>, e: React.KeyboardEvent): void {
  const buttons = ref.current ? Array.from(ref.current.querySelectorAll("button")) : [];
  if (!buttons.length) return;
  const at = buttons.findIndex((entry) => entry === document.activeElement);
  const step = e.key === "ArrowDown" || e.key === "ArrowRight" ? 1 : e.key === "ArrowUp" || e.key === "ArrowLeft" ? -1 : 0;
  if (e.key === "Home") {
    e.preventDefault();
    buttons[0]?.focus();
  } else if (e.key === "End") {
    e.preventDefault();
    buttons.at(-1)?.focus();
  } else if (step !== 0) {
    e.preventDefault();
    buttons[(at + step + buttons.length) % buttons.length]?.focus();
  } else if (e.key === "Enter") {
    // preventDefault suppresses the native Enter-click, so this is the one fire
    e.preventDefault();
    const focused = document.activeElement;
    if (focused instanceof HTMLElement) focused.click();
  }
}

export const MENU_CLASS =
  "animate-pop-in fixed z-40 rounded-xl border border-hairline/50 bg-card py-1.5 shadow-2xl shadow-black/60";
const ROW_CLASS =
  `flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink ${MENU_ITEM_HOVER}`;
const EMOJI_CLASS =
  "flex size-8 items-center justify-center rounded-full text-[17px] leading-none hover:bg-control";

export function MessageMenu({
  x,
  y,
  opener,
  target,
  onReply,
  onCopy,
  onTakeHome,
  onPin,
  onReact,
  onDelete,
  selectText = true,
  onClose,
  closing = false,
}: {
  x: number;
  y: number;
  opener: HTMLElement;
  target: MessageMenuTarget;
  onReply?: (message: Message) => void;
  onCopy?: () => void;
  /** Group menus: copy the line into the owner's own bot's notes for that group. */
  onTakeHome?: (message: Message) => void;
  onPin?: (message: Message) => void;
  onReact?: (emoji: string) => void;
  onDelete?: () => void;
  selectText?: boolean;
  onClose: () => void;
  closing?: boolean;
}) {
  const { t } = useI18n();
  const { message, copyText, user, pinned, canPin } = target;
  const branches = useContext(ChatBranches);
  const [expanded, setExpanded] = useState(false);
  useBackLayer(expanded && !closing, () => setExpanded(false));
  const [touch] = useState(isTouchPrimary);
  // kept against the row, since the transcript can scroll before Select text
  const [held] = useState(() => heldInOpener(opener, x, y));
  const ref = useRef<HTMLDivElement>(null);
  const box = useMenuPlacement(ref, x, y, expanded);
  useMenuDismiss(ref, opener, onClose, closing);
  // App holds a Back entry while it is open, the same way as the model picker
  useEffect(() => {
    if (!touch || closing) return;
    window.dispatchEvent(new CustomEvent("orbit:message-menu", { detail: true }));
    return () => {
      window.dispatchEvent(new CustomEvent("orbit:message-menu", { detail: false }));
    };
  }, [touch, closing]);
  useEffect(() => {
    if (!touch || closing) return;
    window.addEventListener("orbit:close-message-menu", onClose);
    return () => window.removeEventListener("orbit:close-message-menu", onClose);
  }, [touch, onClose, closing]);
  const mine = useMemo(
    () => new Set(
      (message.reactions ?? []).filter((reaction) => reaction.by === "user").map((reaction) => reaction.emoji),
    ),
    [message.reactions],
  );

  // Portalled out of the transcript, the menu is no longer the row's tab
  // neighbour, so opening it carries focus across.
  useLayoutEffect(() => {
    if (!closing) ref.current?.querySelector("button")?.focus();
  }, [expanded, closing]);

  const toggle = (emoji: string) => {
    onReact?.(emoji);
    closeMenu(opener, ref.current, onClose);
  };
  const emojiButton = (emoji: string) => {
    const pressed = mine.has(emoji);
    return (
      <button
        key={emoji}
        type="button"
        role="menuitemcheckbox"
        data-menu-reaction={emoji}
        onClick={() => toggle(emoji)}
        aria-label={pressed ? t("chat.removeReaction", { emoji }) : t("chat.reactEmoji", { emoji })}
        aria-checked={pressed}
        className={cn(EMOJI_CLASS, touch && "size-10", pressed && "bg-accent/15 ring-1 ring-accent/40")}
      >
        <ReactionIcon emoji={emoji} size={17} />
      </button>
    );
  };

  const copyItem = (
    <button
      type="button"
      role="menuitem"
      data-menu-copy
      onClick={() => {
        if (onCopy) onCopy();
        else void navigator.clipboard?.writeText(copyText);
        closeMenu(opener, ref.current, onClose);
      }}
      className={cn(ROW_CLASS, touch && "min-h-10")}
    >
      <Copy size={16} className="text-ink-secondary" />
      {t("chat.copy")}
    </button>
  );

  if (target.queued) {
    const { sendNow, cancel } = target.queued;
    return createPortal(
      <div
        ref={ref}
        role="menu"
        data-message-menu={!closing || undefined}
        data-closing={closing || undefined}
        inert={closing}
        style={{ top: box.top, left: box.left }}
        onKeyDown={(e) => menuKeyDown(ref, e)}
        className={cn(MENU_CLASS, touch ? "w-[304px]" : "w-[248px]")}
      >
        {sendNow && (
          <button
            type="button"
            role="menuitem"
            data-menu-send-now
            onClick={() => { sendNow(); closeMenu(opener, ref.current, onClose); }}
            className={cn(ROW_CLASS, touch && "min-h-10")}
          >
            <ArrowUp size={16} className="text-ink-secondary" />
            {t("chat.sendQueuedNow")}
          </button>
        )}
        <button
          type="button"
          role="menuitem"
          data-menu-cancel-queued
          onClick={() => { cancel(); closeMenu(opener, ref.current, onClose); }}
          className={cn(ROW_CLASS, touch && "min-h-10")}
        >
          <X size={16} className="text-ink-secondary" />
          {t("chat.cancelQueuedAction")}
        </button>
        {copyItem}
      </div>,
      document.body,
    );
  }

  return createPortal(
    <div
      ref={ref}
      role="menu"
      // the room composer's Escape reads this marker as an open menu
      data-message-menu={!closing || undefined}
      data-closing={closing || undefined}
      inert={closing}
      style={{ top: box.top, left: box.left }}
      onKeyDown={(e) => menuKeyDown(ref, e)}
      className={cn(MENU_CLASS, touch ? "w-[304px]" : "w-[248px]")}
    >
      {!user && onReact && (
        <>
          {expanded ? (
            <div className="grid grid-cols-6 justify-items-center gap-0.5 px-2">
              {EXTENDED_REACTIONS.map(emojiButton)}
              <button
                type="button"
                role="menuitem"
                data-menu-collapse
                onClick={() => setExpanded(false)}
                aria-label={t("chat.closeReactions")}
                title={t("chat.closeReactions")}
                className={cn("flex size-8 items-center justify-center rounded-full text-ink-secondary hover:bg-control hover:text-ink", touch && "size-10")}
              >
                <X size={15} />
              </button>
            </div>
          ) : (
            <div className="flex items-center justify-between px-2">
              {QUICK_REACTIONS.map(emojiButton)}
              <button
                type="button"
                role="menuitem"
                data-menu-expand
                onClick={() => setExpanded(true)}
                aria-label={t("chat.moreReactions")}
                title={t("chat.moreReactions")}
                className={cn("flex size-8 items-center justify-center rounded-full text-ink-secondary hover:bg-control hover:text-ink", touch && "size-10")}
              >
                <SmilePlus size={16} />
              </button>
            </div>
          )}
          <div className="mx-2 my-1 border-t border-hairline/40" />
        </>
      )}
      {canPin && (
        <button
          type="button"
          role="menuitem"
          data-menu-pin
          onClick={() => {
            onPin?.(message);
            closeMenu(opener, ref.current, onClose);
          }}
          className={cn(ROW_CLASS, touch && "min-h-10")}
        >
          {pinned
            ? <PinOff size={16} className="text-ink-secondary" />
            : <Pin size={16} className="text-ink-secondary" />}
          {target.notice ? t(pinned ? "teamRoom.unpinNotice" : "teamRoom.pinNotice") : t(pinned ? "chat.unpinMessage" : "chat.pinMessage")}
        </button>
      )}
      {onReply && message.kind === "text" && !message.placeholder && (
        <button
          type="button"
          role="menuitem"
          data-menu-reply
          onClick={() => {
            onReply(message);
            closeMenu(opener, ref.current, onClose);
          }}
          className={cn(ROW_CLASS, touch && "min-h-10")}
        >
          <MessageSquareReply size={16} className="text-ink-secondary" />
          {t("chat.reply")}
        </button>
      )}
      {branches && target.canFork !== false && message.role === "bot" && message.kind === "text" && !message.from && !message.stopped && !message.placeholder && (
        <button type="button" role="menuitem" className={cn(ROW_CLASS, touch && "min-h-10")}
          onClick={() => {
            closeMenu(opener, ref.current, onClose);
            branches.fork(message.id);
          }}>
          <GitFork size={16} className="text-ink-secondary" />
          {t("chat.forkHere")}
        </button>
      )}
      {onTakeHome && message.kind === "text" && Boolean(message.text?.trim()) && (
        <button
          type="button"
          role="menuitem"
          data-menu-take-home
          onClick={() => {
            onTakeHome(message);
            closeMenu(opener, ref.current, onClose);
          }}
          className={cn(ROW_CLASS, touch && "min-h-10")}
        >
          <NotebookPen size={16} className="text-ink-secondary" />
          {t("chat.takeNotesHome")}
        </button>
      )}
      {copyItem}
      {onDelete && (
        <button
          type="button"
          role="menuitem"
          data-menu-delete
          onClick={() => {
            onDelete();
            closeMenu(opener, ref.current, onClose);
          }}
          className={cn(ROW_CLASS, "text-danger", touch && "min-h-10")}
        >
          <Trash2 size={16} />
          {t("chrome.delete")}
        </button>
      )}
      {touch && selectText && (
        <button
          type="button"
          role="menuitem"
          data-menu-select
          onClick={() => {
            // the menu can cover the held point, so it leaves before the hit test
            flushSync(() => closeMenu(opener, ref.current, onClose));
            startSelectMode(opener, held, t("chat.copy"));
          }}
          className={cn(ROW_CLASS, "min-h-10")}
        >
          <TextCursor size={16} className="text-ink-secondary" />
          {t("chat.selectText")}
        </button>
      )}
    </div>,
    document.body,
  );
}

export function SelectionMenu({
  x,
  y,
  opener,
  text,
  onClose,
  closing = false,
}: {
  x: number;
  y: number;
  opener: HTMLElement;
  text: string;
  onClose: () => void;
  closing?: boolean;
}) {
  const { t } = useI18n();
  useBackLayer(!closing, onClose);
  const ref = useRef<HTMLDivElement>(null);
  const box = useMenuPlacement(ref, x, y);
  useMenuDismiss(ref, opener, onClose, closing);

  useLayoutEffect(() => {
    if (!closing) ref.current?.querySelector("button")?.focus();
  }, [closing]);

  return createPortal(
    <div
      ref={ref}
      role="menu"
      data-selection-menu={!closing || undefined}
      data-closing={closing || undefined}
      inert={closing}
      style={{ top: box.top, left: box.left }}
      onKeyDown={(e) => menuKeyDown(ref, e)}
      className={cn(MENU_CLASS, "w-[220px]")}
    >
      <button
        type="button"
        role="menuitem"
        data-menu-copy
        onClick={() => {
          void copySelection(text, opener.ownerDocument);
          closeMenu(opener, ref.current, onClose);
        }}
        className={ROW_CLASS}
      >
        <Copy size={16} className="text-ink-secondary" />
        {t("chat.copy")}
        <span className="ml-auto text-[12px] text-ink-secondary">{copyShortcutHint()}</span>
      </button>
    </div>,
    document.body,
  );
}
