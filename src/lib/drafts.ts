// Unsent composer input, kept per task. Switching tasks unmounts the Composer
// and its local state. Drafts live in localStorage, so coming back to a task — in this
// session or after a restart — finds what you were typing still there.
import { useCallback, useEffect, useRef, useState, type SetStateAction } from "react";
import type { PasteSpan } from "../../shared/paste-spans.ts";
import { composeDraft, isAttachment, restoredAttachment, splitAttachedImages, type Attachment } from "./composer-attachments.js";
import {
  confirmUnconfirmedSend, failedComposerSends, forgetBotSends, forgetFailedComposerSend, getStore, isIdList, isSpans, onFailedSends,
  pageRows, read, rememberFailedComposerSend, retirePageCommand, type FailedComposerSend, type FailedComposerSendInput, type SavedPictures, type Store,
} from "./unsent.ts";
export {
  FAILED_SENDS_KEY, SENDING_PREFIX, confirmUnconfirmedSend, failedComposerSends, forgetFailedComposerSend,
  keepUnconfirmedSend, rememberFailedComposerSend, unconfirmedSends, type FailedComposerSend, type SavedPictures, type UnconfirmedSend,
} from "./unsent.ts";

const KEY = "omb-drafts";
const ATTACHMENTS_KEY = "omb-draft-attachments";
const SEND_IDS_KEY = "omb-draft-send-ids";
const ROOM_HOLDS_KEY = "omb-room-holds";
const REPLY_DRAFTS_KEY = "omb-reply-drafts";
// Once a chat's page has opened here, its draft is this window's own copy. Another window can have
// the same chat open, and a lost link moves the words of both out of their pages at once.
const WINDOW = "#wink-window:";
const ownDrafts = new Set<string>();
let ownCopy = "";
const copyOf = (id: string) => ownDrafts.has(id) ? ownCopy : "";
// A reply's target is stored under the chat alone.
const draftParts = (id: string, threadId: string) =>
  [[KEY, id], [ATTACHMENTS_KEY, id], [SEND_IDS_KEY, id], [REPLY_DRAFTS_KEY, threadId]];

/** Whose copies of `key` are stored. The shared one is "". */
function copies(store: Storage, key: string) {
  return Array.from({ length: store.length }, (_, i) => store.key(i)!)
    .filter(item => item === key || item.startsWith(key + WINDOW)).map(item => item.slice(key.length));
}

function saveEntry(store: Store, key: string, id: string, value: unknown) {
  const all = read(store, key);
  if (!value && !(id in all)) return;
  if (value) all[id] = value;
  else delete all[id];
  if (Object.keys(all).length || !key.includes(WINDOW)) store?.setItem(key, JSON.stringify(all));
  else getStore()?.removeItem(key);
}

/** Moves a chat's draft to this window's own copy, where no other window writes. */
export function ownDraft(id: string, threadId: string) {
  const store = getStore();
  if (!store || !navigator.locks?.request || ownDrafts.has(id)) return;
  if (!ownCopy) {
    ownCopy = WINDOW + crypto.randomUUID();
    // Held until this window is gone. What it left is then free to take.
    void navigator.locks.request(ownCopy, () => new Promise(() => {}));
  }
  const parts = draftParts(id, threadId);
  try {
    for (const [key, entry] of parts) saveEntry(store, key + ownCopy, entry, read(store, key)[entry]);
    ownDrafts.add(id).add(threadId);
  } catch { /* There is no room for two copies. This one stays shared. */ }
  for (const [key, entry] of parts) saveEntry(store, ownDrafts.has(id) ? key : key + ownCopy, entry, undefined);
}

/** Takes in what a closed window left unsent in this chat. */
export function adoptDrafts(id: string, threadId: string) {
  const store = getStore();
  const controller = new AbortController();
  const parts = draftParts(id, threadId);
  const unsent = (copy: string) => parts.some(([key, entry]) => read(store, key + copy)[entry]);
  for (const copy of new Set(store && parts.flatMap(([key]) => copies(store, key)))) {
    if (!copy || copy === ownCopy || !unsent(copy)) continue;
    void navigator.locks?.request(copy, { signal: controller.signal }, () => {
      // Another window can have taken it first.
      if (!unsent(copy)) return;
      const [, , sendId, replyToId] = parts.map(([key, entry]) => read(store, key + copy)[entry]);
      const text = getDraft(store, id, copy);
      const draft = {
        text, requestText: text, replyToId: typeof replyToId === "string" ? replyToId : undefined,
        mentionIds: mentionPicks(id), pastes: draftPastes(store, id, copy), attachments: getDraftAttachments(store, id, copy),
      };
      const commands = restoredCommands(read(store, KEY + copy)[id]);
      for (const [key, entry] of parts) saveEntry(store, key + copy, entry, undefined);
      ownDraft(id, threadId);
      const alone = !storedDraft(id) && !getDraftAttachments(store, id).length;
      returnSendsToComposer(id, threadId, [draft]);
      if (alone && typeof sendId === "string") setStoredSendId(store, id, sendId);
      if (commands.length) setDraft(store, id, getDraft(store, id), draftPastes(store, id), commands);
    }).catch(() => { /* The chat was left before that window closed. */ });
  }
  return () => controller.abort();
}
// A task can be unmounted and mounted again while its POST is still in
// flight. Keep the edit generation outside React so a late failure from the
// old component cannot overwrite a newer draft created by the new one.
const draftRevisions = new Map<string, number>();
// Reply targets already live in each transcript. Keep only their id, so
// navigation, a rejected send and a restart resolve the original message
// without duplicating message contents in storage.
const replyDrafts = new Map<string, string>();
// A failed send's restore can come from a view that unmounted; the open one hears it here.
const replyRestoreListeners = new Map<string, Set<() => void>>();
type DraftRestore = { text: string; pastes?: PasteSpan[]; attachments: Attachment[] };
type DraftRestoreListener = (draft: DraftRestore) => void;
const restoreListeners = new Map<string, Set<DraftRestoreListener>>();
export interface ComposerSendSnapshot extends FailedComposerSendInput {
  draftId: string;
  revision: number;
  attachments: Attachment[];
}
const restoredSendIds = new Map<string, string>();
// Which member each @ pick meant, per draft, by where its tag sits in the text, so two members with one name stay apart.
type MentionPick = { id: string; at: number | null };
const mentionPickIds = new Map<string, { text?: string; picks: MentionPick[] }>();

export function noteMentionPick(id: string, memberId: string, at: number, text: string): void {
  const picks = (mentionPickIds.get(id)?.picks ?? []).filter((pick) => pick.at !== at);
  mentionPickIds.set(id, { text, picks: [...picks, { id: memberId, at }] });
}

export function mentionPicks(id: string): string[] | undefined {
  const picks = mentionPickIds.get(id)?.picks;
  return picks?.length ? [...new Set(picks.map((pick) => pick.id))] : undefined;
}

/** Picks put back with a restored `text`; each takes the first free tag of its name there. */
export function setMentionPicks(id: string, ids: readonly string[] | undefined, text?: string): void {
  if (ids?.length) mentionPickIds.set(id, { text, picks: ids.map((each) => ({ id: each, at: null })) });
  else mentionPickIds.delete(id);
}

/** Follows each pick's tag through an edit; a pick whose own tag was erased or changed is dropped. */
export function keepMentionPicks(id: string, text: string, members: readonly { id: string; name: string }[]): void {
  const entry = mentionPickIds.get(id);
  if (!entry) return;
  const prev = entry.text ?? text;
  const nameOf = (memberId: string) => members.find((member) => member.id === memberId)?.name.trim().toLowerCase() ?? "";
  const names = new Set(entry.picks.map((pick) => nameOf(pick.id)).filter(Boolean));
  const tagsIn = (value: string) => {
    const tags: Array<{ at: number; name: string }> = [];
    const lower = value.toLowerCase();
    let at = -1;
    while ((at = lower.indexOf("@", at + 1)) !== -1) {
      if (at > 0 && !/\s/.test(value[at - 1]!)) continue;
      const rest = lower.slice(at + 1);
      // A pick still matches its own tag when the words after it complete a longer name.
      for (const name of names) {
        if (rest.startsWith(name) && !/[a-z0-9]/i.test(rest[name.length] ?? "")) tags.push({ at, name });
      }
    }
    return tags;
  };
  const prevTags = tagsIn(prev);
  const placed: MentionPick[] = [];
  for (const pick of entry.picks) {
    const at = pick.at ?? prevTags.find((tag) => tag.name === nameOf(pick.id) && !placed.some((each) => each.at === tag.at) && !entry.picks.some((each) => each.at === tag.at))?.at;
    if (at !== undefined) placed.push({ id: pick.id, at });
  }
  // the edit sits between the unchanged start and the unchanged end
  let start = 0;
  while (start < prev.length && start < text.length && prev[start] === text[start]) start++;
  let end = 0;
  while (end < prev.length - start && end < text.length - start && prev[prev.length - 1 - end] === text[text.length - 1 - end]) end++;
  const nextTags = tagsIn(text);
  const kept = placed.flatMap((pick) => {
    const at = pick.at! + 1 + nameOf(pick.id).length <= start ? pick.at! : pick.at! >= prev.length - end ? pick.at! + text.length - prev.length : -1;
    return nextTags.some((tag) => tag.at === at && tag.name === nameOf(pick.id)) ? [{ id: pick.id, at }] : [];
  });
  if (kept.length) mentionPickIds.set(id, { text, picks: kept });
  else mentionPickIds.delete(id);
}


export function getDraft(store: Store, id: string, copy = copyOf(id)): string {
  const draft = read(store, KEY + copy)[id];
  if (!draft || typeof draft !== "object" || !("text" in draft) || typeof draft.text !== "string") {
    mentionPickIds.delete(id);
    return typeof draft === "string" ? draft : "";
  }
  // Keep live tag positions on remount. A fresh page only has the saved IDs.
  if ("mentionIds" in draft && isIdList(draft.mentionIds) && mentionPickIds.get(id)?.text !== draft.text) {
    setMentionPicks(id, draft.mentionIds, draft.text);
  }
  return draft.text;
}


export function draftPastes(store: Store, id: string, copy = copyOf(id)): PasteSpan[] {
  const draft = read(store, KEY + copy)[id];
  if (!draft || typeof draft !== "object" || !("text" in draft) || !("pasted" in draft)) return [];
  const text = draft.text;
  return typeof text === "string" && isSpans(draft.pasted) ? draft.pasted.filter(([a, b]) => a >= 0 && a < b && b <= text.length) : [];
}

function restoredCommands(draft: unknown): string[] {
  if (!draft || typeof draft !== "object" || !("restored" in draft) || !isIdList(draft.restored)) return [];
  return draft.restored ?? [];
}

export function setDraft(store: Store, id: string, text: string, pasted: PasteSpan[] = [], commands?: string[]): boolean {
  if (!store) return false;
  const key = KEY + copyOf(id);
  const mentionIds = mentionPicks(id);
  try {
    // Keep the command keys with the words through edits until the originals are gone.
    const restored = restoredCommands(read(store, key)[id]).filter(key => store.getItem(key));
    if (commands) restored.push(...commands);
    // an emptied composer drops its entry rather than storing "" forever
    saveEntry(store, key, id, restored.length ? { text, mentionIds, pasted, restored }
      : text && (pasted.length ? { text, mentionIds, pasted } : mentionIds ? { text, mentionIds } : text));
    return true;
  } catch {
    return false;
  }
}

export function getDraftAttachments(store: Store, id: string, copy = copyOf(id)): Attachment[] {
  const attachments = read(store, ATTACHMENTS_KEY + copy)[id];
  return Array.isArray(attachments) ? attachments.filter(isAttachment).map(restoredAttachment) : [];
}

const attachmentListeners = new Set<() => void>();
export function onDraftAttachments(listener: () => void) {
  attachmentListeners.add(listener);
  return () => attachmentListeners.delete(listener);
}

/** False when storage refused the write, so the chips would not outlive a restart. */
export function setDraftAttachments(store: Store, id: string, attachments: Attachment[]): boolean {
  try {
    saveEntry(store, ATTACHMENTS_KEY + copyOf(id), id, attachments.length && attachments);
    queueMicrotask(() => attachmentListeners.forEach(listener => listener()));
    return true;
  } catch {
    /* quota / private mode — attachments remain in component state */
    return false;
  }
}

/** Rewrites one stored chip, whether or not its task's composer is mounted. */
export function updateDraftAttachment(id: string, chipId: string, update: (attachment: Attachment) => Attachment): void {
  const store = getStore();
  const attachments = getDraftAttachments(store, id);
  if (!attachments.some((a) => a.id === chipId)) return;
  setDraftAttachments(store, id, attachments.map((a) => (a.id === chipId ? update(a) : a)));
}

/** One room hold per busy Enter. A single draft slot cannot keep a queue. */
export interface PersistedRoomHold {
  text: string;
  requestText: string;
  sendId: string;
  threadId: string;
  revision: number;
  replyToId?: string;
  mentionIds?: string[];
  pasted?: Array<[number, number]>;
  attachments: Attachment[];
  at?: number;
}

function isPersistedRoomHold(value: unknown): value is PersistedRoomHold {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const hold = value as Record<string, unknown>;
  return (
    typeof hold.text === "string" &&
    typeof hold.requestText === "string" &&
    typeof hold.sendId === "string" &&
    typeof hold.threadId === "string" &&
    typeof hold.revision === "number" &&
    (hold.replyToId === undefined || typeof hold.replyToId === "string") &&
    (hold.at === undefined || typeof hold.at === "number") &&
    (hold.pasted === undefined || isSpans(hold.pasted)) &&
    isIdList(hold.mentionIds) &&
    Array.isArray(hold.attachments)
  );
}

export function getRoomHolds(store: Store, id: string): PersistedRoomHold[] {
  const raw = read(store, ROOM_HOLDS_KEY)[id];
  if (!Array.isArray(raw)) return [];
  const holds: PersistedRoomHold[] = [];
  for (const item of raw) {
    if (!isPersistedRoomHold(item)) continue;
    holds.push({
      text: item.text,
      requestText: item.requestText,
      sendId: item.sendId,
      threadId: item.threadId,
      revision: item.revision,
      ...(item.replyToId !== undefined ? { replyToId: item.replyToId } : {}),
      ...(item.pasted && { pasted: item.pasted }),
      ...(item.mentionIds !== undefined ? { mentionIds: item.mentionIds } : {}),
      attachments: item.attachments.filter(isAttachment),
      ...(item.at !== undefined ? { at: item.at } : {}),
    });
  }
  return holds;
}

const openRoomComposers = new Map<string, number>();

/** A mounted room Composer flushes its own holds; the store flushes a room nobody has open. */
export function claimRoomHolds(id: string): () => void {
  openRoomComposers.set(id, (openRoomComposers.get(id) ?? 0) + 1);
  return () => {
    const left = (openRoomComposers.get(id) ?? 1) - 1;
    if (left > 0) openRoomComposers.set(id, left);
    else openRoomComposers.delete(id);
  };
}

/** Takes the oldest hold of a room with no Composer mounted. An image hold waits for the Composer's engine check. */
export function takeClosedRoomHold(id: string): PersistedRoomHold | undefined {
  if (openRoomComposers.has(id)) return undefined;
  const store = getStore();
  const [next, ...rest] = getRoomHolds(store, id);
  if (!next || next.requestText.includes("<attached-image ")) return undefined;
  if (setRoomHolds(store, id, rest)) return next;
}

export function setRoomHolds(store: Store, id: string, holds: readonly PersistedRoomHold[]): boolean {
  if (!store) return false;
  const all = read(store, ROOM_HOLDS_KEY);
  if (holds.length) all[id] = holds;
  else delete all[id];
  try {
    store.setItem(ROOM_HOLDS_KEY, JSON.stringify(all));
    return true;
  } catch {
    return false;
  }
}

function storeReplyDraft(threadId: string, messageId: string | undefined): void {
  try {
    saveEntry(getStore(), REPLY_DRAFTS_KEY + copyOf(threadId), threadId, messageId);
  } catch {
    /* best-effort persistence; the in-memory target still holds this session */
  }
}

export function rememberReplyDraft(threadId: string, messageId: string): void {
  replyDrafts.set(threadId, messageId);
  storeReplyDraft(threadId, messageId);
}

export function replyDraft(threadId: string): string | undefined {
  const memory = replyDrafts.get(threadId);
  if (memory) return memory;
  const stored = read(getStore(), REPLY_DRAFTS_KEY + copyOf(threadId))[threadId];
  if (typeof stored !== "string") return undefined;
  replyDrafts.set(threadId, stored);
  return stored;
}

export function clearReplyDraft(threadId: string): void {
  replyDrafts.delete(threadId);
  storeReplyDraft(threadId, undefined);
}

/** Puts a sent reply's target back unless another one was picked since. */
export function restoreReplyDraft(threadId: string, messageId: string): boolean {
  const currentId = replyDraft(threadId);
  if (currentId && currentId !== messageId) return false;
  rememberReplyDraft(threadId, messageId);
  for (const listener of replyRestoreListeners.get(threadId) ?? []) listener();
  return true;
}

export function selectReplyDraft(draftId: string, threadId: string, messageId: string): void {
  markDraftEdited(draftId);
  rememberReplyDraft(threadId, messageId);
}

export function discardReplyDraft(draftId: string, threadId: string): void {
  markDraftEdited(draftId);
  clearReplyDraft(threadId);
}

function resolveReplyMessage<T extends { id: string }>(threadId: string, messages: T[]): T | null {
  const replyId = replyDraft(threadId);
  return replyId ? (messages.find((message) => message.id === replyId) ?? null) : null;
}

/** Keeps a reply target with its task across navigation and failed sends. */
export function useReplyDraft<T extends { id: string }>(
  threadId: string,
  draftId: string,
  messages: T[],
) {
  const [replyState, setReplyState] = useState<{ threadId: string; message: T | null }>(() => ({
    threadId,
    message: resolveReplyMessage(threadId, messages),
  }));
  // Resolve a switched task synchronously so the previous task's target never
  // flashes while the effect below synchronizes the hook state.
  const replyTo =
    replyState.threadId === threadId
      ? replyState.message
      : resolveReplyMessage(threadId, messages);

  useEffect(() => {
    setReplyState((current) => {
      if (current.threadId === threadId && current.message) return current;
      return { threadId, message: resolveReplyMessage(threadId, messages) };
    });
  }, [messages, threadId]);

  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  useEffect(() => {
    const listeners = replyRestoreListeners.get(threadId) ?? new Set<() => void>();
    const listener = () => setReplyState((current) =>
      current.threadId === threadId && current.message ? current : { threadId, message: resolveReplyMessage(threadId, messagesRef.current) });
    listeners.add(listener);
    replyRestoreListeners.set(threadId, listeners);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) replyRestoreListeners.delete(threadId);
    };
  }, [threadId]);

  const selectReply = useCallback((message: T) => {
    selectReplyDraft(draftId, threadId, message.id);
    setReplyState({ threadId, message });
  }, [draftId, threadId]);

  const clearReply = useCallback(() => {
    discardReplyDraft(draftId, threadId);
    setReplyState({ threadId, message: null });
  }, [draftId, threadId]);

  const consumeReply = useCallback(() => {
    clearReplyDraft(threadId);
    setReplyState({ threadId, message: null });
  }, [threadId]);

  const restoreReply = useCallback((message: T, targetThreadId: string) => {
    // Persist before touching React state: this callback can belong to a task
    // view that unmounted while its request was still in flight.
    if (!restoreReplyDraft(targetThreadId, message.id)) return;
    if (threadId === targetThreadId) {
      setReplyState((current) =>
        current.threadId === targetThreadId && current.message
          ? current
          : { threadId: targetThreadId, message },
      );
    }
  }, [threadId]);

  return { replyTo, selectReply, clearReply, consumeReply, restoreReply };
}

export function draftRevision(draftId: string): number {
  return draftRevisions.get(draftId) ?? 0;
}

export function markDraftEdited(draftId: string): void {
  restoredSendIds.delete(draftId);
  setStoredSendId(getStore(), draftId, undefined);
  draftRevisions.set(draftId, draftRevision(draftId) + 1);
}

export function restoredSendId(draftId: string): string | undefined {
  const memory = restoredSendIds.get(draftId);
  if (memory) return memory;
  const stored = read(getStore(), SEND_IDS_KEY + copyOf(draftId))[draftId];
  if (typeof stored !== "string") return undefined;
  restoredSendIds.set(draftId, stored);
  return stored;
}

/** One-shot retry identity. A second Enter in the same tick must not reuse
 * this sendId with different text (the server 409s that and drops the line). */
export function takeRestoredSendId(draftId: string): string | undefined {
  const sendId = restoredSendId(draftId);
  if (!sendId) return undefined;
  restoredSendIds.delete(draftId);
  setStoredSendId(getStore(), draftId, undefined);
  return sendId;
}

function setStoredSendId(store: Store, draftId: string, sendId: string | undefined): void {
  try {
    saveEntry(store, SEND_IDS_KEY + copyOf(draftId), draftId, sendId);
  } catch {
    /* best-effort persistence; the in-memory identity still protects this session */
  }
}

/** Restores a rejected send into storage and whichever task view is mounted. */
export function restoreComposerDraft(id: string, draft: DraftRestore): void {
  const store = getStore();
  setDraft(store, id, draft.text, draft.pastes);
  setDraftAttachments(store, id, draft.attachments);
  for (const listener of restoreListeners.get(id) ?? []) listener(draft);
}

// A send still has a durable home. Publish the replacement only when
// both its chips and its words fit. Otherwise leave the original in place.
function saveReturnedDraft(id: string, draft: DraftRestore, commands?: string[]): boolean {
  const store = getStore();
  const before = getDraftAttachments(store, id);
  const changed = draft.attachments.length || before.length;
  if (changed && !setDraftAttachments(store, id, draft.attachments)) return false;
  if (!setDraft(store, id, draft.text, draft.pastes, commands)) {
    if (changed) setDraftAttachments(store, id, before);
    return false;
  }
  for (const listener of restoreListeners.get(id) ?? []) listener(draft);
  return true;
}

/** Saved text under `id` for a view that holds drafts for more than its mounted one. */
export function storedDraft(id: string): string {
  return getDraft(getStore(), id);
}

export function botDraftId(botId: string, threadId: string): string {
  return `bot:${botId}:${threadId}`;
}

// An edit changes the engine version. A Stop or refusal turns the old
// command into a draft even when the version has not changed.
export async function restorePageDrafts(botId: string, chatId: string, version: string,
  receipts: (rows: { threadId: string; messageId: string; files?: string[] }[]) =>
    Promise<{ received: boolean; files?: (string | null)[] }[] | undefined>) {
  const store = getStore();
  if (!store) return;
  const rows = pageRows(store, botId, chatId).filter(row => row.type === "draft" || row.threadId !== version);
  if (!rows.length) return;
  const results = await receipts(rows.map(({ threadId, messageId, attachments }) => ({
    threadId, messageId, files: attachments?.map(file => file.id),
  })));
  if (!results) return;
  const id = botDraftId(botId, chatId);
  const restored = new Set(copies(store, KEY).flatMap(copy => restoredCommands(read(store, KEY + copy)[id])));
  const attachments = getDraftAttachments(store, id);
  const pending = [];
  for (const [index, row] of rows.entries()) {
    if (!store.getItem(row.key)) continue;
    const result = results[index];
    if (result?.received || restored.has(row.key)) {
      retirePageCommand(store, row.key);
      continue;
    }
    if (result?.received !== false) continue;
    for (const [i, file] of (row.attachments ?? []).entries()) {
      if (attachments.some(item => item.id === file.id)) continue;
      const { images, files } = splitAttachedImages(result.files?.[i] ?? "");
      const chip = { id: file.id, name: file.name, size: file.sizeBytes };
      if (images[0]) attachments.push({ ...chip, kind: "image", path: images[0], mime: file.mimeType });
      else if (files[0]?.path) attachments.push({ ...chip, kind: "file", path: files[0].path });
      // The saved editor can ask for this file again and keeps Send disabled
      // until it is replaced or removed. Other messages can still go through.
      else attachments.push({ ...chip, kind: "upload", state: "repick", type: file.mimeType, lastModified: 0, sent: 0 });
    }
    pending.push(row);
  }
  if (!pending.length) return;
  const text = [getDraft(store, id), ...pending.map(row => row.text)].filter(Boolean).join("\n\n");
  const pastes = draftPastes(store, id);
  const saved = saveReturnedDraft(id, { text, attachments, pastes }, pending.map(row => row.key));
  if (saved) markDraftEdited(id);
  for (const row of pending) retirePageCommand(store, row.key, !saved);
}

// Empty now is final. Undo and Restore must leave these words alone.
export function clearBotDrafts({ botId, threadIds }: { botId: string; threadIds: string[] }, forgetPictures: (key: string) => void) {
  const store = getStore();
  if (!store) return;
  const legacy = "bot:" + botId;
  const matches = (id: string) => id === legacy || id.startsWith(legacy + ":");
  const ids = new Set([legacy, ...threadIds.map(thread => botDraftId(botId, thread))]);
  forgetBotSends(botId, send => {
    if (send.savedPictures || send.sending?.pictures) forgetPictures(send.savedPictures?.key ?? send.sendId);
    takeQueuedDraft(send.sendId);
  });
  for (const key of [KEY, ATTACHMENTS_KEY, SEND_IDS_KEY]) for (const copy of copies(store, key)) {
    for (const id of Object.keys(read(store, key + copy)).filter(matches)) {
      ids.add(id);
      if (key === ATTACHMENTS_KEY) {
        for (const chip of getDraftAttachments(store, id, copy)) {
          if (chip.kind === "upload" && chip.localPicture) forgetPictures(chip.localPicture.key);
        }
      }
      saveEntry(store, key + copy, id, undefined);
    }
  }
  for (const id of ids) {
    if (id !== legacy) clearReplyDraft(id.slice(legacy.length + 1));
    draftRevisions.delete(id);
    restoredSendIds.delete(id);
    mentionPickIds.delete(id);
    for (const listener of restoreListeners.get(id) ?? []) listener({ text: "", attachments: [] });
  }
}

type QueuedDraft = DraftRestore & { replyToId?: string };
const queuedDrafts = new Map<string, QueuedDraft>();

/** Keeps a mid-turn send's chips and quote so a Stop can hand them back. */
export function rememberQueuedDraft(sendId: string, draft: QueuedDraft): void {
  queuedDrafts.set(sendId, draft);
  if (queuedDrafts.size > 64) queuedDrafts.delete(queuedDrafts.keys().next().value!);
}

export function takeQueuedDraft(sendId: string | undefined): QueuedDraft | undefined {
  const draft = sendId ? queuedDrafts.get(sendId) : undefined;
  if (sendId) queuedDrafts.delete(sendId);
  return draft;
}

export type ReturnedSend = DraftRestore & { waitingId?: string; pasted?: PasteSpan[]; requestText: string; replyToId?: string; mentionIds?: string[]; savedPictures?: SavedPictures };

/** Puts the first stopped send back in the composer, with its quote, ahead of what is already typed. The rest stay separate Not sent rows, so two sends never go out as one. */
export function returnSendsToComposer(id: string, threadId: string, sends: readonly ReturnedSend[]): void {
  const [first, ...rest] = sends;
  if (!first) return;
  const store = getStore();
  const typed = { text: getDraft(store, id), attachments: getDraftAttachments(store, id) };
  const pastes = first.pastes ?? (first.pasted ? composeDraft(first.text, first.attachments, first.pasted, true).pasted : []);
  const shift = first.text.trim() ? first.text.length + 2 : 0;
  // a returned sendId is cancelled server-side, so the next Send needs a fresh one
  markDraftEdited(id);
  const text = [first, typed].filter((draft) => draft.text.trim()).map((draft) => draft.text).join("\n\n");
  setMentionPicks(id, [...(first.mentionIds ?? []), ...(mentionPicks(id) ?? [])], text);
  const draft = {
    text,
    pastes: [...pastes, ...draftPastes(store, id).map(([a, b]): PasteSpan => [a + shift, b + shift])],
    attachments: [
      ...first.attachments,
      ...typed.attachments.map((a) => (a.kind === "paste" && a.at !== undefined ? { ...a, at: a.at + shift } : a)),
    ],
  };
  if (saveReturnedDraft(id, draft)) {
    if (first.replyToId) restoreReplyDraft(threadId, first.replyToId);
    if (first.waitingId) confirmUnconfirmedSend(id, first.waitingId);
  } else {
    rest.unshift(first);
  }
  for (const send of rest) {
    const pasted = send.pasted ?? (send.pastes && composeDraft(send.text, send.attachments, send.pastes).pasted);
    rememberFailedComposerSend(id, { returned: true, sendId: crypto.randomUUID(), text: send.text, requestText: send.requestText, replyToId: send.replyToId, threadId, mentionIds: send.mentionIds, pasted, savedPictures: send.savedPictures }, send.waitingId);
  }
}

/** A room send's text left the box at send. Success drops its chips; failure puts the text back ahead of anything typed since. */
export function settleRoomSend(id: string, text: string, chipIds: ReadonlySet<string>, failed: boolean, picks?: readonly string[]): void {
  const store = getStore();
  const typed = getDraft(store, id);
  const attachments = getDraftAttachments(store, id);
  if (!failed) return restoreComposerDraft(id, { text: typed, attachments: attachments.filter((attachment) => !chipIds.has(attachment.id)) });
  const restored = [text, typed].filter((part) => part.trim()).join("\n\n");
  setMentionPicks(id, [...(picks ?? []), ...(mentionPicks(id) ?? [])], restored);
  restoreComposerDraft(id, { text: restored, attachments });
}

export function subscribeToDraftRestores(id: string, listener: DraftRestoreListener): () => void {
  const listeners = restoreListeners.get(id) ?? new Set<DraftRestoreListener>();
  listeners.add(listener);
  restoreListeners.set(id, listeners);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) restoreListeners.delete(id);
  };
}


/** Recovers a rejected POST without ever replacing a newer draft. */
export function recoverFailedComposerSend(sent: ComposerSendSnapshot): "restored" | "outbox" {
  const outbox = () => {
    rememberFailedComposerSend(sent.draftId, {
      sendId: sent.sendId,
      text: sent.text,
      requestText: sent.requestText,
      replyToId: sent.replyToId,
      threadId: sent.threadId,
      after: sent.after,
      mentionIds: sent.mentionIds,
      pasted: sent.pasted,
    });
    return "outbox" as const;
  };
  if (sent.after || draftRevision(sent.draftId) !== sent.revision) return outbox();
  setMentionPicks(sent.draftId, sent.mentionIds, sent.text);
  markDraftEdited(sent.draftId);
  if (!saveReturnedDraft(sent.draftId, {
    text: sent.text,
    attachments: sent.attachments,
    pastes: sent.pasted && composeDraft(sent.text, sent.attachments, sent.pasted, true).pasted,
  })) return outbox();
  // If the response vanished after server acceptance, the next Send must
  // reuse this identity instead of starting a duplicate turn.
  restoredSendIds.set(sent.draftId, sent.sendId);
  setStoredSendId(getStore(), sent.draftId, sent.sendId);
  return "restored";
}

/** A failed POST can still have reached the PC, so a row whose send landed in `messages` is dropped, never shown. */
export function useFailedComposerSends(id: string, messages: readonly { role: string; sendId?: string }[] | undefined, forgetPictures?: (key: string) => void): FailedComposerSend[] {
  const [sends, setSends] = useState(() => failedComposerSends(id));
  useEffect(() => {
    const sync = () => setSends(failedComposerSends(id));
    const unsubscribe = onFailedSends(id, sync);
    sync();
    return unsubscribe;
  }, [id]);
  const landed = sends.length && messages?.length
    ? new Set(messages.flatMap((message) => (message.role === "user" && message.sendId ? [message.sendId] : [])))
    : undefined;
  const delivered = landed ? sends.filter((send) => landed.has(send.sendId)) : [];
  const deliveredIds = delivered.map((send) => send.id).join(" ");
  useEffect(() => {
    for (const failedId of deliveredIds ? deliveredIds.split(" ") : []) forgetFailedComposerSend(id, failedId, forgetPictures);
  }, [id, deliveredIds, forgetPictures]);
  if (delivered.length) return sends.filter((send) => !delivered.includes(send));
  return sends;
}

/** useState for the composer text, persisted under `id` (a bot or room). */
export function useDraft(id: string, legacyId?: string): [string, (next: string, marks?: PasteSpan[]) => void, () => PasteSpan[]] {
  const store = getStore();
  const [text, setText] = useState(() => {
    const current = getDraft(store, id) || takePageDraft(store, id);
    if (current || !legacyId) return current;
    const legacy = getDraft(store, legacyId);
    if (!legacy) return "";
    if (setDraft(store, id, legacy, draftPastes(store, legacyId))) setDraft(store, legacyId, "");
    return legacy;
  });
  const pastes = useRef<PasteSpan[] | null>(null);
  const currentPastes = useCallback(() => pastes.current ??= draftPastes(store, id), [store, id]);
  const set = useCallback(
    (next: string, marks?: PasteSpan[]) => {
      pastes.current = marks ?? [];
      setText(next);
      setDraft(store, id, next, pastes.current);
      if (!next) cleared.forEach(notify => notify(id));
    },
    [store, id],
  );
  useEffect(() => {
    pastes.current = null;
    const unsubscribe = subscribeToDraftRestores(id, (draft) => {
      pastes.current = draft.pastes ?? [];
      setText(draft.text);
    });
    // Close the render-to-effect race: a rejected request may have restored
    // storage after this mount initialized but before its listener attached.
    setText(getDraft(store, id));
    return unsubscribe;
  }, [id, store]);
  return [text, set, currentPastes];
}

const cleared = new Set<(id: string) => void>();

export function onDraftCleared(id: string, ready: () => void) {
  const notify = (key: string) => { if (key === id) ready(); };
  cleared.add(notify);
  return () => cleared.delete(notify);
}

const openPages = new Set<string>();
const pageDrafts = "t3code:composer-drafts:v1";
const pageKey = (id: string) => "wink:page-draft:" + id;

/** Remember only the address of this chat's autosave. */
export function linkPageDraft(id: string, doc: Document, threadId: string) {
  const key = doc.location.pathname.split("/")[1] + ":" + threadId;
  try {
    localStorage.setItem(pageKey(id), key);
  } catch { /* The page can still open without storage. */ }
  openPages.add(id);
  return () => { openPages.delete(id); };
}

/** An edit gives a chat a new address. A box saved at the old one moves along before its page starts. */
export function movePageDraft(id: string, threadId: string) {
  try {
    const from = localStorage.getItem(pageKey(id)) ?? "";
    const to = from.split(":")[0] + ":" + threadId;
    const saved = JSON.parse(localStorage.getItem(pageDrafts) ?? "null");
    const drafts = saved?.version === 9 && saved.state?.draftsByThreadKey;
    // Plain text has its own way to the new page. Left here, it is what another window typed.
    if (from === to || !drafts?.[from] || drafts[to] || plainText(drafts[from])) return;
    drafts[to] = drafts[from];
    delete drafts[from];
    localStorage.setItem(pageDrafts, JSON.stringify(saved));
    localStorage.setItem(pageKey(id), to);
  } catch { /* The page can still open without storage. */ }
}

// The first box can take plain text. Leave chips and their captions together on the page.
function plainText(draft?: Record<string, unknown>) {
  const { prompt, ...rest } = draft ?? {};
  return typeof prompt === "string" && !prompt.includes("](") && Object.values(rest).every(v => Array.isArray(v) && !v.length) ? prompt : "";
}

function takePageDraft(store: Store, id: string) {
  // During a reconnect the live editor can be ahead of its autosave.
  if (!store || !id.startsWith("bot:") || openPages.has(id)) return "";
  try {
    const key = store.getItem(pageKey(id));
    if (!key) return "";
    const saved = JSON.parse(store.getItem(pageDrafts) ?? "null");
    const text = plainText(saved?.version === 9 && saved.state?.draftsByThreadKey?.[key]);
    if (!text || getDraftAttachments(store, id).length || !setDraft(store, id, text)) return "";
    delete saved.state.draftsByThreadKey[key];
    store.setItem(pageDrafts, JSON.stringify(saved));
    return text;
  } catch {
    return getDraft(store, id);
  }
}

/** A conversation's complete composer draft. Attachment storage is separate
 * from text so typing does not stringify a large pasted payload per keypress. */
export function useComposerDraft(
  id: string,
  legacyId?: string,
): [
  string,
  (next: string, marks?: PasteSpan[]) => void,
  Attachment[],
  (next: SetStateAction<Attachment[]>) => void,
  () => PasteSpan[],
] {
  const store = getStore();
  const [text, setText, currentPastes] = useDraft(id, legacyId);
  const [attachments, setAttachmentState] = useState(() => {
    const current = getDraftAttachments(store, id);
    if (current.length > 0 || !legacyId) return current;
    const legacy = getDraftAttachments(store, legacyId);
    if (legacy.length === 0) return [];
    if (setDraftAttachments(store, id, legacy)) setDraftAttachments(store, legacyId, []);
    return legacy;
  });
  useEffect(() => {
    const unsubscribe = subscribeToDraftRestores(id, (draft) => setAttachmentState(draft.attachments));
    setAttachmentState(getDraftAttachments(store, id));
    return unsubscribe;
  }, [id, store]);
  const setAttachments = useCallback(
    (next: SetStateAction<Attachment[]>) => {
      if (typeof next !== "function") {
        // Persist literal restores before asking React to render. A failed
        // request may complete after its task was switched away and this
        // component unmounted; the draft must still be there on return.
        setDraftAttachments(store, id, next);
        setAttachmentState(next);
        return;
      }
      setAttachmentState((previous) => {
        const value = next(previous);
        setDraftAttachments(store, id, value);
        return value;
      });
    },
    [store, id],
  );
  return [text, setText, attachments, setAttachments, currentPastes];
}
