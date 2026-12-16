import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { t } from "@/lib/i18n";
import { composeMessage, pasteImageAttachment } from "@/lib/composer-attachments";
import { confirmUnconfirmedSend, keepUnconfirmedSend, rememberFailedComposerSend, type unconfirmedSends } from "@/lib/drafts";
import { holdReload } from "@/lib/reload-hold";
import { forgetAcceptedSend, rememberAcceptedSend } from "@/lib/send-accept";
import type { Action, AppState } from "./store-types";

type Send = Extract<Action, { type: "send" | "sendGroup" }>;
type Pictures = NonNullable<NonNullable<Send["keep"]>["pictures"]>;
export type Waiting = ReturnType<typeof unconfirmedSends>[number] & { saving?: Promise<void> };

export function reconnecting(state: AppState) {
  return !state.connected && (state.hasConnected || (!state.hydrated && !!state.selectedId));
}

// A picked file can disappear on reload. Store the bytes separately from the
// small text outbox, and replace them with the PC's paths before the first POST.
function pictures(id: string, value?: Pictures | null): Promise<Pictures> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("wink-waiting-pictures", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("pictures");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("pictures", "readwrite");
      const store = tx.objectStore("pictures");
      const read = value === undefined ? store.get(id) : undefined;
      tx.oncomplete = () => resolve(read?.result ?? []);
      tx.onabort = () => reject(tx.error);
      db.close();
      if (value === null) store.delete(id);
      else if (value) store.put(value, id);
    };
  });
}

export function waitForLink(action: Send, add: Dispatch<SetStateAction<Waiting[]>>) {
  const { keep, sendId, threadId, actedAt, sendSeq, sentAfterId, replyToId } = action;
  if (!keep || !sendId || !threadId) return false;
  const { draftId, text, pasted } = keep;
  const bot = action.type === "send";
  const send = {
    id: sendId, sendId, text, pasted, threadId, replyToId, requestText: action.text,
    after: bot ? action.after : undefined, mentionIds: bot ? undefined : action.mentionIds,
    sending: {
      waiting: true, actedAt, sendSeq, sentAfterId, pictures: !!keep.pictures,
      ...(bot ? { botId: action.botId } : { groupId: action.groupId, waited: action.waited }),
    },
  };
  const saving = keep.pictures && holdReload(pictures(sendId, keep.pictures).then(() => {}));
  keepUnconfirmedSend(draftId, send);
  add(rows => [...rows, { draftId, send, saving }]);
  return true;
}

export function showWaiting(state: AppState, rows: Waiting[]): AppState {
  let acceptedSends = state.acceptedSends;
  for (const { send } of rows) {
    const { sendId, requestText, threadId, sending, replyToId } = send;
    acceptedSends = rememberAcceptedSend(forgetAcceptedSend(acceptedSends, threadId, sendId), threadId, {
      sendId, text: requestText, replyToId, kind: "sends-next", after: true, waiting: true,
      at: sending.actedAt, sendSeq: sending.sendSeq, sentAfterId: sending.sentAfterId,
    });
  }
  return acceptedSends === state.acceptedSends ? state : { ...state, acceptedSends };
}

// Only the head may post. Reopening a chat, receiving another hello or losing a
// reply must keep the same sendId and the same place in line.
export function useDeliverWaiting(
  state: AppState, head: Waiting | undefined, setWaiting: Dispatch<SetStateAction<Waiting[]>>,
  dispatch: Dispatch<Action>, showError: (error: unknown) => void,
) {
  const posting = useRef(false);
  const [retry, setRetry] = useState(false);
  useEffect(() => {
    if (!state.connected || !state.hydrated || !head || posting.current) return;
    if (retry) {
      const timer = setTimeout(() => setRetry(false), 1500);
      return () => clearTimeout(timer);
    }
    const { draftId, send, saving } = head;
    const { sendId, sending, threadId, replyToId, text, pasted } = send;
    const { actedAt, sendSeq, sentAfterId, botId, groupId } = sending;
    const owner = botId ? state.bots.find(b => b.id === botId) : state.groups.find(g => g.id === groupId);
    const finish = (again: boolean) => {
      posting.current = false;
      if (again) return setRetry(true);
      confirmUnconfirmedSend(draftId, sendId);
      if (sending.pictures) void pictures(sendId, null).catch(() => {});
      setWaiting(rows => rows.filter(row => row !== head));
    };
    const putBack = () => rememberFailedComposerSend(draftId, { ...send, sending: undefined });
    if (!owner) {
      putBack();
      return finish(false);
    }
    if (owner.messages.some(m => m.sendId === sendId) || state.pendingQueued[threadId]?.some(m => m.sendId === sendId)) {
      return finish(false);
    }
    posting.current = true;
    async function post() {
      if (sending.pictures) {
        await saving;
        const saved = await pictures(sendId);
        if (!saved.length) throw new Error(t("composer.uploadFailed"));
        const files = await Promise.all(saved.map(item => pasteImageAttachment(item.file, item.inline)));
        if (files.some(file => !file)) throw new Error(t("composer.uploadFailed"));
        send.requestText = composeMessage(send.requestText, files.filter(file => file !== null));
        sending.pictures = false;
        keepUnconfirmedSend(draftId, send);
        void pictures(sendId, null).catch(() => {});
      }
      const common = {
        text: send.requestText, sendId, threadId, replyToId, actedAt, sendSeq, sentAfterId,
        keep: { draftId, text, pasted, onPosted: finish }, onError: putBack,
      };
      if (botId) dispatch({ type: "send", botId, ...common, after: true });
      else dispatch({ type: "sendGroup", groupId: groupId!, ...common, mentionIds: send.mentionIds, waited: sending.waited });
    }
    void post().catch(error => {
      if (error instanceof TypeError) return finish(true);
      showError(error);
      putBack();
      finish(false);
    });
  }, [head, retry, state.connected, state.hydrated, dispatch, setWaiting, showError]);
}
