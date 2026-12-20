import { useSyncExternalStore } from "react";

import { uploadAttachment, type UploadAttachment } from "./composer-attachments";
import { confirmUnconfirmedSend, draftRevision, keepUnconfirmedSend, restoreReplyDraft, settleRoomSend, takeRestoredSendId, type FailedComposerSend } from "./drafts";
import { holdReload } from "./reload-hold";
import { sendToRoom } from "./team-rooms";
import { trackButton } from "./usage-stats";

// File handles survive navigation; after a reload the stored chip needs a re-pick.
const handles = new Map<string, File>();
const sends = new Map<string, { sendId: string; revision: number; sending: boolean }>();
const watchers = new Set<() => void>();
const watch = (watcher: () => void) => {
  watchers.add(watcher);
  return () => void watchers.delete(watcher);
};
const publish = () => { for (const watcher of [...watchers]) watcher(); };

export const roomFile = (chipId: string) => handles.get(chipId);

export const dropRoomFile = (chipId: string) => void handles.delete(chipId);

export function holdRoomFiles(picked: readonly File[], replace?: string): UploadAttachment[] {
  if (replace) handles.delete(replace);
  return picked.map((file) => {
    const attachment = uploadAttachment(file);
    handles.set(attachment.id, file);
    return attachment;
  });
}

export function useRoomSending(id: string) {
  return useSyncExternalStore(watch, () => sends.get(id)?.sending ?? false, () => false);
}

/** null while a send is already in flight; a retry of an unedited draft reuses its send id. */
export function startRoomSend(id: string, base: string, text: string, files: File[], chipIds: string[], replyToId?: string, mentionIds?: string[]) {
  const current = sends.get(id);
  if (current?.sending) return null;
  const revision = draftRevision(id);
  const retry = takeRestoredSendId(id) ?? (current?.revision === revision ? current.sendId : undefined);
  const sendId = retry ?? crypto.randomUUID();
  const result = trackButton(retry ? "retry" : "send", sendId);
  const pending = { sendId, revision, sending: true };
  const keep = (fileIds?: string[]) => keepUnconfirmedSend(id, {
    sendId, text, requestText: text, threadId: base, replyToId, mentionIds, sending: { room: { chipIds, fileIds } },
  });
  const guest = base.startsWith("/api/joined/rooms/");
  // a browser that keeps no site data still sends, as a bot send does, just without picking it up after a reload
  if (guest) keep(files.length ? undefined : []);
  sends.set(id, pending);
  publish();
  const uploads = guest && files.length ? { ready: (fileIds: string[]) => (keep(fileIds), true) } : undefined;
  return holdReload(sendToRoom(base, text, files, sendId, replyToId, mentionIds, uploads).then((problem) => {
    result(problem ? "error" : "ok");
    settleRoomSend(id, text, new Set(chipIds), Boolean(problem), mentionIds, guest ? sendId : undefined);
    if (guest) confirmUnconfirmedSend(id, sendId);
    if (!problem) sends.delete(id);
    return problem;
  }).finally(() => {
    pending.sending = false;
    publish();
  }));
}

/** Reuse the original post, including already uploaded files. A lost file handle needs a re-pick. */
export async function resumeRoomSend(id: string, send: FailedComposerSend) {
  const { threadId, sendId, text, replyToId, mentionIds } = send;
  const room = send.sending?.room;
  const match = /^\/api\/joined\/rooms\/([\w-]+)$/.exec(threadId);
  if (!room || !match || id !== `joined:${match[1]}`) return;
  if (sends.get(id)?.sending) return;
  sends.set(id, { sending: true, sendId, revision: draftRevision(id) });
  publish();
  try {
    const failed = !room.fileIds || await sendToRoom(threadId, text, [], sendId, replyToId, mentionIds, { fileIds: room.fileIds });
    settleRoomSend(id, text, new Set(room.chipIds), Boolean(failed), mentionIds, sendId);
    if (failed && replyToId) restoreReplyDraft(threadId, replyToId);
    confirmUnconfirmedSend(id, sendId);
  } finally {
    sends.delete(id);
    publish();
  }
}
