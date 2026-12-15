import { useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import { chatMessageId } from "@/lib/chat-message-id";
import { splitAttachedImages } from "@/lib/composer-attachments";
import type { Bot, Message } from "@/state/store";
import { MessageActions, TimestampLabel } from "./ChatBubble";

export const ROW = ':is([data-message-role="user"], [data-message-role="assistant"])[data-message-id]';
const BODY = "[data-assistant-citation-source], [data-user-message-body], pre, [data-markdown-copy]";

// Actions can be in a separate row after tool results. Never press a code block's Copy.
function action(row: HTMLElement, selector: string) {
  const meta = row.ownerDocument.querySelectorAll<HTMLElement>('[data-timeline-row-kind="assistant-meta"]');
  for (const part of [row, ...meta]) {
    if (part.dataset.messageId !== row.dataset.messageId) continue;
    for (const button of part.querySelectorAll<HTMLButtonElement>(selector)) {
      if (!button.closest(BODY) && !button.closest("[data-message-hover-actions]")) return button;
    }
  }
}

// Match the page when a provider echoes the internal turn marker.
export const visibleText = (text: string) => text.replace(/\[wink:[a-f0-9-]{36}\]\n/g, "");

function extractRowText(row: HTMLElement, savedMsg: Message | undefined, user: boolean): string {
  if (savedMsg?.text) {
    return visibleText(user ? splitAttachedImages(savedMsg.text).display : savedMsg.text);
  }
  const source = row.querySelector("[data-user-message-body], [data-assistant-citation-source], [data-user-message-bubble]");
  if (!source) return "";
  const clone = source.cloneNode(true);
  if (!(clone instanceof row.ownerDocument.defaultView!.Element)) return "";
  for (const skip of clone.querySelectorAll(".sr-only, button, [data-wink-reactions]")) skip.remove();
  return clone.textContent?.trim() ?? "";
}

// A second copy can arrive while the page shows its confirmation in place of the button.
export function copyMessage(row: HTMLElement, text: string) {
  const button = action(row, 'button:has(.lucide-copy), button[aria-label="Copy message"]');
  const page = row.ownerDocument.defaultView;
  if (button && !button.disabled && page?.navigator.clipboard) {
    page.focus();
    button.click();
  } else if (navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(text).catch(() => copyWithExecCommand(text));
  } else copyWithExecCommand(text);
}

function copyWithExecCommand(text: string): void {
  if (!document.execCommand) return;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.cssText = "position:fixed;top:0;left:0;opacity:0";
  document.body.append(textarea);
  try {
    textarea.select();
    document.execCommand("copy");
  } finally {
    textarea.remove();
  }
}

export const replyButton = (row: HTMLElement) =>
  action(row, 'button:has(.lucide-reply), button[aria-label="Reply to this response"]');

export function rowMessage(row: HTMLElement, screenThreadId: string, messages: Map<string, Message>) {
  const key = row.dataset.messageId!;
  const id = messages.has(key) ? key : chatMessageId(screenThreadId, key);
  const saved = messages.get(id);
  const user = row.dataset.messageRole === "user";
  const copyText = extractRowText(row, saved, user);
  if (!copyText && !action(row, 'button:has(.lucide-copy)')) return;
  const message: Message = saved ?? { id, kind: "text", role: user ? "user" : "bot", text: copyText, at: 0 };
  const stored = !!saved || key.startsWith("saved-");
  return { user, stored, message, copyText };
}

type Target = { row: HTMLElement; id: string; body: HTMLElement };
type Props = { doc: Document; bot: Bot; screenThreadId: string; messages: Map<string, Message> };

export function ChatFrameActions({ doc, bot, screenThreadId, messages }: Props) {
  const [target, setTarget] = useState<Target>();
  useLayoutEffect(() => {
    const view = doc.defaultView;
    if (!view) return;
    const coarse = window.matchMedia("(pointer: coarse)");
    const stops = new Set<HTMLElement>();
    let current: Target | undefined;
    function clear() {
      current = undefined;
      setTarget(undefined);
    }
    // Only the mounted message wrappers are tab stops. The buttons themselves
    // occupy the space already reserved by the bubble and move as a single unit.
    function prepare() {
      if (current && (!current.row.isConnected || current.row.dataset.messageId !== current.id ||
        current.row.firstElementChild !== current.body || coarse.matches)) clear();
      for (const body of stops) {
        if (body.isConnected && !coarse.matches) continue;
        body.removeAttribute("tabindex");
        delete body.dataset.workspaceKeyboardFocus;
        stops.delete(body);
      }
      if (coarse.matches) return;
      for (const body of doc.querySelectorAll<HTMLElement>(ROW + " > div:first-of-type:not([data-user-message-bubble])")) {
        if (body.hasAttribute("tabindex")) continue;
        // A return from the picker must keep the page from refocusing its editor.
        body.dataset.workspaceKeyboardFocus = "";
        body.tabIndex = 0;
        stops.add(body);
      }
    }
    function show(event: Event) {
      if (!view || coarse.matches || doc.documentElement.inert || !(event.target instanceof view.Element)) return;
      if (event instanceof view.PointerEvent && event.pointerType === "touch") return;
      const row = event.target.closest<HTMLElement>(ROW);
      if (!row || current?.row === row || current?.body.querySelector('[data-reaction-bar] [aria-expanded="true"]')) return;
      const body = row.querySelector<HTMLElement>(":scope > div:first-of-type");
      if (!body) return;
      current = { row, body, id: row.dataset.messageId! };
      setTarget(current);
    }
    prepare();
    const observer = new MutationObserver(changes => {
      if (changes.some(change => change.type === "attributes" ||
          [...change.addedNodes, ...change.removedNodes].some(node => node instanceof view.Element &&
            (node.matches(ROW) || node.querySelector(ROW) || node.parentElement?.matches(ROW))))) prepare();
    });
    observer.observe(doc.body, { subtree: true, childList: true, attributeFilter: ["data-message-id"] });
    coarse.addEventListener("change", prepare);
    doc.addEventListener("pointerover", show);
    doc.addEventListener("focusin", show);
    return () => {
      observer.disconnect();
      coarse.removeEventListener("change", prepare);
      doc.removeEventListener("pointerover", show);
      doc.removeEventListener("focusin", show);
      for (const body of stops) {
        body.removeAttribute("tabindex");
        delete body.dataset.workspaceKeyboardFocus;
      }
      clear();
    };
  }, [doc]);

  if (!target || target.row.ownerDocument !== doc || target.row.dataset.messageId !== target.id) return null;
  const { row, body, id } = target;
  const result = rowMessage(row, screenThreadId, messages);
  if (!result) return null;
  const { message, copyText, stored, user } = result;
  const edit = user && !bot.busy && message.kind === "text" && copyText.trim() && !message.placeholder &&
    action(row, 'button:has(.lucide-pencil), button[aria-label="Edit from here"]');
  const reply = !user && replyButton(row);
  const copy = action(row, 'button:has(.lucide-copy), button[aria-label="Copy message"]');
  if (!user && !stored && !reply && !copy) return null;
  const time = body.querySelector("p.tabular-nums, span.tabular-nums");
  return createPortal(<>
    <MessageActions threadId={bot.threadId} message={message} text={copyText} user={user}
      reactions={!user && stored && message.kind === "text"}
      onCopy={() => copyMessage(row, copyText)}
      onEdit={edit && !edit.disabled ? () => edit.click() : undefined}
      onReply={reply && !reply.disabled ? () => reply.click() : undefined} />
    {message.at ? <TimestampLabel at={message.at} /> : time && <span data-message-clock>{time.textContent}</span>}
  </>, body, id);
}
