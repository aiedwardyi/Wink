import { useLayoutEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { isVoiceLine } from "../../shared/live-call";
import { isShownMessage } from "@/lib/shown-message";
import { chatMessageId } from "@/lib/chat-message-id";
import { splitAttachedImages } from "@/lib/composer-attachments";
import { useStoreDispatch, visibleMessages, type Bot, type Message } from "@/state/store";
import { BubbleEditor, MessageActions, TimestampLabel } from "./ChatBubble";
import { actionBody, PEER, preparePeers } from "./ChatFramePeers";
import type { Editor } from "./ScreenComposer";

export const ROW = ':is([data-message-role="user"], [data-message-role="assistant"], [data-wink-peer])[data-message-id]';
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

/** The editor takes the place of the message it edits. */
function RowEditor({ body, children }: { body: HTMLElement; children: ReactNode }) {
  useLayoutEffect(() => {
    body.dataset.winkEditing = "";
    return () => { delete body.dataset.winkEditing; };
  }, [body]);
  return <div data-wink-editor>{children}</div>;
}

// Match the page when a provider echoes the internal turn marker.
export const visibleText = (text: string) => text.replace(/\[wink:[a-f0-9-]{36}\]\n/g, "");

function extractRowText(row: HTMLElement, savedMsg: Message | undefined, user: boolean): string {
  if (savedMsg?.text) {
    if (!user) return visibleText(savedMsg.text);
    const { display, images, files } = splitAttachedImages(savedMsg.text);
    return visibleText(display) || files[0]?.name || images[0]?.split(/[\\/]/).pop() || "";
  }
  const source = row.matches("blockquote") ? row : row.querySelector("[data-user-message-body], [data-assistant-citation-source], [data-user-message-bubble]");
  if (!source) return "";
  const clone = source.cloneNode(true);
  if (!(clone instanceof row.ownerDocument.defaultView!.Element)) return "";
  for (const skip of clone.querySelectorAll('.sr-only, button, [data-wink-reactions], [data-wink-peer]')) skip.remove();
  return clone.textContent?.trim() ?? "";
}

// A second copy can arrive while the page shows its confirmation in place of the button.
export async function copyMessage(row: HTMLElement, text: string): Promise<boolean | "delegated"> {
  const button = action(row, 'button:has(.lucide-copy), button[aria-label="Copy message"]');
  const page = row.ownerDocument.defaultView;
  try {
    if (button && !button.disabled && page?.navigator.clipboard) {
      page.focus();
      button.click();
      return "delegated";
    }
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // The clipboard can be denied even when a write method is available.
  }
  return copyWithExecCommand(text);
}

function copyWithExecCommand(text: string) {
  if (!document.execCommand) return false;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.cssText = "position:fixed;top:0;left:0;opacity:0";
  document.body.append(textarea);
  try {
    textarea.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
}

// A virtual footer may be replaced between rendering the strip and pressing it.
function nativeAction(row: HTMLElement, selector: string) {
  const id = row.dataset.messageId;
  const button = action(row, selector);
  if (!button || button.disabled) return;
  return () => {
    if (!row.isConnected || row.dataset.messageId !== id) return;
    const live = action(row, selector);
    if (live?.isConnected && !live.disabled) live.click();
  };
}

export function quoteText(text: string) {
  const line = visibleText(text).trim().split("\n")[0];
  return line ? "> " + (line.length > 200 ? line.slice(0, 200) + "…" : line) + "\n\n" : "";
}

export function replyAction(row: HTMLElement, text: string) {
  if (row.dataset.messageRole !== "user") {
    return nativeAction(row, 'button:has(.lucide-reply), button[aria-label="Reply to this response"]');
  }
  const id = row.dataset.messageId;
  const quote = quoteText(text);
  if (!quote) return;
  return () => {
    if (!row.isConnected || row.dataset.messageId !== id) return;
    const box = row.ownerDocument.querySelector<Editor>('[data-testid="composer-editor"]');
    if (box?.editor?.commands.insertContentAt({ from: 1, to: 1 }, [{ type: "text", text: quote }])) {
      box.focus({ preventScroll: true });
    }
  };
}

export function rowMessage(row: HTMLElement, screenThreadId: string, messages: Map<string, Message>) {
  const key = row.dataset.messageId!;
  const link = row.ownerDocument.winkRows?.get(key);
  const peer = row.hasAttribute("data-wink-peer");
  const id = messages.has(key) ? key : chatMessageId(screenThreadId, key, row.ownerDocument);
  const saved = messages.get(id);
  const user = row.dataset.messageRole === "user" && !saved?.from;
  const copyText = extractRowText(row, saved, user);
  if (!copyText && !action(row, 'button:has(.lucide-copy)')) return;
  const message: Message = saved ?? { id, kind: peer ? "activity" : "text", role: user ? "user" : "bot",
    text: copyText, at: 0, stopped: link?.stopped };
  const stored = !!saved || !!link?.id || (!link?.peer && key.startsWith("saved-"));
  return { user, stored, message, copyText };
}

type Target = { row: HTMLElement; id: string; body: HTMLElement };
type Props = { doc: Document; bot: Bot; screenThreadId: string; messages: Map<string, Message> };

export function ChatFrameActions({ doc, bot, screenThreadId, messages }: Props) {
  const dispatch = useStoreDispatch();
  const [editing, setEditing] = useState<string>();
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
      preparePeers(doc);
      if (current && (!current.row.isConnected || current.row.dataset.messageId !== current.id ||
        actionBody(current.row) !== current.body || coarse.matches)) clear();
      for (const body of stops) {
        if (body.isConnected && !coarse.matches) continue;
        body.removeAttribute("tabindex");
        delete body.dataset.workspaceKeyboardFocus;
        stops.delete(body);
      }
      if (coarse.matches) return;
      for (const body of doc.querySelectorAll<HTMLElement>(ROW + " > div:first-of-type:not([data-user-message-bubble]), blockquote[data-wink-peer]")) {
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
      if (event.type === "pointerover" && current?.body.querySelector("[data-message-hover-actions]")?.contains(doc.activeElement)) return;
      if (event.target.closest("[data-message-hover-actions]") || current?.body.querySelector("[data-wink-editor]")) return;
      const row = event.target.closest<HTMLElement>(ROW);
      if (current && row?.contains(current.row) && event.target === current.body) return;
      if (!row || current?.row === row || current?.body.querySelector('[data-reaction-bar] [aria-expanded="true"]')) return;
      const body = actionBody(row);
      if (!body) return;
      current = { row, body, id: row.dataset.messageId! };
      setTarget(current);
    }
    function links() {
      prepare();
      if (current) setTarget({ ...current });
    }
    doc.addEventListener("wink:rows", links);
    prepare();
    const observer = new MutationObserver(changes => {
      if (changes.some(change => change.attributeName === "data-message-id" || change.attributeName === "data-timeline-row-id" ||
          [...change.addedNodes, ...change.removedNodes].some(node => node instanceof view.Element &&
            ([ROW, PEER, "blockquote"].some(selector => node.matches(selector) || node.querySelector(selector)) ||
              node.parentElement?.matches(ROW))))) prepare();

      const target = current;
      if (!target) return;
      const relevant = changes.some(change => {
        const parent = change.target;
        if (!(parent instanceof view.Element) || parent.closest("[data-message-hover-actions]")) return false;
        const part = parent.closest<HTMLElement>("[data-message-id]");
        if (change.type === "attributes") {
          return part?.dataset.messageId === target.id || change.oldValue === target.id;
        }
        return [...change.addedNodes, ...change.removedNodes].some(node => {
          if (!(node instanceof view.Element) || node.matches("[data-message-hover-actions]")) return false;
          if (part?.dataset.messageId === target.id && (node.matches("button") || node.querySelector("button"))) return true;
          const footer = '[data-timeline-row-kind="assistant-meta"]';
          return (node.matches(footer) && node.getAttribute("data-message-id") === target.id) ||
            [...node.querySelectorAll<HTMLElement>(footer)].some(el => el.dataset.messageId === target.id);
        });
      });
      if (relevant) setTarget({ ...target });
    });
    observer.observe(doc.body, { subtree: true, childList: true, attributeFilter: ["data-message-id", "data-timeline-row-id", "disabled", "aria-label"], attributeOldValue: true });
    coarse.addEventListener("change", prepare);
    doc.addEventListener("pointerover", show);
    doc.addEventListener("focusin", show);
    return () => {
      observer.disconnect();
      doc.removeEventListener("wink:rows", links);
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
  const canEdit = user && !bot.busy && message.kind === "text" && copyText.trim() && !message.placeholder;
  const edit = action(row, 'button:has(.lucide-pencil), button[aria-label="Edit from here"]');
  const reply = replyAction(row, copyText);
  const path = user || bot.busy ? [] : visibleMessages(bot);
  const last = path.findLastIndex(m => m.role === "bot" && m.kind === "text" &&
    !isVoiceLine(m) && isShownMessage(m) && m.quick?.state !== "answer");
  const prompt = path[last]?.id === message.id &&
    path.slice(0, last).findLast(m => m.role === "user" && m.kind === "text");
  const startEdit = edit ? () => edit.click() : stored ? () => setEditing(id) : undefined;
  if (editing === id && canEdit) {
    return createPortal(<RowEditor body={body}>
      <BubbleEditor initial={message.text ?? copyText} onCancel={() => setEditing(undefined)}
        onSubmit={text => dispatch({ type: "editMessage", botId: bot.id, messageId: message.id, text,
          onSettled: error => { if (!error) setEditing(undefined); } })} />
    </RowEditor>, body, id);
  }
  const copy = action(row, 'button:has(.lucide-copy), button[aria-label="Copy message"]');
  if (!user && !stored && !reply && !copy && message.kind !== "activity") return null;
  const time = body.querySelector("p.tabular-nums, span.tabular-nums");
  return createPortal(<>
    <MessageActions threadId={bot.threadId} message={message} text={copyText} user={user}
      reactions={!user && stored && (message.kind === "text" || message.kind === "activity")}
      onCopy={() => copyMessage(row, copyText)}
      nativeCopied={copy?.disabled && !!copy.querySelector(".lucide-check")}
      onEdit={canEdit && !edit?.disabled ? startEdit : undefined}
      onRegenerate={prompt && prompt.text ? () => dispatch({ type: "editMessage", botId: bot.id,
        messageId: prompt.id, text: prompt.text! }) : undefined}
      onReply={reply} />
    {message.at ? <TimestampLabel at={message.at} /> : time && <span data-message-clock>{time.textContent}</span>}
  </>, body, id);
}
