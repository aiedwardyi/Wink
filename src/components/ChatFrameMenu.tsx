import { useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { chatMessageId } from "@/lib/chat-message-id";
import { keepMessage, messageList, screenTimeline } from "@/lib/screen-timeline";
import { ChatFrameActions, ROW, rowMessage, replyAction, copyMessage, visibleText } from "./ChatFrameActions";
import { usePresence } from "@/lib/use-presence";
import { useStore, useStoreDispatch, visibleMessages, type Bot, type Message } from "@/state/store";
import { MessageVersions } from "./ChatBubble";
import { PinnedBanner } from "./ChatView";
import {
  MessageMenu, SelectionMenu, contextClickKind, endSelectMode, keepsNativeMenu,
  messageHold, type MessageMenuRequest,
} from "./MessageMenu";
import { ReactionChips } from "./Reactions";
import { toHostPoint } from "./select-handles";
import styles from "./ChatFrameMenu.css?inline";

type Props = { bot: Bot; doc: Document; screenThreadId: string };

export function ChatFramePin({ bot, doc, screenThreadId }: { bot: Bot; doc?: Document; screenThreadId?: string }) {
  const dispatch = useStoreDispatch();
  const pinned = bot.pinnedMessageId && visibleMessages(bot).find(m => m.id === bot.pinnedMessageId);
  const pending = useRef<ReturnType<typeof screenTimeline> | null>(null);
  useLayoutEffect(() => {
    if (!doc) return;
    const input = new AbortController();
    function cancel() {
      pending.current?.cancel();
      pending.current = null;
    }
    for (const type of ["wink:jump", "wheel", "touchstart", "pointerdown", "keydown"]) {
      doc.addEventListener(type, cancel, { capture: true, signal: input.signal });
    }
    return () => { input.abort(); cancel(); };
  }, [doc, screenThreadId]);
  const jump = (id: string) => {
    if (!doc || !screenThreadId) return;
    doc.dispatchEvent(new Event("wink:jump"));
    const row = [...doc.querySelectorAll<HTMLElement>(ROW)].find(({ dataset }) =>
      dataset.messageId === id || chatMessageId(screenThreadId, dataset.messageId!, doc) === id);
    const list = messageList(doc);
    if (row) {
      row.scrollIntoView({ block: "center" });
      keepMessage(row);
    } else if (list) {
      pending.current = screenTimeline(list, screenThreadId);
      pending.current.jump(id);
    }
  };
  return <PinnedBanner bot={bot} pinnedId={bot.pinnedMessageId}
    messages={pinned ? [{ ...pinned, text: visibleText(pinned.text ?? "") }] : []}
    onJump={jump} onUnpin={() => dispatch({ type: "updateBot", botId: bot.id, patch: { pinnedMessageId: "" } })} />;
}

type Slot = { container: HTMLElement; message: Message };

// The page only mounts rows near the viewport. Keep chips attached to those bubbles.
// Marks on the user's messages already have their own display in the page.
function useReplyChips(doc: Document, thread: string, messages: Map<string, Message>) {
  const [slots, setSlots] = useState<Slot[]>([]);
  const marked = [...messages].filter(([, m]) => (m.role === "bot" || m.from || m.comm?.peer) && m.reactions?.length);
  const read = useEffectEvent(() => new Map(marked));
  // A streaming reply changes the messages with every word, the marks stay the same.
  const key = JSON.stringify(marked.map(([id, m]) => [id, m.reactions]));
  useLayoutEffect(() => {
    const marks = read();
    if (!marks.size) {
      setSlots([]);
      return;
    }
    const mounted = new Map<HTMLElement, Slot>();
    const ids = new Map<string, string>();
    const sync = () => {
      let changed = false;
      for (const [row, slot] of mounted) {
        if (row.contains(slot.container) && row.isConnected && slot.container.dataset.winkReactions === row.dataset.messageId) continue;
        slot.container.remove();
        mounted.delete(row);
        changed = true;
      }
      for (const row of doc.querySelectorAll<HTMLElement>(ROW)) {
        if (mounted.has(row)) continue;
        const key = row.dataset.messageId!;
        if (!ids.has(key)) ids.set(key, marks.has(key) ? key : chatMessageId(thread, key));
        const message = marks.get(doc.winkRows?.get(key)?.id ?? ids.get(key)!);
        if (!message) continue;
        const anchor = row.hasAttribute("data-wink-peer") ? row.querySelector("p") :
          row.querySelector("[data-thread-find-text], [data-assistant-citation-source], [data-user-message-body]");
        if (!anchor) continue;
        const container = doc.createElement("div");
        container.dataset.winkReactions = key;
        anchor.after(container);
        mounted.set(row, { container, message });
        changed = true;
      }
      if (changed) setSlots([...mounted.values()]);
    };
    setSlots([]);
    sync();
    doc.addEventListener("wink:rows", sync);
    const observer = new MutationObserver(sync);
    observer.observe(doc.body, { subtree: true, childList: true, attributeFilter: ["data-message-id"] });
    return () => {
      observer.disconnect();
      doc.removeEventListener("wink:rows", sync);
      for (const slot of mounted.values()) slot.container.remove();
    };
  }, [doc, thread, key]);
  return slots;
}

function FrameVersions({ doc, bot, screenThreadId }: Props) {
  type Version = { body: HTMLElement; ids: string[]; index: number };
  const [slots, setSlots] = useState<Version[]>([]);
  useLayoutEffect(() => {
    let current: Version[] = [];
    const observer = new MutationObserver(sync);
    function sync() {
      const next: Version[] = [];
      for (const row of doc.querySelectorAll<HTMLElement>('[data-message-role="user"][data-message-id]')) {
        const key = row.dataset.messageId!;
        const id = chatMessageId(screenThreadId, key, doc);
        const ids = doc.winkRows?.get("saved-" + id)?.versions;
        const body = ids && row.querySelector<HTMLElement>(":scope > div:first-of-type");
        if (body && ids) next.push({ body, ids, index: ids.indexOf(id) });
      }
      if (current.length !== next.length || next.some(({ body, ids }, i) => body !== current[i]?.body || ids !== current[i]?.ids)) {
        setSlots(current = next);
      }
    }
    function links() {
      if (!doc.winkRows || ![...doc.winkRows.values()].some(link => link.versions)) return;
      observer.observe(doc.body, { childList: true, subtree: true, attributeFilter: ["data-message-id"] });
      sync();
    }
    links();
    doc.addEventListener("wink:rows", links);
    return () => { doc.removeEventListener("wink:rows", links); observer.disconnect(); };
  }, [doc, screenThreadId]);
  return slots.map(({ body, ids, index }) => createPortal(
    <MessageVersions botId={bot.id} busy={!!bot.busy} versionCount={ids.length} versionIndex={index}
      prevVersionId={ids[index - 1]} nextVersionId={ids[index + 1]} />, body, ids[index],
  ));
}

export function ChatFrameMenu({ bot, doc, screenThreadId }: Props) {
  const { state, dispatch } = useStore();
  const [request, setRequest] = useState<(MessageMenuRequest & { rowId?: string; canReact?: boolean }) | null>(null);
  const { value: menu, closing } = usePresence(request);
  const older = state.olderPatches[bot.threadId];
  const messages = useMemo(() => {
    const all = new Map(bot.messages.map(m => [m.id, m]));
    for (const m of Object.values(older ?? {})) all.set(m.id, m);
    return all;
  }, [bot.messages, older]);
  const slots = useReplyChips(doc, screenThreadId, messages);

  const open = useEffectEvent((opener: HTMLElement, x: number, y: number, selection?: string) => {
    if (!opener.hasAttribute("tabindex")) opener.tabIndex = -1;
    const point = toHostPoint(doc.defaultView!.frameElement, x, y);
    if (selection) {
      setRequest({ kind: "selection", ...point, opener, text: selection });
      return;
    }
    const result = rowMessage(opener, screenThreadId, messages);
    if (!result) return;
    const { message, user, copyText, stored } = result;
    setRequest({ kind: "message", ...point, opener, rowId: opener.dataset.messageId, canReact: stored && !user, target: {
      threadId: bot.threadId, message, copyText, user, pinned: bot.pinnedMessageId === message.id,
      canPin: stored && message.kind === "text", canFork: stored && message.kind === "text",
    } });
  });

  useLayoutEffect(() => {
    const win = doc.defaultView!;
    const style = doc.createElement("style");
    style.textContent = styles;
    doc.head.append(style);
    const hold = messageHold((x, y, row) => open(row, x, y));
    const rowOf = (e: Event) => e.target instanceof win.Element && !doc.documentElement.inert &&
      !keepsNativeMenu(e.target) ? e.target.closest<HTMLElement>(ROW) : null;
    const start = (e: TouchEvent) => {
      const row = rowOf(e);
      if (row) hold.start(e, row);
      else hold.onTouchCancel();
    };
    const context = (e: MouseEvent) => {
      hold.onContextMenuCapture(e);
      if (e.defaultPrevented || !(e.target instanceof win.Element) || doc.documentElement.inert) return;
      const kind = contextClickKind(e.target, e.clientX, e.clientY, doc);
      if (kind === "native") return;
      const row = rowOf(e) ?? (kind === "selection" && e.target.closest<HTMLElement>(".messages-timeline-scroll"));
      if (!row) return;
      e.preventDefault();
      e.stopPropagation();
      open(row, e.clientX, e.clientY, kind === "selection" ? doc.getSelection()?.toString() : undefined);
    };
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !(e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey))) return;
      const row = rowOf(e);
      if (!row) return;
      e.preventDefault();
      e.stopPropagation();
      const rect = row.getBoundingClientRect();
      open(row, rect.left + rect.width / 2, rect.top + rect.height / 2);
    };
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    doc.addEventListener("contextmenu", context, options);
    doc.addEventListener("keydown", key, options);
    doc.addEventListener("touchstart", start, options);
    doc.addEventListener("touchmove", hold.onTouchMove, options);
    doc.addEventListener("touchend", hold.onTouchEnd, { ...options, passive: false });
    doc.addEventListener("touchcancel", hold.onTouchCancel, options);
    return () => {
      controller.abort();
      style.remove();
      hold.onTouchCancel();
      endSelectMode();
      setRequest(null);
    };
  }, [doc]);

  useLayoutEffect(() => {
    if (request?.kind !== "message") return;
    const { opener, rowId } = request;
    const observer = new MutationObserver(() => {
      if (opener.dataset.messageId !== rowId) setRequest(null);
    });
    observer.observe(opener, { attributeFilter: ["data-message-id"] });
    return () => observer.disconnect();
  }, [request]);

  const close = () => setRequest(null);
  function renderMenu() {
    if (!menu) return null;
    const { opener, x, y } = menu;
    const props = { opener, x, y, closing, onClose: close };
    if (menu.kind === "selection") return <SelectionMenu {...props} text={menu.text} />;
    const { target } = menu;
    const { message, threadId, copyText } = target;
    const sameRow = () => opener.isConnected && opener.dataset.messageId === menu.rowId;
    if (!sameRow()) return null;
    return <MessageMenu key={message.id} {...props} target={target}
      onReply={replyAction(opener, copyText)}
      onCopy={() => { if (sameRow()) copyMessage(opener, copyText); }}
      onPin={() => dispatch({ type: "updateBot", botId: bot.id, patch: { pinnedMessageId: target.pinned ? "" : message.id } })}
      onReact={menu.canReact ? emoji => dispatch({ type: "toggleReaction", threadId, messageId: message.id, emoji, message }) : undefined} />;
  }

  return <>
    <FrameVersions doc={doc} bot={bot} screenThreadId={screenThreadId} />
    <ChatFrameActions doc={doc} bot={bot} screenThreadId={screenThreadId} messages={messages} />
    {slots.map(({ container, message }) => createPortal(
      <ReactionChips threadId={bot.threadId} message={message} members={[bot]} corner="left" />,
      container, message.id,
    ))}
    {renderMenu()}
  </>;
}
