import { useEffect, useMemo, useState, type Dispatch, type SetStateAction } from "react";
import { request } from "@/lib/api-request";
import { t } from "@/lib/i18n";
import { startUpload } from "@/lib/big-upload";
import { composeMessage, fileAttachment, isImageFile, pasteImageAttachment, uploadAttachment, uploadAttachmentFile } from "@/lib/composer-attachments";
import { clearBotDrafts, returnSendsToComposer, takeQueuedDraft, type ReturnedSend } from "@/lib/drafts";
import { confirmUnconfirmedSend, keepUnconfirmedSend, onStoredSends, rememberFailedComposerSend, unconfirmedSends, waitForPageCommands } from "@/lib/unsent";
import { isSentByPerson } from "@/lib/open-question";
import { forgetPictures, pictures } from "@/lib/waiting-pictures";
import { forgetAcceptedSend, rememberAcceptedSend } from "@/lib/send-accept";
import type { Action, AppState } from "./store-types";

type Send = Extract<Action, { type: "send" | "sendGroup" }>;
export type Waiting = ReturnType<typeof unconfirmedSends>[number] & {
  controller?: AbortController; live?: boolean; previousSendId?: string;
};

export function reconnecting(state: AppState, threadId?: string) {
  return !!(threadId && state.disconnectedChats?.includes(threadId)) ||
    !state.connected && (state.hasConnected || (!state.hydrated && !!state.selectedId));
}

export function retryWaiting(error: unknown): boolean {
  const status = (error as { status?: number } | null)?.status;
  return error instanceof TypeError || status === 408 || status === 425 || status === 429 ||
    (status !== undefined && status >= 500 && status < 600);
}

// Persist before the composer clears. Return true if delivery must stop here.
export function keepSend(action: Send, waiting: boolean, add: SetWaiting, showError: (error: unknown) => void, folder?: string | null) {
  const { keep, sendId, threadId, actedAt, sendSeq, sentAfterId, replyToId } = action;
  if (!keep || !sendId || !threadId) return false;
  const { draftId, text, pasted, savedPictures } = keep;
  const bot = action.type === "send";
  const send = {
    savedPictures,
    id: sendId, sendId, text, pasted, threadId, replyToId, requestText: action.text,
    after: bot ? action.after : undefined, mentionIds: bot ? undefined : action.mentionIds,
    sending: {
      behind: keep.behind, headerSelection: keep.headerSelection,
      waiting: waiting || undefined, folder, actedAt, sendSeq, sentAfterId, pictures: savedPictures && !savedPictures.uploaded,
      attachments: waiting ? keep.attachments?.filter(a => a.kind !== "upload") : undefined,
      ...(bot ? { botId: action.botId } : { groupId: action.groupId, waited: action.waited }),
    },
  };
  if (!keepUnconfirmedSend(draftId, send)) {
    (keep.onStorageFailure ?? action.onError)?.();
    showError(new Error(t("errors.request")));
    return true;
  }
  if (!waiting) return false;
  add(rows => [...rows, { draftId, send, live: true }]);
  return true;
}

// Stop owns these drafts from here on. Even a late receipt must not put
// them back twice, and a new press of Send needs a new message ID.
export function returnWaiting(rows: Waiting[], earlier: ReturnedSend[] = []) {
  if (!rows.length) return;
  returnSendsToComposer(rows[0].draftId, rows[0].send.threadId, [...earlier, ...rows.map(takeWaiting)]);
}

export function takeWaiting({ send, controller }: Waiting) {
  controller?.abort();
  takeQueuedDraft(send.sendId);
  const savedPictures = send.savedPictures && { ...send.savedPictures, key: send.savedPictures.key ?? send.sendId };
  const attachments = [...(send.sending.attachments ?? [])];
  savedPictures?.names.forEach((name, index) => {
    const chip = uploadAttachment({ name, size: 0, type: "", lastModified: 0 });
    chip.localPicture = { key: savedPictures.key, index };
    attachments.push(chip);
  });
  return { ...send, waitingId: send.sendId, attachments, savedPictures };
}

// A queue receipt stops delivery, but the PC can still return that send on
// shutdown. Only restore IDs this browser kept, never post them again.
function queuedCopies() {
  return unconfirmedSends().filter(row => row.send.sending.queued);
}

export function forgetQueuedCopy(threadId: string, sendId: string) {
  const row = queuedCopies().find(row => row.send.threadId === threadId && row.send.sendId === sendId);
  if (!row) return;
  confirmUnconfirmedSend(row.draftId, sendId);
  if (row.send.savedPictures) forgetPictures(row.send.savedPictures.key ?? sendId);
}

export function useQueuedReceipts(state: AppState, waiting: Waiting[]) {
  const queued = useMemo(() => new Set(queuedCopies()), [waiting]);
  useEffect(() => {
    for (const row of queued) {
      const { send } = row;
      const bot = state.bots.find(bot => bot.threadId === send.threadId);
      if (!bot?.messages.some(message => message.sendId === send.sendId)) continue;
      queued.delete(row);
      forgetQueuedCopy(send.threadId, send.sendId);
    }
  }, [queued, state.bots]);
  useEffect(() => {
    if (!state.connected || !state.hydrated) return;
    const controller = new AbortController();
    for (const threadId of new Set(queuedCopies().map(row => row.send.threadId))) {
      const path = "/api/t3/threads/" + encodeURIComponent(threadId) + "/drafts";
      void request(path, { signal: controller.signal }).then(async body => {
        const drafts: { id: string; sendId: string }[] = body?.drafts ?? [];
        const rows = queuedCopies().filter(row => row.send.threadId === threadId &&
          drafts.some(d => d.sendId === row.send.sendId));
        if (!rows.length || controller.signal.aborted) return;
        returnWaiting(rows);
        const ids = drafts.filter(d => rows.some(row => row.send.sendId === d.sendId)).map(d => d.id);
        await request(path + "/ack", { method: "POST", body: JSON.stringify({ ids }) });
      }).catch(() => { /* Leave unreturned copies for the next connection. */ });
    }
    return () => controller.abort();
  }, [state.connected, state.hydrated]);
}

export function showWaiting(state: AppState, rows: Waiting[]): AppState {
  let acceptedSends = state.acceptedSends;
  for (const { send } of rows) {
    const { sendId, requestText, threadId, sending, replyToId } = send;
    acceptedSends = rememberAcceptedSend(forgetAcceptedSend(acceptedSends, threadId, sendId), threadId, {
      sendId, text: requestText || send.savedPictures?.names.join("\n") || "", replyToId, kind: "sends-next", after: true, waiting: true,
      at: sending.actedAt, sendSeq: sending.sendSeq, sentAfterId: sending.sentAfterId,
    });
  }
  return acceptedSends === state.acceptedSends ? state : { ...state, acceptedSends };
}

// Only the head may post. Reopening a chat, receiving another hello or losing a
// reply must keep the same sendId and the same place in line.
type SetWaiting = Dispatch<SetStateAction<Waiting[]>>;

function storedWaiting() {
  return unconfirmedSends().filter(row => row.send.sending.waiting);
}

export function refreshWaiting(rows: Waiting[], stored = storedWaiting()): Waiting[] {
  return stored.map(row => rows.find(existing => existing.send.sendId === row.send.sendId) ?? row);
}

export function forgetBotDrafts(bot: { botId: string; threadIds: string[] }) {
  clearBotDrafts(bot, forgetPictures);
  window.dispatchEvent(new Event("wink:drafts-removed"));
}

export function useWaitingWindows(waiting: Waiting[], setWaiting: SetWaiting) {
  useEffect(() => {
    function sync() {
      const stored = storedWaiting();
      for (const row of waiting) {
        if (!stored.some(entry => entry.send.sendId === row.send.sendId)) row.controller?.abort();
      }
      setWaiting(rows => refreshWaiting(rows, stored));
    }
    const stop = onStoredSends(sync);
    window.addEventListener("wink:drafts-removed", sync);
    return () => {
      stop();
      window.removeEventListener("wink:drafts-removed", sync);
    };
  }, [waiting, setWaiting]);
}

export function DeliverWaiting({ state, head, setWaiting, dispatch, showError }: {
  state: AppState; head: Waiting; setWaiting: SetWaiting;
  dispatch: Dispatch<Action>; showError: (error: unknown) => void;
}) {
  const [retry, setRetry] = useState(false);
  const { behind, botId } = head.send.sending;
  const gone = !!botId && !state.bots.some(bot => bot.id === botId);
  const connected = state.connected && (gone || !state.disconnectedChats?.includes(head.send.threadId));
  useEffect(() => {
    if (!connected || !state.hydrated || head.controller) return;
    if (retry) {
      const timer = setTimeout(() => setRetry(false), 1500);
      return () => clearTimeout(timer);
    }
    if (behind && !gone) {
      const stop = waitForPageCommands(behind, () => setWaiting(rows => rows.map(row => row === head ? { ...row } : row)));
      if (stop) return stop;
    }
    const { draftId } = head;
    const { signal } = head.controller = new AbortController();
    const { sendId, threadId } = head.send;
    const first = () => storedWaiting().find(row => row.send.threadId === threadId)?.send;
    let refused = false;
    const finish = (again: boolean, queued = false, folderChanged = false) => {
      if (signal.aborted) return;
      if (again) {
        head.controller = undefined;
        return setRetry(true);
      }
      const { send } = head;
      if (folderChanged) {
        // Return this folder's messages together while we hold the chat
        // lock. Returning one at a time would prepend each to the last.
        returnWaiting(storedWaiting().filter(row => row.draftId === draftId &&
          row.send.threadId === threadId && row.send.sending.folder === send.sending.folder));
        return setWaiting(refreshWaiting);
      } else if (queued) {
        keepUnconfirmedSend(draftId, { ...send, sending: { ...send.sending, waiting: undefined, queued: true } });
      } else if (!refused) {
        confirmUnconfirmedSend(draftId, sendId);
        if (send.savedPictures || send.sending.pictures) forgetPictures(send.savedPictures?.key ?? sendId);
      }
      // The previous line in this queue can itself become the newest message.
      setWaiting(rows => rows.filter(row => row !== head).map(row =>
        !refused && !queued && row.send.threadId === threadId ? { ...row, previousSendId: sendId } : row));
    };
    const putBack = () => {
      refused = true;
      rememberFailedComposerSend(draftId, { ...head.send, sending: undefined });
    };
    async function post() {
      // Another window may have uploaded, delivered or stopped this row while
      // we waited for its lock. Only the current stored head can go on the wire.
      const send = first();
      if (!send || send.sendId !== sendId) {
        head.controller = undefined;
        return setWaiting(refreshWaiting);
      }
      head.send = send;
      const { sending, replyToId, text, pasted } = send;
      const { actedAt, sendSeq, sentAfterId, botId, groupId } = sending;
      const owner = botId ? state.bots.find(b => b.id === botId) : state.groups.find(g => g.id === groupId);
      if (!owner) {
        putBack();
        return finish(false);
      }
      if (owner.messages.some(m => m.sendId === sendId)) return finish(false);
      if (state.pendingQueued[threadId]?.some(m => m.sendId === sendId)) return finish(false, true);
      if (!head.live && owner.threadId === threadId && actedAt !== undefined) {
        // Replies and teammates move every chat on. Only a newer line from the person makes this one old.
        const newest = owner.messages.findLast(isSentByPerson);
        if (newest && (newest.actedAt ?? newest.at) > actedAt && newest.sendId !== head.previousSendId) {
          putBack();
          return finish(false);
        }
      }
      if (sending.pictures) {
        const saved = await pictures(send.savedPictures?.key ?? sendId);
        if (signal.aborted) return;
        if (!saved.length) throw new Error(t("composer.uploadFailed"));
        send.savedPictures ??= { names: saved.map(p => p.file.name), uploaded: false };
        const files = await Promise.all(saved.map(async ({ file, inline }) => {
          if (isImageFile(file)) return pasteImageAttachment(file, inline, image => uploadAttachmentFile(image, false, signal));
          const result = await startUpload(file, { signal });
          return fileAttachment(result.name, result.path, result.size, result.type);
        }));
        if (signal.aborted || first()?.sendId !== sendId) return;
        if (files.some(file => !file)) throw new Error(t("composer.uploadFailed"));
        send.requestText = composeMessage(send.requestText, files.filter(file => file !== null));
        sending.pictures = false;
        send.savedPictures.uploaded = true;
        if (!keepUnconfirmedSend(draftId, send)) {
          showError(new Error(t("errors.request")));
          return finish(true);
        }
      }
      await new Promise<void>(resolve => {
        signal.addEventListener("abort", () => resolve(), { once: true });
        const onPosted = (again: boolean, queued?: boolean, changed?: boolean) => { finish(again, queued, changed); resolve(); };
        const common = {
          text: send.requestText, sendId, threadId, replyToId, actedAt, sendSeq, sentAfterId,
          keep: { draftId, text, pasted, signal, onPosted, folder: sending.folder, headerSelection: sending.headerSelection }, onError: putBack,
        };
        if (botId) dispatch({ type: "send", botId, ...common, after: true });
        else dispatch({ type: "sendGroup", groupId: groupId!, ...common, mentionIds: send.mentionIds, waited: sending.waited });
      });
    }
    const drain = navigator.locks?.request
      ? navigator.locks.request("wink-waiting:" + threadId, { signal }, post)
      : post();
    void drain.catch(error => {
      if (signal.aborted) return;
      if (retryWaiting(error)) return finish(true);
      showError(error);
      putBack();
      finish(false);
    });
  }, [head, behind, gone, retry, connected, state.hydrated, dispatch, setWaiting, showError]);
  return null;
}
