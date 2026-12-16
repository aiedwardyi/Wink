import { useLayoutEffect } from "react";
import { useStore } from "@/state/store";
import { chatMessageId } from "./chat-message-id";
import { RESULT_HIGHLIGHT_MS } from "./motion-character";
import { messageList, screenTimeline } from "./screen-timeline";

export function focusChatResult(doc: Document, id: string, landed: () => void) {
  doc.dispatchEvent(new Event("wink:jump"));
  const thread = decodeURIComponent(doc.location.pathname.split("/").at(-1)!);
  const observer = new MutationObserver(scan);
  let page: ReturnType<typeof screenTimeline> | undefined;
  let stopped = false;
  // An old result can need every earlier page first.
  const timeout = setTimeout(cancel, 30_000);
  const input = new AbortController();
  for (const type of ["wink:jump", "wheel", "pointerdown", "keydown"]) {
    doc.addEventListener(type, cancel, { capture: true, signal: input.signal });
  }

  function cancel() {
    stopped = true;
    clearTimeout(timeout);
    input.abort();
    observer.disconnect();
    page?.cancel();
  }

  // Opening a thread restores its bottom position after the rows have mounted.
  function settled(then: () => void) {
    const view = doc.defaultView;
    view?.requestAnimationFrame(() => view.requestAnimationFrame(() => { if (!stopped) then(); }));
  }

  function land(row: HTMLElement, message: string) {
    if (!row.isConnected || row.dataset.messageId !== message) return;
    cancel();
    row.scrollIntoView({ block: "center" });
    if (!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      row.animate?.([{ outline: "2px solid var(--primary)" }, { outline: "2px solid transparent" }], RESULT_HIGHLIGHT_MS);
    }
    landed();
  }

  function scan() {
    for (const row of doc.querySelectorAll<HTMLElement>("[data-message-id]")) {
      const message = row.dataset.messageId!;
      if (message === id || chatMessageId(thread, message, doc) === id) return settled(() => land(row, message));
    }
    // The page only mounts rows near the viewport, so ask its list for the others.
    const list = !page && messageList(doc);
    if (!list) return;
    page = screenTimeline(list, thread);
    settled(() => page!.jump(id));
  }

  observer.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-message-id"] });
  scan();
  return cancel;
}

export function useChatResult(doc: Document | undefined, threadId: string) {
  const { state, dispatch } = useStore();
  const focus = state.focusMessage;
  useLayoutEffect(() => {
    if (!doc || !focus || focus.consumed || focus.threadId !== threadId) return;
    return focusChatResult(doc, focus.messageId, () => dispatch({ type: "focusMessageConsumed", nonce: focus.nonce }));
  }, [doc, threadId, focus, dispatch]);
}
