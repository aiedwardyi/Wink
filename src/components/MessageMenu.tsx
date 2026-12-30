// Right-click menu on chat messages: react, reply or copy on a bot reply,
// reply or copy on his own, and Copy on selected text. Links, inputs and the
// composer keep the native menu. Same dismiss contract as the sidebar menus.
// On phones a hold opens it, and Select text hands one message back to the
// phone's own selection.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type HTMLAttributes, type ReactNode } from "react";
import { createPortal, flushSync } from "react-dom";
import { playReading, readingFor, type Reading } from "@/lib/tts/reading";
import { ArrowUp, Check, Copy, Play, MessageSquareReply, Pin, PinOff, SmilePlus, TextCursor, Trash2, X } from "lucide-react";
import { EXTENDED_REACTIONS } from "../../shared/reactions";
import type { Message } from "@/state/store";
import { useI18n } from "@/lib/i18n";
import { isBottomFollowScroll } from "@/lib/bottom-follow";
import { cn } from "@/lib/cn";
import { useCopyText } from "@/lib/clipboard";
import { MENU_ITEM_HOVER } from "@/lib/menu-style";
import { selectedText } from "@/lib/selected-text";
import { useBackLayer } from "@/lib/use-back-layer";
import { useListMenuDismiss } from "@/lib/use-hold-menu";
import { ReactionIcon } from "./ReactionIcon";
import { showSelectHandles } from "./select-handles";

declare global {
  interface WindowEventMap {
    "orbit:message-menu": CustomEvent<boolean>;
  }
}

/** Quick row on the bot menu, in Grok's order. */
export const QUICK_REACTIONS = ["👍", "👎", "❤️", "😂", "😮", "🔥"] as const;

/** Gutter the menu keeps off every window edge. */
const EDGE = 8;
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
  return target.closest("a[href], [data-file-link], img, input, textarea, select, [contenteditable=\"true\"]") !== null;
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

/** The word at a viewport point inside the message content, or null when none can be found there. */
function wordAt(content: Element, x: number, y: number): Word | null {
  const box = content.getBoundingClientRect();
  if (x < box.left || x > box.right || y < box.top || y > box.bottom) return null;
  const caret = document.caretRangeFromPoint?.(x, y);
  if (!caret || !content.contains(caret.startContainer)) return null;
  const { startContainer: node, startOffset: offset } = caret;
  if (node instanceof Text) {
    const word = nearestWord(node, offset);
    if (word) return word;
  }
  // a caret between blocks or on wordless text: the next word after it, else the last one before
  const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
  let before: Word | null = null;
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    if (!(text instanceof Text)) continue;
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
  // the row is unselectable until now, and caret hit-testing skips unselectable text
  row.setAttribute("data-select-mode", "");
  const content = row.querySelector("[data-orbit-message-content], [data-team-room-content], [data-peer-text]") ?? row;
  const box = row.getBoundingClientRect();
  const word = wordAt(content, box.left + held.x, box.top + held.y);
  const sel = window.getSelection();
  if (word) sel?.setBaseAndExtent(word.node, word.start, word.node, word.end);
  else sel?.selectAllChildren(content);
  const handles = showSelectHandles(row, content, copyLabel, () => end());
  let firstTouch = true;
  const onDown = (e: Event) => {
    if (handles.owns(e.target)) return;
    if (!(e.target instanceof Node && row.contains(e.target))) end();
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
    const sel = window.getSelection();
    if (sel?.anchorNode && row.contains(sel.anchorNode)) sel.removeAllRanges();
    document.removeEventListener("touchstart", onDown, true);
    document.removeEventListener("mousedown", onDown, true);
    selecting = null;
    if (!window.ogb) window.dispatchEvent(new CustomEvent("orbit:back-layer", { detail: { key: "select-text" } }));
  };
  document.addEventListener("touchstart", onDown, true);
  document.addEventListener("mousedown", onDown, true);
  selecting = end;
  if (!window.ogb) window.dispatchEvent(new CustomEvent("orbit:back-layer", { detail: { key: "select-text", close: end } }));
}

interface Press {
  x: number;
  y: number;
  timer: ReturnType<typeof setTimeout> | null;
}
let press: Press | null = null;

function cancelPress(): void {
  if (press?.timer) clearTimeout(press.timer);
  press = null;
  document.removeEventListener("scroll", pressScrolled, true);
}

function pressScrolled(event: Event): void {
  if (press?.timer && !isBottomFollowScroll(event)) cancelPress();
}

/** Row props that open the menu after a still, one-finger hold on touch-first devices. links: a hold on a link counts too. */
export function holdToOpen(open: ((x: number, y: number, opener: HTMLElement) => void) | null, links = false) {
  if (!open) return {};
  const native = (target: Element) => !links && holdsNative(target);
  return {
    "data-hold-menu": "",
    onTouchStart: (e: React.TouchEvent<HTMLElement>) => {
      cancelPress();
      const touch = e.touches[0];
      if (!touch || e.touches.length > 1 || !isTouchPrimary() || !(e.target instanceof Element) || native(e.target)) return;
      const { clientX: x, clientY: y } = touch;
      const opener = e.currentTarget;
      press = {
        x,
        y,
        timer: setTimeout(() => {
          if (press) press.timer = null;
          // scrolling can no longer cancel; press stays for the lift guard
          document.removeEventListener("scroll", pressScrolled, true);
          endSelectMode();
          open(x, y, opener);
        }, HOLD_MS),
      };
      document.addEventListener("scroll", pressScrolled, true);
    },
    onTouchMove: (e: React.TouchEvent<HTMLElement>) => {
      const touch = e.touches[0];
      if (!press?.timer) return;
      if (!touch || e.touches.length > 1 || Math.hypot(touch.clientX - press.x, touch.clientY - press.y) > HOLD_SLOP) cancelPress();
    },
    onTouchEnd: (e: React.TouchEvent<HTMLElement>) => {
      // the menu opened under the finger, so the lift must not press it
      if (press && !press.timer && e.cancelable) e.preventDefault();
      cancelPress();
    },
    onTouchCancel: cancelPress,
    onContextMenuCapture: (e: React.MouseEvent<HTMLElement>) => {
      if (press && e.target instanceof Element && !native(e.target)) e.preventDefault();
    },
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
        ? { kind, x: e.clientX, y: e.clientY, opener: e.currentTarget, text: selectedText() }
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
    const transcript = target.closest("[data-orbit-transcript]");
    return transcript && sel.anchorNode && transcript.contains(sel.anchorNode) ? "selection" : "message";
  }
  const caret = placeCaret(x, y);
  return caret && selectionContainsPoint(sel, caret.startContainer, caret.startOffset) ? "selection" : "message";
}

export interface MessageMenuTarget {
  threadId: string;
  message: Message;
  copyText: string;
  reading?: Reading;
  user: boolean;
  pinned: boolean;
  canPin: boolean;
  /** Pin reads as the team room's notice. */
  notice?: boolean;
  queued?: { sendNow?: () => void; cancel: () => void; editable?: boolean };
}

export type MessageMenuRequest =
  | { kind: "message"; x: number; y: number; opener: HTMLElement; target: MessageMenuTarget }
  | { kind: "selection"; x: number; y: number; opener: HTMLElement; text: string };

interface MenuBox {
  top: number;
  left: number;
}

function clampPoint(x: number, y: number, width: number, height: number, align: "left" | "right" = "left"): MenuBox {
  const left = align === "right" ? x - width : x;
  return {
    top: Math.max(EDGE, Math.min(y, window.innerHeight - height - EDGE)),
    left: Math.max(EDGE, Math.min(left, window.innerWidth - width - EDGE)),
  };
}

/** Fixed at the pointer, pulled back off the window edges once measured. */
function useMenuPlacement(
  ref: React.RefObject<HTMLDivElement | null>,
  x: number,
  y: number,
  expanded = false,
  align: "left" | "right" = "left",
): MenuBox {
  const [box, setBox] = useState(() => clampPoint(x, y, 0, 0, align));
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setBox(clampPoint(x, y, el.offsetWidth, el.offsetHeight, align));
  }, [ref, x, y, expanded, align]);
  return box;
}

// The tap that closes a menu must not press Send or a link below it. Only its lift is taken:
// a swipe from there still scrolls, a hold still opens the next menu.
function pressNothing(under: EventTarget | null): void {
  const lift = new AbortController();
  for (const name of ["touchend", "touchcancel"]) under?.addEventListener(name, (e) => {
    lift.abort();
    if (e.cancelable) e.preventDefault();
  }, { passive: false, signal: lift.signal });
}

function useMenuDismiss(ref: React.RefObject<HTMLDivElement | null>, opener: HTMLElement, onClose: () => void, closing: boolean): void {
  useLayoutEffect(() => {
    if (closing) return;
    const onDown = (e: Event) => {
      if (e.target instanceof Element && ref.current?.contains(e.target)) return;
      if (e.type === "touchstart") pressNothing(e.target);
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      onClose();
      opener.focus();
    };
    const onBlur = () => onClose();
    // a scroll moves the message without moving the pointer, so the menu
    // would point at the wrong row
    const transcript = opener.closest("[data-orbit-transcript]");
    const onScroll = (event: Event) => {
      if (!isBottomFollowScroll(event)) onClose();
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("touchstart", onDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", onBlur);
    transcript?.addEventListener("scroll", onScroll);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("touchstart", onDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onBlur);
      transcript?.removeEventListener("scroll", onScroll);
    };
  }, [ref, opener, onClose, closing]);
}

/** Close, then put focus back on the opener unless the action already moved it. */
function closeMenu(opener: HTMLElement, menu: HTMLElement | null, onClose: () => void): void {
  const active = document.activeElement;
  const moved = active instanceof HTMLElement && active !== document.body && !menu?.contains(active);
  onClose();
  if (!moved) opener.focus({ preventScroll: true });
}

/** Arrow keys walk the menu's buttons; Enter clicks the focused one. */
export function menuKeyDown(ref: React.RefObject<HTMLDivElement | null>, e: React.KeyboardEvent): void {
  const buttons = ref.current ? Array.from(ref.current.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")) : [];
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
  onPin?: (message: Message) => void;
  onReact?: (emoji: string) => void;
  onDelete?: () => void;
  selectText?: boolean;
  onClose: () => void;
  closing?: boolean;
}) {
  const { t } = useI18n();
  const toClipboard = useCopyText();
  const { message, copyText, user, pinned, canPin } = target;
  // Another PC's finished reply: these rows need the saved one.
  const waiting = message.peerTyped === "ended";
  const kept = waiting || !message.placeholder;
  const canPlay = target.reading ?? (waiting && readingFor({ ...message, placeholder: undefined }, target.threadId, ""));
  const [expanded, setExpanded] = useState(false);
  useBackLayer(expanded && !closing, () => setExpanded(false));
  const [touch] = useState(isTouchPrimary);
  // kept against the row, since the transcript can scroll before Select text
  const [held] = useState(() => {
    const box = opener.getBoundingClientRect();
    return { x: x - box.left, y: y - box.top };
  });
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
    if (!closing) ref.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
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
        disabled={waiting}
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
        void toClipboard(copyText);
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
      style={{ top: box.top, left: box.left, maxHeight: window.innerHeight - 2 * EDGE }}
      onKeyDown={(e) => menuKeyDown(ref, e)}
      className={cn(MENU_CLASS, "[@media(max-height:400px)]:overflow-y-auto [&_:disabled]:pointer-events-none [&_:disabled]:opacity-40", touch ? "w-[304px]" : "w-[248px]")}
    >
      {!user && onReact && kept && (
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
                disabled={waiting}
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
          disabled={waiting}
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
      {onReply && message.kind === "text" && kept && (
        <button
          type="button"
          role="menuitem"
          data-menu-reply
          disabled={waiting}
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
      {copyItem}
      {touch && canPlay && (
        <button type="button" role="menuitem" disabled={waiting} className={cn(ROW_CLASS, "min-h-10")}
          onClick={() => {
            if (target.reading) playReading(target.reading);
            closeMenu(opener, ref.current, onClose);
          }}>
          <Play size={16} className="text-ink-secondary" />
          {t("reading.play")}
        </button>
      )}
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
  const toClipboard = useCopyText();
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
          void toClipboard(text);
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

export interface ContextActionItem {
  id: string;
  label: string;
  icon?: ReactNode;
  checked?: boolean;
  danger?: boolean;
  onSelect: () => void;
}

/** Shared context / overflow menu reusing MessageMenu's surface, placement, keyboard and dismiss rules. */
export function ContextActionMenu({
  x,
  y,
  opener,
  anchor,
  align = "left",
  label,
  items,
  onClose,
  closing = false,
}: {
  x: number;
  y: number;
  opener: HTMLElement;
  anchor: string;
  align?: "left" | "right";
  label?: string;
  items: readonly ContextActionItem[];
  onClose: () => void;
  closing?: boolean;
}) {
  const [touch] = useState(isTouchPrimary);
  useBackLayer(!closing, onClose);
  const ref = useRef<HTMLDivElement>(null);
  const box = useMenuPlacement(ref, x, y, false, align);
  useListMenuDismiss("[data-context-action-menu]", anchor, closing, onClose);

  useLayoutEffect(() => {
    if (!closing) ref.current?.querySelector("button")?.focus();
  }, [closing]);

  return createPortal(
    <div
      ref={ref}
      role="menu"
      aria-label={label}
      data-context-action-menu={!closing || undefined}
      data-closing={closing || undefined}
      inert={closing}
      style={{ top: box.top, left: box.left }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onClose();
          opener.focus({ preventScroll: true });
          return;
        }
        menuKeyDown(ref, e);
      }}
      className={cn(MENU_CLASS, "z-[60] min-w-[168px]")}
    >
      {items.map((item) => {
        const checkable = item.checked !== undefined;
        return (
          <button
            key={item.id}
            type="button"
            role={checkable ? "menuitemcheckbox" : "menuitem"}
            aria-checked={checkable ? item.checked : undefined}
            data-menu-action={item.id}
            data-list-press={item.id}
            onClick={() => {
              item.onSelect();
              closeMenu(opener, ref.current, onClose);
            }}
            className={cn(ROW_CLASS, item.danger && "text-danger", touch && "min-h-10")}
          >
            {item.icon}
            <span className="flex-1 whitespace-nowrap">{item.label}</span>
            {checkable && (
              <span data-menu-check aria-hidden className="ml-2 flex size-4 shrink-0 items-center justify-center">
                {item.checked && <Check size={15} className="text-accent-text" />}
              </span>
            )}
          </button>
        );
      })}
    </div>,
    document.body,
  );
}
