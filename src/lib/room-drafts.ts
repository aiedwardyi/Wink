import { useSyncExternalStore } from "react";

import { uploadAttachment, type Attachment, type UploadAttachment } from "./composer-attachments";
import { confirmUnconfirmedSend, draftRevision, keepUnconfirmedSend, restoreReplyDraft, settleRoomSend, takeRestoredSendId, type FailedComposerSend } from "./drafts";
import { holdReload } from "./reload-hold";
import { sendToRoom } from "./team-rooms";
import { forgetTrayMedia, trayMedia } from "./tray-media";
import { trackButton } from "./usage-stats";

// File handles survive navigation; after a reload the stored chip needs a re-pick.
const handles = new Map<string, File>();
const sends = new Map<string, { sendId: string; revision: number; sending: boolean; cut?: AbortController }>();
/** Asks for a line to wait in the chat; true once it does. */
type HoldLine = (line: { sendId: string; posted: boolean; reached: boolean; fileIds?: string[] }) => boolean;
const watchers = new Set<() => void>();
const watch = (watcher: () => void) => {
  watchers.add(watcher);
  return () => void watchers.delete(watcher);
};
const publish = () => { for (const watcher of [...watchers]) watcher(); };

export const roomFile = (chipId: string) => [handles.get(chipId), trayMedia(chipId)].find((file) => file instanceof File);

export const dropRoomFile = (chipId: string) => void (handles.delete(chipId) || forgetTrayMedia(chipId));

/** A bot's copy on this PC never reaches people: its chip stands for the picked file again. */
export const roomChip = (chip: Attachment): Attachment => chip.kind === "paste" || chip.kind === "upload" ? chip : { kind: "upload", id: chip.id, name: chip.name, size: chip.size, type: (chip.kind === "image" ? chip.mime : chip.type) ?? "", lastModified: 0, sent: 0, state: "repick" };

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

/** A request from before the link was lost may never answer. */
export const cutRoomSends = () => { for (const send of sends.values()) send.cut?.abort(); };

/** null while a send is already in flight; a retry of an unedited draft reuses its send id. */
export function startRoomSend(id: string, base: string, text: string, files: File[], chipIds: string[], replyToId?: string, mentionIds?: string[], hold?: HoldLine, questionId?: string, mentionAt?: number[], picks?: FailedComposerSend["picks"]) {
  const current = sends.get(id);
  if (current?.sending) return null;
  const revision = draftRevision(id);
  const retry = takeRestoredSendId(id) ?? (current?.revision === revision ? current.sendId : undefined);
  const sendId = retry ?? crypto.randomUUID();
  const result = trackButton(retry ? "retry" : "send", sendId);
  const cut = new AbortController();
  const pending = { sendId, revision, sending: true, cut };
  const keep = (fileIds?: string[]) => keepUnconfirmedSend(id, {
    sendId, text, requestText: text, threadId: base, replyToId, mentionIds, mentionAt, picks, questionId, sending: { room: { chipIds, fileIds } },
  });
  const guest = base.startsWith("/api/joined/rooms/");
  // a browser that keeps no site data still sends, as a bot send does, just without picking it up after a reload
  const waits = hold?.({ sendId, posted: false, reached: true });
  if (guest && !waits) keep(files.length ? undefined : []);
  sends.set(id, pending);
  publish();
  let sentIds: string[] | undefined;
  const ready = (fileIds: string[]) => {
    sentIds = fileIds;
    if (guest) keep(fileIds);
    return true;
  };
  const uploads = guest || files.length ? { signal: cut.signal, ready: files.length ? ready : undefined } : undefined;
  return holdReload((waits ? Promise.resolve(null) : sendToRoom(base, text, files, sendId, replyToId, mentionIds, uploads, questionId, mentionAt)).then((failed) => {
    const held = waits || failed?.lost && hold?.({ sendId, posted: true, reached: Boolean(failed.reached), fileIds: sentIds });
    const problem = held ? null : failed;
    result(problem ? "error" : "ok");
    settleRoomSend(id, text, new Set(chipIds), Boolean(problem), mentionIds, guest ? sendId : undefined, [], mentionAt, picks);
    if (guest && !held) confirmUnconfirmedSend(id, sendId);
    if (!problem) sends.delete(id);
    return problem;
  }).finally(() => {
    pending.sending = false;
    publish();
  }));
}

/** Puts a line the group refused after its wait back in the box, with its files. */
export function returnRoomLine(id: string, { threadId, text, sendId, replyToId, mentionIds, mentionAt, picks }: Pick<FailedComposerSend, "threadId" | "text" | "sendId" | "replyToId" | "mentionIds" | "mentionAt" | "picks">, chips: readonly Attachment[], files: readonly File[]): void {
  files.forEach((file, at) => handles.set(chips[at]!.id, file));
  settleRoomSend(id, text, new Set(), true, mentionIds, sendId, chips, mentionAt, picks);
  if (replyToId) restoreReplyDraft(threadId, replyToId);
}

/** Reuse the original post, including already uploaded files. A lost file handle needs a re-pick. */
export async function resumeRoomSend(id: string, send: FailedComposerSend) {
  const { threadId, sendId, text, replyToId, mentionIds, questionId } = send;
  const room = send.sending?.room;
  const match = /^\/api\/joined\/rooms\/([\w-]+)$/.exec(threadId);
  if (!room || !match || id !== `joined:${match[1]}`) return;
  if (sends.get(id)?.sending) return;
  sends.set(id, { sending: true, sendId, revision: draftRevision(id) });
  publish();
  try {
    const failed = !room.fileIds || await sendToRoom(threadId, text, [], sendId, replyToId, mentionIds, { fileIds: room.fileIds }, questionId, send.mentionAt);
    settleRoomSend(id, text, new Set(room.chipIds), Boolean(failed), mentionIds, sendId, [], send.mentionAt, send.picks);
    if (failed && replyToId) restoreReplyDraft(threadId, replyToId);
    confirmUnconfirmedSend(id, sendId);
  } finally {
    sends.delete(id);
    publish();
  }
}
