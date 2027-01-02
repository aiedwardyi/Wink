// Unsent composer input, kept per task. Switching tasks unmounts the Composer
// and its local state. Drafts live in localStorage, so coming back to a task — in this
// session or after a restart — finds what you were typing still there.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type SetStateAction } from "react";
import { z } from "zod";
import { mentionPositions, moveMentionPicks, placedMentions, type MentionPick } from "../../shared/mention-picks.js";
import type { BoxFile, RoomRule } from "../../shared/room-routing.js";
import { boxFiles, broughtPastes, composeMessage, draftPastes, isAttachment, newPastes, notePaste, openedPastes, pasteMarks, restoredAttachment, sentAttachments, sentPastes, splitAttachedImages, textKey, type Attachment, type Pastes, type PasteSpan } from "./composer-attachments.js";

const KEY = "omb-drafts";
const ATTACHMENTS_KEY = "omb-draft-attachments";
const SEND_IDS_KEY = "omb-draft-send-ids";
const ROOM_HOLDS_KEY = "omb-room-holds";
const PRIVATE_KEY = "omb-draft-private";
export const FAILED_SENDS_KEY = "omb-failed-sends";
const REPLY_DRAFTS_KEY = "omb-reply-drafts";
const EDIT_DRAFTS_KEY = "omb-edit-drafts";
export const CHANGES_KEY = "omb-waiting-changes";
/** Where the person's own words are stored, by key or its start: a page whose sign-in has ended still saves these. */
export const TYPED_KEYS = [
  KEY, ATTACHMENTS_KEY, SEND_IDS_KEY, ROOM_HOLDS_KEY, PRIVATE_KEY, FAILED_SENDS_KEY, REPLY_DRAFTS_KEY, EDIT_DRAFTS_KEY, CHANGES_KEY, "omb-memory-draft:", "omb-room-bulletin-draft:", "omb-field-draft:",
] as const;
export type TypedKey = `${(typeof TYPED_KEYS)[number]}${string}`;
// A task can be unmounted and mounted again while its POST is still in
// flight. Keep the edit generation outside React so a late failure from the
// old component cannot overwrite a newer draft created by the new one.
const draftRevisions = new Map<string, number>();
/** The revision each box had when its last send emptied it. */
const sentRevisions = new Map<string, number>();
// Reply targets already live in each transcript. Keep only their id, so
// navigation, a rejected send and a restart resolve the original message
// without duplicating message contents in storage.
const replyDrafts = new Map<string, string | undefined>();
// A failed send's restore can come from a view that unmounted; the open one hears it here.
const replyRestoreListeners = new Map<string, Set<() => void>>();
type DraftRestore = { text: string; attachments: Attachment[] };
/** Without `text` only the chips change. */
type DraftRestoreListener = (draft: { text?: string; attachments: SetStateAction<Attachment[]> }) => void;
const restoreListeners = new Map<string, Set<DraftRestoreListener>>();
/** The words in each box open here: the stored ones can be another window's. */
const openBoxes = new Map<string, DraftRestore>();
const boxWords = (id: string): string => openBoxes.get(id)?.text ?? storedDraft(id);
export interface FailedComposerSend {
  id: string;
  sendId: string;
  text: string;
  requestText: string;
  pasted?: PasteSpan[];
  replyToId?: string;
  threadId: string;
  after?: boolean;
  /** Group members picked from the @ menu for this line. */
  mentionIds?: string[];
  mentionAt?: number[];
  picks?: MentionPick[];
  /** The group question this line was typed for. */
  questionId?: string;
  /** Empty means no question was shown. Older senders leave it out. */
  shownQuestion?: string;
  /** Its chips, when some of their files never reached the PC: Retry uploads those first. */
  attachments?: Attachment[];
  /** The files the box took for it. */
  attached?: BoxFile[];
  /** Set while the POST waits on the PC: kept, never shown, so a page lost mid-send sends it again on load. */
  sending?: UnconfirmedSend;
}
/** Where an unanswered send goes and the stamps it went with, so sending it again draws it where it was. */
export interface UnconfirmedSend {
  /** A guest send waiting for uploads has no file ids yet. */
  room?: { chipIds: string[]; fileIds?: string[] };
  botId?: string;
  groupId?: string;
  responder?: RoomRule;
  joiningBotId?: string;
  behind?: string[];
  joined?: true;
  actedAt?: number;
  sendSeq?: number;
  sentAfterId?: string | null;
  waited?: boolean;
  /** The message whose numbered choice it is. */
  pickOf?: string;
  /** The PC could not be reached: the line shows as waiting until the link is back. */
  waiting?: true;
  /** No request for it was started yet, so the PC cannot have it. */
  unsent?: true;
  /** The person took it back, and the PC still has to hear that. */
  withdrawn?: true;
  /** Its chips, while some of their files still have to reach the PC. */
  attachments?: Attachment[];
}
type FailedComposerSendInput = Omit<FailedComposerSend, "id">;
export interface ComposerSendSnapshot extends FailedComposerSendInput {
  draftId: string;
  revision: number;
  attachments: Attachment[];
}
const failedSends = new Map<string, FailedComposerSend[]>();
const failedSendListeners = new Map<string, Set<(sends: FailedComposerSend[]) => void>>();
const restoredSendIds = new Map<string, string>();
let failedSendSequence = 0;
type PickHistory = { key: string; picks: MentionPick[] };
type DraftMentions = { text?: string; picks: MentionPick[]; past?: PickHistory[]; future?: PickHistory[] };
const mentionPickIds = new Map<string, DraftMentions>();

export function noteMentionPick(id: string, memberId: string, at: number, text: string, name?: string): void {
  const entry = mentionPickIds.get(id);
  const picks = (entry?.picks ?? []).filter((pick) => pick.at !== at);
  mentionPickIds.set(id, { ...entry, text, picks: [...picks, { id: memberId, at, name }] });
}

export function mentionPicks(id: string): string[] | undefined {
  return draftPicks(id)?.map((pick) => pick.id);
}

export function draftPicks(id: string): MentionPick[] | undefined {
  const picks = mentionPickIds.get(id)?.picks;
  return picks?.length ? picks : undefined;
}

export function mentionPlaces(id: string): number[] | undefined {
  const entry = mentionPickIds.get(id);
  return entry && mentionPositions(entry.picks, entry.text ?? "");
}

export function openingPicks(id: string): Array<{ id: string; sure: boolean }> {
  const { text = "", picks = [] } = mentionPickIds.get(id) ?? {};
  return picks.flatMap(({ id: memberId, at, guess }) => (at === null || /^[\s*_>\p{Ps}\p{Pi}"']*$/u.test(text.slice(0, at)) ? [{ id: memberId, sure: at !== null && !guess }] : []));
}

export function setMentionPicks(id: string, ids: readonly string[] | undefined, text?: string, saved?: unknown): void {
  if (!ids?.length) return void mentionPickIds.delete(id);
  const picks = ids.map((memberId, index): MentionPick => {
    const pick = Array.isArray(saved) && saved[index];
    return pick?.id === memberId && Number.isInteger(pick.at) && text?.[pick.at] === "@" && (pick.name === undefined || typeof pick.name === "string")
      ? { id: memberId, at: pick.at, name: pick.name, guess: pick.guess === true ? true : undefined }
      : { id: memberId, at: null };
  });
  mentionPickIds.set(id, { text, picks });
}

export function keepMentionPicks(id: string, text: string, members: readonly { id: string; name: string }[], caret?: number): void {
  const entry = mentionPickIds.get(id);
  if (!entry) return;
  const prev = entry.text ?? text;
  if (prev === text) return;
  const undo = draftPastes.get(id)?.undo;
  const past = entry.past ?? [];
  const future = undo && entry.future || [];
  const from = undo === "redo" ? future : past;
  const to = undo === "redo" ? past : future;
  const key = undo && textKey(text);
  const index = key ? from.findLastIndex((item) => item.key === key) : -1;
  const saved = { key: textKey(prev), picks: entry.picks };
  let picks: MentionPick[];
  if (index >= 0) {
    to.push(saved);
    while (from.length > index + 1) to.push(from.pop()!);
    picks = from.pop()!.picks;
  } else {
    past.push(saved);
    picks = moveMentionPicks(entry.picks, prev, text, members, caret);
  }
  mentionPickIds.set(id, { text, picks, past, future });
}

const isIdList = (value: unknown): value is string[] | undefined => value === undefined || (Array.isArray(value) && value.every((each) => typeof each === "string"));

type Values = Record<string, unknown>;
type Store = Pick<Storage, "getItem" | "setItem"> | undefined;

// Storage is best-effort: a full quota, a locked-down origin, or a garbled
// value must never cost a keystroke — every failure reads as "no drafts".
const read = (store: Store, key: string): Values => readStored(store, key) ?? {};

/** Undefined when the browser refuses the read: that is not the same as having nothing. */
function readStored(store: Store, key: string, known = false): Values | undefined {
  let raw;
  try {
    raw = store?.getItem(key);
    if (known && raw == null) return undefined;
  } catch {
    return undefined;
  }
  return parseStored(raw);
}

function parseStored(raw?: string | null): Values {
  try {
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Values) : {};
  } catch {
    return {};
  }
}

/** The one way to change a stored list. False when the browser refused the read or the write; `edit` answers false to leave it as it is. */
function changeStored(store: Store, key: TypedKey, edit: (all: Values) => boolean | void): boolean {
  const all = readStored(store, key);
  if (!all) return false;
  if (edit(all) === false) return true;
  try {
    store?.setItem(key, JSON.stringify(all));
    return true;
  } catch {
    return false;
  }
}

const put = (all: Values, id: string, value: unknown) => {
  if (value === undefined) delete all[id];
  else all[id] = value;
};
const list = <T>(items: readonly T[]) => (items.length ? items : undefined);

/** What storage refused, tried again by saveLate(): it can fail for a moment only. */
const late = new Map<string, () => void>();
const unsaved = new Map<string, unknown>();

// A returned line and the other window's new draft must both survive a reload.
const separateBoxes = new Set<string>();

function boxStore(store: Store, id: string): Store {
  try {
    if (!met.has(KEY + id) && read(sessionStorage, KEY)[id] !== undefined) separateBoxes.add(id);
    return separateBoxes.has(id) ? sessionStorage : store;
  } catch {
    return separateBoxes.has(id) ? undefined : store;
  }
}

function draftEntry(store: Store, key: TypedKey, id: string) {
  if (unsaved.has(key + id)) return unsaved.get(key + id);
  const value = read(store, key)[id];
  if (!met.has(key + id)) met.set(key + id, JSON.stringify(value));
  return value;
}

export function getDraft(store: Store, id: string): string {
  const draft = draftEntry(boxStore(store, id), KEY, id);
  if (!draft || typeof draft !== "object" || !("text" in draft) || typeof draft.text !== "string") {
    mentionPickIds.delete(id);
    return loadPastes(id, typeof draft === "string" ? draft : "");
  }
  if ("mentionIds" in draft && isIdList(draft.mentionIds)) {
    setMentionPicks(id, draft.mentionIds, draft.text, "picks" in draft ? draft.picks : undefined);
  } else mentionPickIds.delete(id);
  return loadPastes(id, draft.text, "pasted" in draft ? draft.pasted : undefined);
}

/** Another window may have changed the draft since. What storage refused is newer here. */
function loadPastes(id: string, text: string, pasted?: unknown): string {
  const held = draftPastes.get(id);
  if (!held || (held.text !== text && !late.has(KEY + id))) draftPastes.set(id, newPastes(text, savedSpans(pasted)));
  return text;
}

const savedSpans = (pasted: unknown): PasteSpan[] =>
  (Array.isArray(pasted) ? pasted : []).filter((span) => Array.isArray(span) && span.length === 2 && span.every(Number.isInteger));

function restorePastes(id: string, text: string, pasted: unknown): void {
  notePaste(id, ...broughtPastes(text, savedSpans(pasted)));
}

/** Each entry as this window last found or saved it. */
const met = new Map<string, string | undefined>();

// A different edit may end in exactly the same words.
export function draftChangedElsewhere(key: string | null, oldValue: string | null, newValue: string | null) {
  if (key !== KEY && key !== REPLY_DRAFTS_KEY && key !== ATTACHMENTS_KEY) return;
  const before = parseStored(oldValue);
  const after = parseStored(newValue);
  for (const id of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const name = key + id;
    if (!met.has(name) || JSON.stringify(before[id]) === JSON.stringify(after[id])) continue;
    met.set(name, "");
    if (key === REPLY_DRAFTS_KEY && !replyRestoreListeners.has(id)) replyDrafts.delete(id);
  }
}

/** Saves one entry, or drops it. A late save steps back when another window has changed the entry since. */
function saveEntry(store: Store, key: TypedKey, id: string, value: unknown, before?: { entry?: string }): boolean {
  const name = key + id;
  let superseded = false;
  const saved = changeStored(store, key, (all) => {
    const entry = JSON.stringify(all[id]);
    if (before && before.entry !== entry) {
      superseded = true;
      return false;
    }
    // Sending from this box must leave a second window's newer draft on disk.
    if (value === undefined && (key === KEY || key === ATTACHMENTS_KEY || key === REPLY_DRAFTS_KEY) && met.has(name) && entry !== met.get(name)) return false;
    met.set(name, entry);
    put(all, id, value);
  });
  if (saved) {
    if (!superseded || value === undefined) unsaved.delete(name);
    late.delete(name);
    met.set(name, JSON.stringify(value));
  } else {
    unsaved.set(name, value);
    const known = before ?? { entry: met.get(name) };
    late.set(name, () => void saveEntry(store, key, id, value, known));
  }
  return saved;
}

export function setDraft(store: Store, id: string, text: string, caret?: number): void {
  const box = openBoxes.get(id);
  if (box) box.text = text;
  const mentionIds = mentionPicks(id);
  // an emptied composer drops its entry rather than storing "" forever
  const pasted = pasteMarks(id, text, caret);
  saveEntry(boxStore(store, id), KEY, id, text ? (mentionIds || pasted ? { text, mentionIds, picks: mentionPickIds.get(id)?.picks, pasted } : text) : undefined);
}

export function getDraftAttachments(store: Store, id: string): Attachment[] {
  const attachments = draftEntry(boxStore(store, id), ATTACHMENTS_KEY, id);
  return Array.isArray(attachments) ? attachments.filter(isAttachment).map(restoredAttachment) : [];
}

/** False when storage refused the write, so the chips would not outlive a restart. */
export function setDraftAttachments(store: Store, id: string, attachments: Attachment[]): boolean {
  return saveEntry(boxStore(store, id), ATTACHMENTS_KEY, id, list(attachments));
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
  responder?: RoomRule;
  pasted?: PasteSpan[];
  sendId: string;
  threadId: string;
  revision: number;
  replyToId?: string;
  mentionIds?: string[];
  mentionAt?: number[];
  picks?: MentionPick[];
  questionId?: string;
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
    isIdList(hold.mentionIds) &&
    (hold.questionId === undefined || typeof hold.questionId === "string") &&
    Array.isArray(hold.attachments)
  );
}

/** Holds that were sent or taken back while storage failed. */
const endedHolds = new Set<string>();

export function endRoomHolds(id: string, sendIds: readonly string[]): void {
  for (const sendId of sendIds) endedHolds.add(sendId);
  late.set("holds:" + id, () => void (changeRoomHolds(getStore(), id, (stored) => stored) || endRoomHolds(id, sendIds)));
}

export const getRoomHolds = (store: Store, id: string): PersistedRoomHold[] => holdsIn(read(store, ROOM_HOLDS_KEY), id);

/** Another window sent it or took it back. A refused read does not say so. */
export function roomHoldGone(store: Store, id: string, sendId: string): boolean {
  const all = store && readStored(store, ROOM_HOLDS_KEY);
  return Boolean(all) && !holdsIn(all!, id).some((hold) => hold.sendId === sendId);
}

function holdsIn(all: Values, id: string): PersistedRoomHold[] {
  const raw = all[id];
  if (!Array.isArray(raw)) return [];
  const holds: PersistedRoomHold[] = [];
  for (const item of raw) {
    if (!isPersistedRoomHold(item) || endedHolds.has(item.sendId)) continue;
    holds.push({
      text: item.text,
      requestText: item.requestText,
      ...(item.responder !== undefined ? { responder: item.responder } : {}),
      sendId: item.sendId,
      pasted: item.pasted,
      threadId: item.threadId,
      revision: item.revision,
      ...(item.replyToId !== undefined ? { replyToId: item.replyToId } : {}),
      ...(item.mentionIds !== undefined ? { mentionIds: item.mentionIds, mentionAt: item.mentionAt, picks: item.picks } : {}),
      ...(item.questionId !== undefined ? { questionId: item.questionId } : {}),
      attachments: item.attachments.filter(isAttachment),
      ...(item.at !== undefined ? { at: item.at } : {}),
    });
  }
  return holds;
}

/** A picture among the chips counts before its file has reached the PC. */
export const carriesPicture = (requestText: string, attachments?: readonly Attachment[]): boolean =>
  requestText.includes("<attached-image ") || Boolean(attachments?.some((chip) =>
    chip.kind === "image" || (chip.kind === "file" && chip.preview) ||
    (chip.kind === "upload" && (chip.picture === "image" || (chip.shrink && chip.picture !== "file"))),
  ));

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
  if (!next || carriesPicture(next.requestText, next.attachments)) return undefined;
  if (setRoomHolds(store, id, rest)) return next;
}

export const setRoomHolds = (store: Store, id: string, holds: readonly PersistedRoomHold[]): boolean => changeRoomHolds(store, id, () => holds);

export function changeRoomHolds(store: Store, id: string, change: (stored: PersistedRoomHold[]) => readonly PersistedRoomHold[]): boolean {
  return Boolean(store) && changeStored(store, ROOM_HOLDS_KEY, (all) => {
    const holds = change(holdsIn(all, id));
    for (const hold of holds) endedHolds.delete(hold.sendId);
    put(all, id, list(holds));
  });
}

function storeReplyDraft(threadId: string, messageId: string | undefined): void {
  saveEntry(getStore(), REPLY_DRAFTS_KEY, threadId, messageId);
}

export function rememberReplyDraft(threadId: string, messageId: string): void {
  replyDrafts.set(threadId, messageId);
  storeReplyDraft(threadId, messageId);
}

export function replyDraft(threadId: string): string | undefined {
  if (!replyDrafts.has(threadId)) {
    met.delete(REPLY_DRAFTS_KEY + threadId);
    const stored = z.string().optional().safeParse(draftEntry(getStore(), REPLY_DRAFTS_KEY, threadId));
    replyDrafts.set(threadId, stored.success ? stored.data : undefined);
  }
  return replyDrafts.get(threadId);
}

export function clearReplyDraft(threadId: string): void {
  replyDrafts.set(threadId, undefined);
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
      if (!listeners.size) {
        replyRestoreListeners.delete(threadId);
        if (met.get(REPLY_DRAFTS_KEY + threadId) === "") replyDrafts.delete(threadId);
      }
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

/** A sent message or a waiting line being corrected. `sending`, `untouched` and `cursor` are never stored, and of `pastes` only the marks. */
export interface EditDraft {
  /** Its place in storage: the message's id, or one of its own when another window's words stand there. */
  key: string;
  /** Of a waiting line its queue id. */
  id: string;
  /** A waiting line sent at once into the running reply lands without its queue id. */
  sendId?: string;
  threadId: string;
  /** A newer version of the message has the same one. */
  parentId?: string | null;
  /** The message as it was opened. Its pasted texts are marked there, a newer version may have others. */
  said: string;
  text: string;
  tags: string[];
  pastes: Pastes;
  /** The text that went out, until words are typed again or the PC refuses it. */
  sent?: string;
  /** The request it is on its way with; `lost` when that may never answer. */
  sending?: { lost?: true };
  untouched?: boolean;
  /** Where typing goes on once the editor is built. Unset, the editor leaves the cursor alone. */
  cursor?: [start: number, end: number];
}
type StoredEdit = Omit<EditDraft, "key" | "pastes"> & { pasted?: PasteSpan[] };
type SentRow = { id: string; role: string; kind?: string; text?: string; parentId?: string | null; queueId?: string; sendId?: string; pasted?: PasteSpan[] };

const openEdits = new Map<string, readonly EditDraft[]>();
const editListeners = new Set<() => void>();
const NO_EDITS: readonly EditDraft[] = [];

function isStoredEdit(value: unknown): value is StoredEdit {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const edit = value as Record<string, unknown>;
  return (
    typeof edit.id === "string" &&
    (edit.sendId === undefined || typeof edit.sendId === "string") &&
    typeof edit.threadId === "string" &&
    (edit.parentId === undefined || edit.parentId === null || typeof edit.parentId === "string") &&
    typeof edit.said === "string" &&
    typeof edit.text === "string" &&
    Array.isArray(edit.tags) && isIdList(edit.tags) &&
    (edit.sent === undefined || typeof edit.sent === "string")
  );
}

function editsIn(threadId: string): readonly EditDraft[] {
  const open = openEdits.get(threadId);
  if (open) return open;
  const all = readStored(getStore(), EDIT_DRAFTS_KEY);
  if (!all) return NO_EDITS;
  const edits = Object.entries(all).flatMap(([key, stored]) => {
    if (!isStoredEdit(stored) || stored.threadId !== threadId) return [];
    const { pasted, ...edit } = stored;
    return [{ ...edit, key, pastes: newPastes(edit.text, savedSpans(pasted)) }];
  });
  for (const { key } of edits) met.set(EDIT_DRAFTS_KEY + key, JSON.stringify(all[key]));
  openEdits.set(threadId, edits);
  return edits;
}

function setEdits(threadId: string, edits: readonly EditDraft[]): void {
  openEdits.set(threadId, edits);
  for (const listener of editListeners) listener();
}

/** Another window's words stand where this correction is stored. This window never clears or replaces what it has not seen. */
function takenOver({ key }: EditDraft): boolean {
  const entry = read(getStore(), EDIT_DRAFTS_KEY)[key];
  return entry !== undefined && JSON.stringify(entry) !== met.get(EDIT_DRAFTS_KEY + key);
}

function storeEdit(edit: EditDraft): void {
  if (takenOver(edit)) edit.key = `${edit.id} ${crypto.randomUUID()}`;
  const { key, id, sendId, threadId, parentId, said, text, tags, pastes, sent } = edit;
  edit.untouched = false;
  saveEntry(getStore(), EDIT_DRAFTS_KEY, key, { id, sendId, threadId, parentId, said, text, tags, pasted: list(pastes.spans), sent });
}

/** Opens a sent message for correction, or gives `open` the cursor. An editor nobody typed in closes when another opens. */
export function startEdit(threadId: string, message: SentRow, open?: EditDraft): EditDraft {
  const said = message.text ?? "";
  const from = open ?? editsIn(threadId).find((edit) => edit.id === message.id) ?? {
    key: message.id, id: message.id, sendId: message.sendId, threadId, parentId: message.parentId, said, untouched: true,
    text: splitAttachedImages(said).display, tags: sentAttachments(said).flatMap((file) => file.tags), pastes: openedPastes(said, message.pasted),
  };
  // a new object: an editor that is open already takes the cursor on it
  const edit: EditDraft = { ...from, cursor: [from.text.length, from.text.length] };
  setEdits(threadId, [...editsIn(threadId).filter((each) => each.key !== edit.key && !each.untouched), edit]);
  return edit;
}

/** Changed in place: the editor shows it already, and drawing the chat again on every key would lag. */
export function typeEdit(edit: EditDraft, text: string, tags: string[]): void {
  Object.assign(edit, { text, tags, sent: undefined });
  storeEdit(edit);
}

export function endEdit(edit: EditDraft): void {
  setEdits(edit.threadId, editsIn(edit.threadId).filter((each) => each.key !== edit.key));
  if (!takenOver(edit)) saveEntry(getStore(), EDIT_DRAFTS_KEY, edit.key, undefined);
}

/** The link was lost: a correction on its way may never hear back, so it can go out again. */
export function releaseEdits(): void {
  for (const edits of openEdits.values()) for (const { sending } of edits) if (sending) sending.lost = true;
}

/** Sends it out and gives back what takes the PC's answer, which is for this request only. Nothing while it is on its way: a second one would fork it twice. */
export function sendEdit(edit: EditDraft, text: string): ((taken: boolean) => void) | undefined {
  const { threadId } = edit;
  if (edit.sending && !edit.sending.lost) return undefined;
  const sending: EditDraft["sending"] = {};
  Object.assign(edit, { sent: text, sending });
  storeEdit(edit);
  return (taken) => {
    const asked = editsIn(threadId).find((each) => each.sending === sending);
    if (!asked) return;
    // a refused correction stays open, and so does one typed in since it went out
    if (taken && asked.sent !== undefined) return endEdit(asked);
    Object.assign(asked, { sent: sending.lost ? asked.sent : undefined, sending: undefined });
    if (!takenOver(asked)) storeEdit(asked);
  };
}

/** The shown row of each correction: its own, or the version that took its place. With neither on screen its words wait. */
function placeEdits(edits: readonly EditDraft[], shown: readonly SentRow[]) {
  const open = new Map<string, EditDraft>();
  const taken: EditDraft[] = [];
  for (const edit of edits) {
    const place = shown.find((row) => row.id === edit.id || row.queueId === edit.id || (edit.sendId !== undefined && row.sendId === edit.sendId)) ??
      shown.find((row) => !edit.untouched && edit.parentId !== undefined && row.parentId === edit.parentId && row.role === "user" && row.kind === "text");
    if (!place) continue;
    if (place.id !== edit.id && edit.sent !== undefined && place.text === edit.sent) taken.push(edit);
    else open.set(place.id, edit);
  }
  return { open, taken };
}
const NO_PLACES = placeEdits(NO_EDITS, []);

const watchEdits = (listener: () => void) => {
  editListeners.add(listener);
  return () => void editListeners.delete(listener);
};

/** The corrections open in a chat, by the row each one shows on. */
export function useEdits(threadId: string, shown: readonly SentRow[]): ReadonlyMap<string, EditDraft> {
  const current = () => editsIn(threadId);
  const edits = useSyncExternalStore(watchEdits, current, current);
  const { open, taken } = useMemo(() => (edits.length ? placeEdits(edits, shown) : NO_PLACES), [edits, shown]);
  useEffect(() => taken.forEach(endEdit), [taken]);
  return open;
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
  const stored = read(boxStore(getStore(), draftId), SEND_IDS_KEY)[draftId];
  if (typeof stored !== "string") return undefined;
  restoredSendIds.set(draftId, stored);
  return stored;
}

/** One-shot retry identity. A second Enter in the same tick must not reuse
 * this sendId with different text (the server 409s that and drops the line). */
export function takeRestoredSendId(draftId: string): string | undefined {
  sentRevisions.set(draftId, draftRevision(draftId));
  const sendId = restoredSendId(draftId);
  if (!sendId) return undefined;
  restoredSendIds.delete(draftId);
  setStoredSendId(getStore(), draftId, undefined);
  return sendId;
}

function setStoredSendId(store: Store, draftId: string, sendId: string | undefined): void {
  saveEntry(boxStore(store, draftId), SEND_IDS_KEY, draftId, sendId);
}

/** The question the words in a box were begun for. */
export interface DraftQuestion {
  id: string;
  /** Only one of these answers it, unless the person picked it. */
  options?: string[];
  picked?: boolean;
  /** The id of the person's own bot that asked: no one else in the group may read the answer. */
  own?: string;
}

/** The own bot's question of a box, also after a visit elsewhere or a restart. */
export const privateQuestion = (draftId: string) => read(getStore(), PRIVATE_KEY)[draftId] as DraftQuestion | undefined;

export function keepPrivateQuestion(draftId: string, question: DraftQuestion | undefined): void {
  if (question || privateQuestion(draftId)) saveEntry(getStore(), PRIVATE_KEY, draftId, question);
}

/** Restores a rejected send into storage and whichever task view is mounted. */
export function restoreComposerDraft(id: string, draft: { text: string; attachments: SetStateAction<Attachment[]> }): void {
  const store = getStore();
  const { text, attachments } = draft;
  if (text && openBoxes.has(id) && !separateBoxes.has(id)) {
    for (const key of [KEY, ATTACHMENTS_KEY]) {
      const entry = read(store, key)[id];
      if (entry !== undefined && JSON.stringify(entry) !== met.get(key + id)) separateBoxes.add(id);
    }
  }
  setDraft(store, id, text);
  setDraftAttachments(store, id, typeof attachments === "function" ? attachments(getDraftAttachments(store, id)) : attachments);
  for (const listener of restoreListeners.get(id) ?? []) listener(draft);
}

/** Never the words: the stored ones can be another window's, and the box that is open holds its own. */
function changeDraftAttachments(id: string, change: (chips: Attachment[]) => Attachment[]): void {
  const store = getStore();
  setDraftAttachments(store, id, change(getDraftAttachments(store, id)));
  for (const listener of restoreListeners.get(id) ?? []) listener({ attachments: change });
}

/** Saved text under `id` for a view that holds drafts for more than its mounted one. */
export function storedDraft(id: string): string {
  return getDraft(getStore(), id);
}

export function botDraftId(botId: string, threadId: string): string {
  return `bot:${botId}:${threadId}`;
}

/** The same box with and without bots in the group. */
export function groupDraftId(group: { id: string; threadId: string }): string {
  return `group:${group.id}:${group.threadId}`;
}

export function forgetBotDrafts({ botId, threadIds }: { botId: string; threadIds: string[] }) {
  const legacy = "bot:" + botId;
  const ids = new Set([legacy, ...threadIds.map(thread => botDraftId(botId, thread))]);
  const threads = new Set(threadIds);
  const keys = [KEY, ATTACHMENTS_KEY, SEND_IDS_KEY, PRIVATE_KEY, FAILED_SENDS_KEY] as const;
  const forget = (name: string) => {
    late.delete(name);
    unsaved.delete(name);
    met.delete(name);
  };
  const drop = (send: FailedComposerSend) => {
    const chips = send.attachments ?? send.sending?.attachments;
    if (chips) chipFiles.drop(chips);
    takeQueuedDraft(send.sendId);
    late.delete("row:" + send.id);
  };
  for (const store of [getStore(), getStore(true)]) {
    if (!store) continue;
    for (const key of keys) changeStored(store, key, all => {
      const owned = Object.keys(all).filter(id => id === legacy || id.startsWith(legacy + ":"));
      for (const id of owned) {
        ids.add(id);
        if (key === FAILED_SENDS_KEY) storedSends(all, id).forEach(drop);
        const chips = all[id];
        if (key === ATTACHMENTS_KEY && Array.isArray(chips)) chipFiles.drop(chips.filter(isAttachment));
        delete all[id];
      }
      return owned.length > 0;
    });
  }
  for (const id of ids) {
    if (id !== legacy) threads.add(id.slice(legacy.length + 1));
    for (const key of keys) forget(key + id);
    for (const map of [draftRevisions, sentRevisions, restoredSendIds, mentionPickIds, draftPastes, separateBoxes, openBoxes]) map.delete(id);
    failedSends.get(id)?.forEach(drop);
    failedSends.delete(id);
    publishFailedSends(id);
    for (const listener of restoreListeners.get(id) ?? []) listener({ text: "", attachments: [] });
  }
  for (const thread of threads) {
    forget(REPLY_DRAFTS_KEY + thread);
    clearReplyDraft(thread);
    for (const edit of editsIn(thread)) forget(EDIT_DRAFTS_KEY + edit.key);
    openEdits.delete(thread);
  }
  changeStored(getStore(), EDIT_DRAFTS_KEY, all => {
    const owned = Object.keys(all).filter(key => isStoredEdit(all[key]) && threads.has(all[key].threadId));
    for (const key of owned) delete all[key];
    return owned.length > 0;
  });
}

type QueuedDraft = DraftRestore & { requestText?: string; pasted?: PasteSpan[]; replyToId?: string };
const queuedDrafts = new Map<string, QueuedDraft>();

/** Keeps a mid-turn send's chips and quote so a Stop can hand them back. */
export function rememberQueuedDraft(sendId: string, draft: QueuedDraft): void {
  queuedDrafts.set(sendId, draft);
  if (queuedDrafts.size > 64) queuedDrafts.delete(queuedDrafts.keys().next().value!);
}

/** `sent` is the line as it waited: words corrected since win, with the files they still name. */
export function takeQueuedDraft(sendId: string | undefined, sent?: { text: string; pasted?: PasteSpan[] }): QueuedDraft | undefined {
  const draft = sendId ? queuedDrafts.get(sendId) : undefined;
  if (sendId) queuedDrafts.delete(sendId);
  if (!draft || !sent || draft.requestText === undefined || draft.requestText === sent.text) return draft;
  const { display: text, tags } = splitAttachedImages(sent.text);
  return {
    ...draft, text, pasted: sent.pasted,
    attachments: draft.attachments.filter((chip) => chip.kind !== "paste" && splitAttachedImages(composeMessage("", [chip])).tags.every((tag) => tags.includes(tag))),
  };
}

export type ReturnedSend = DraftRestore & { pasted?: PasteSpan[]; requestText: string; replyToId?: string; mentionIds?: string[]; mentionAt?: number[]; picks?: MentionPick[] };

export function returnedQueuedDraft(send: { sendId?: string; text: string; pasted?: PasteSpan[]; peerPicks?: MentionPick[] }): ReturnedSend {
  const draft = takeQueuedDraft(send.sendId, send) ?? { text: send.text, pasted: send.pasted, attachments: [] };
  const line = { ...draft, requestText: send.text };
  if (!send.peerPicks) return line;
  const mentionIds = send.peerPicks.map((pick) => pick.id);
  const mentionAt = mentionPositions(send.peerPicks, send.text);
  const placed = placedMentions(draft.text, mentionIds, mentionAt);
  const picks = send.peerPicks.map((pick, i) => ({ ...pick, at: placed[i]!.at }));
  return { ...line, mentionIds, mentionAt, picks };
}

function prependPicks(id: string, text: string, first: string, ids?: readonly string[], positions?: number[], saved?: MentionPick[]) {
  const shift = first.trim() ? first.length + 2 : 0;
  const next = (mentionPickIds.get(id)?.picks ?? []).map((pick) => ({ ...pick, at: pick.at === null ? null : pick.at + shift }));
  const picks = [...(saved ?? placedMentions(first, ids ?? [], positions)), ...next];
  setMentionPicks(id, picks.map((pick) => pick.id), text, picks);
}

/** Puts the first stopped send back in the composer, with its quote, ahead of what is already typed. The rest stay separate Not sent rows, so two sends never go out as one. */
export function returnSendsToComposer(id: string, threadId: string, sends: readonly ReturnedSend[]): void {
  const [first, ...rest] = sends;
  if (!first) return;
  const returned = new Set(first.attachments.map(chip => chip.id));
  const box = openBoxes.get(id);
  const shared = box?.text === first.text && box.attachments.some(chip => returned.has(chip.id));
  const shift = first.text.trim() ? first.text.length + 2 : 0;
  // a returned sendId is cancelled server-side, so the next Send needs a fresh one
  markDraftEdited(id);
  const text = shared ? first.text : [first.text, boxWords(id)].filter((part) => part.trim()).join("\n\n");
  restorePastes(id, first.requestText, first.pasted);
  if (!shared) prependPicks(id, text, first.text, first.mentionIds, first.mentionAt, first.picks);
  restoreComposerDraft(id, {
    text,
    attachments: (chips) => [
      ...first.attachments,
      ...chips.filter(a => !returned.has(a.id)).map((a) => (a.kind === "paste" && a.at !== undefined && !shared ? { ...a, at: a.at + shift } : a)),
    ],
  });
  chipFiles.toBox(first.attachments);
  if (first.replyToId) restoreReplyDraft(threadId, first.replyToId);
  for (const send of rest) {
    rememberFailedComposerSend(id, { sendId: crypto.randomUUID(), text: send.text, requestText: send.requestText, pasted: send.pasted, replyToId: send.replyToId, threadId, mentionIds: send.mentionIds, mentionAt: send.mentionAt, picks: send.picks, ...unsentChips(send.attachments) });
  }
}

/** Once a waiting line is taken back, the words typed in its editor go on in the box. */
export function returnLineEdit(id: string, threadId: string, line: { queueId: string; text: string }): void {
  for (const edit of editsIn(threadId).filter((each) => each.id === line.queueId)) {
    const { text, pastes } = edit;
    endEdit(edit);
    if (!text.trim() || text === splitAttachedImages(line.text).display) continue;
    // the chat's other window hears of it too and can have put them there already
    const there = `\n\n${boxWords(id)}\n\n`.includes(`\n\n${text}\n\n`);
    returnSendsToComposer(id, threadId, [{ text: there ? "" : text, requestText: text, pasted: sentPastes(pastes, text), attachments: [] }]);
  }
}

/** A room send's text left the box at send. Success drops its chips; failure puts the text back ahead of anything typed since. */
export function settleRoomSend(id: string, text: string, chipIds: ReadonlySet<string>, failed: boolean, picks?: readonly string[], sendId?: string, returned: readonly Attachment[] = [], positions?: number[], saved?: MentionPick[]): void {
  if (!failed) return changeDraftAttachments(id, (chips) => chips.filter((chip) => !chipIds.has(chip.id)));
  const typed = boxWords(id);
  const restored = [text, typed].filter((part) => part.trim()).join("\n\n");
  prependPicks(id, restored, text, picks, positions, saved);
  restoreComposerDraft(id, { text: restored, attachments: (chips) => [...returned, ...chips] });
  if (sendId && !typed) setStoredSendId(getStore(), id, sendId);
}

function subscribeToDraftRestores(id: string, listener: DraftRestoreListener): () => void {
  const listeners = restoreListeners.get(id) ?? new Set<DraftRestoreListener>();
  listeners.add(listener);
  restoreListeners.set(id, listeners);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) restoreListeners.delete(id);
  };
}

function publishFailedSends(id: string): void {
  const sends = failedSends.get(id) ?? [];
  for (const listener of failedSendListeners.get(id) ?? []) listener(sends);
}

function isFailedSend(value: unknown): value is FailedComposerSend {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const send = value as Record<string, unknown>;
  return (
    typeof send.id === "string" &&
    typeof send.sendId === "string" &&
    typeof send.text === "string" &&
    typeof send.requestText === "string" &&
    typeof send.threadId === "string" &&
    (send.replyToId === undefined || typeof send.replyToId === "string") &&
    (send.after === undefined || typeof send.after === "boolean") &&
    isIdList(send.mentionIds) &&
    (send.questionId === undefined || typeof send.questionId === "string") &&
    (send.shownQuestion === undefined || typeof send.shownQuestion === "string") &&
    (send.attachments === undefined || (Array.isArray(send.attachments) && send.attachments.every(isAttachment))) &&
    (send.sending === undefined || isUnconfirmedSend(send.sending))
  );
}

/** What a line keeps of its chips once it is Not sent. */
export const unsentChips = (attachments?: Attachment[]) => ({ attachments: attachments?.some((chip) => chip.kind === "upload") ? attachments : undefined, attached: attachments && boxFiles(attachments) });
/** The kept files behind unfinished chips. waiting-files.ts fills this in: the server typechecks drafts without the DOM. */
export const chipFiles = { toBox(_chips: readonly Attachment[]) {}, drop(_chips: readonly Attachment[]) {} };

function isUnconfirmedSend(value: unknown): value is UnconfirmedSend {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const send = value as Record<string, unknown>;
  if (send.attachments !== undefined && !(Array.isArray(send.attachments) && send.attachments.every(isAttachment))) return false;
  if (send.room !== undefined) {
    const room = send.room as UnconfirmedSend["room"];
    return Array.isArray(room?.chipIds) && isIdList(room.chipIds) && isIdList(room.fileIds);
  }
  return typeof send.botId === "string" || typeof send.groupId === "string";
}

/** Lines that have ended, with their draft, until storage has let go of them. Nothing here reads or writes one again. */
const ended = new Map<string, string>();
export const endingSend = (sendId: string) => ended.has(sendId);
/** The window's hold on a line, given up once storage has no line another window could find. line-lock.ts fills this in. */
export const lineEnds = { gone(_sendId: string) {}, keep(_sendId: string) {} };

function storedSends(all: Values, id: string): FailedComposerSend[] {
  const stored = all[id];
  return Array.isArray(stored) ? stored.filter(isFailedSend).filter((send) => !ended.has(send.sending ? send.sendId : send.id)) : [];
}

function changeSends(edit: (all: Values) => boolean | void): boolean {
  const store = getStore();
  return Boolean(store) && changeStored(store, FAILED_SENDS_KEY, edit);
}

function clearEnded(): void {
  const cleared = changeSends((all) => {
    let changed = false;
    for (const id of new Set(ended.values())) {
      const rest = storedSends(all, id);
      if (!Array.isArray(all[id]) || all[id].length === rest.length) continue;
      put(all, id, list(rest));
      changed = true;
    }
    return changed;
  });
  if (!cleared) {
    for (const id of ended.keys()) lineEnds.keep(id);
    return;
  }
  const gone = [...ended.keys()];
  ended.clear();
  for (const sendId of gone) lineEnds.gone(sendId);
}

/** Storage may work again: what it refused goes in, and then the lines that have ended go out. */
export function saveLate(): void {
  const writes = [...late.values()];
  late.clear();
  for (const write of writes) write();
  if (ended.size) clearEnded();
}

/** Changes what storage has, not what this page remembers: another window's rows and waiting sends share the slot. */
function changeStoredSends(id: string, change: (stored: FailedComposerSend[]) => FailedComposerSend[]): boolean {
  return changeSends((all) => put(all, id, list(change(storedSends(all, id)))));
}

export function failedComposerSends(id: string): FailedComposerSend[] {
  const live = failedSends.get(id);
  if (live) return live;
  const sends = storedSends(read(getStore(), FAILED_SENDS_KEY), id).filter((send) => !send.sending);
  if (sends.length > 0) failedSends.set(id, sends);
  return sends;
}

export type UnconfirmedRecord = FailedComposerSend & { sending: UnconfirmedSend };

/** Holds a send from its POST until the PC answers. The page's own error handling covers a live page;
 * this copy is for a page the phone throws away first. */
export function keepUnconfirmedSend(id: string, input: FailedComposerSendInput & { sending: UnconfirmedSend }): boolean {
  ended.delete(input.sendId);
  const chips = input.sending.attachments;
  if (input.sending.unsent && chips?.some((chip) => chip.kind === "paste") && composeMessage(input.text, chips) === input.requestText) input = { ...input, requestText: "" };
  return changeStoredSends(id, (stored) => [
    ...stored.filter((send) => !(send.sending && send.sendId === input.sendId)),
    { ...input, id: `${Date.now().toString(36)}-${++failedSendSequence}` },
  ]);
}

/** The PC answered, or the live page put the send back itself. */
export function confirmUnconfirmedSend(id: string, sendId: string): void {
  ended.set(sendId, id);
  clearEnded();
}

/** Every send a gone page left unanswered, with its draft. */
export const unconfirmedSends = () => unconfirmedIn(read(getStore(), FAILED_SENDS_KEY));

function unconfirmedIn(all: Values): { draftId: string; send: UnconfirmedRecord }[] {
  return Object.keys(all).flatMap((draftId) =>
    storedSends(all, draftId).flatMap((send) => {
      if (!send.requestText && send.sending?.unsent && send.sending.attachments) send = { ...send, requestText: composeMessage(send.text, send.sending.attachments) };
      return send.sending ? [{ draftId, send: { ...send, sending: send.sending } }] : [];
    }),
  );
}

/** Null once the line is gone, undefined while storage cannot tell. */
export function unconfirmedSend(sendId: string, known = false): UnconfirmedRecord | null | undefined {
  const store = getStore();
  const all = store && readStored(store, FAILED_SENDS_KEY, known);
  return all && (unconfirmedIn(all).find(({ send }) => send.sendId === sendId)?.send ?? null);
}

/** The changes no PC has answered yet, by id, oldest first. */
export const waitingChanges = (): Values => read(getStore(), CHANGES_KEY);

/** A tab without locks may find that another one has already made this change. */
export function changeEnded(id: string): boolean {
  const store = getStore();
  const all = store && readStored(store, CHANGES_KEY);
  return Boolean(all && !all[id] && !late.has(CHANGES_KEY + id));
}

/** Keeps a change for the next page; without `change` it is over. */
export const keepWaitingChange = (id: string, change?: object): boolean => saveEntry(getStore(), CHANGES_KEY, id, change);

export function rememberFailedComposerSend(
  id: string,
  input: FailedComposerSendInput,
): FailedComposerSend {
  const failed = { ...input, id: `${Date.now().toString(36)}-${++failedSendSequence}` };
  failedSends.set(id, [...failedComposerSends(id), failed]);
  const save = () => {
    if (!failedSends.get(id)?.includes(failed)) return;
    // Another window can send the next line as soon as this one stops waiting. Replace it in one write.
    if (!changeStoredSends(id, (stored) => [...stored.filter((send) => !send.sending || send.sendId !== input.sendId), failed])) late.set("row:" + failed.id, save);
  };
  save();
  publishFailedSends(id);
  return failed;
}

export const boxInUse = (id: string): boolean => draftRevision(id) !== (sentRevisions.get(id) ?? 0) || Boolean(storedDraft(id)) || getDraftAttachments(getStore(), id).length > 0;

/** Recovers a rejected POST without ever replacing a newer draft. */
export function recoverFailedComposerSend(sent: ComposerSendSnapshot): "restored" | "outbox" {
  // the box may hold something newer, typed here or in another window
  if (sent.after || draftRevision(sent.draftId) !== sent.revision || boxInUse(sent.draftId)) {
    rememberFailedComposerSend(sent.draftId, {
      sendId: sent.sendId,
      pasted: sent.pasted,
      text: sent.text,
      requestText: sent.requestText,
      replyToId: sent.replyToId,
      threadId: sent.threadId,
      after: sent.after,
      mentionIds: sent.mentionIds,
      mentionAt: sent.mentionAt,
      picks: sent.picks,
      questionId: sent.questionId,
      shownQuestion: sent.shownQuestion,
      ...unsentChips(sent.attachments),
    });
    return "outbox";
  }
  // Free its space before saving the same words in the box.
  confirmUnconfirmedSend(sent.draftId, sent.sendId);
  restorePastes(sent.draftId, sent.requestText, sent.pasted);
  setMentionPicks(sent.draftId, sent.mentionIds, sent.text, sent.picks ?? placedMentions(sent.text, sent.mentionIds ?? [], sent.mentionAt));
  markDraftEdited(sent.draftId);
  restoreComposerDraft(sent.draftId, {
    text: sent.text,
    attachments: sent.attachments,
  });
  if (sent.replyToId) restoreReplyDraft(sent.threadId, sent.replyToId);
  chipFiles.toBox(sent.attachments);
  // If the response vanished after server acceptance, the next Send must
  // reuse this identity instead of starting a duplicate turn.
  restoredSendIds.set(sent.draftId, sent.sendId);
  setStoredSendId(getStore(), sent.draftId, sent.sendId);
  return "restored";
}

/** `keepFiles`: Retry sends the line again and takes its files over. */
export function forgetFailedComposerSend(id: string, failedId: string, keepFiles = false): void {
  const gone = failedComposerSends(id).find((failed) => failed.id === failedId);
  const remaining = failedComposerSends(id).filter((failed) => failed.id !== failedId);
  if (remaining.length > 0) failedSends.set(id, remaining);
  else failedSends.delete(id);
  // another window's Retry may have taken the line and its files
  const kept = storedSends(read(getStore(), FAILED_SENDS_KEY), id).some((send) => send.id === failedId);
  if (kept && gone?.attachments && !keepFiles) chipFiles.drop(gone.attachments);
  ended.set(failedId, id);
  clearEnded();
  publishFailedSends(id);
}

/** A failed POST can still have reached the PC, so a row whose send landed in `messages` is dropped, never shown. */
export function useFailedComposerSends(id: string, messages: readonly { role: string; sendId?: string }[] | undefined): FailedComposerSend[] {
  const [sends, setSends] = useState(() => failedComposerSends(id));
  useEffect(() => {
    setSends(failedComposerSends(id));
    const listeners = failedSendListeners.get(id) ?? new Set<(next: FailedComposerSend[]) => void>();
    listeners.add(setSends);
    failedSendListeners.set(id, listeners);
    return () => {
      listeners.delete(setSends);
      if (listeners.size === 0) failedSendListeners.delete(id);
    };
  }, [id]);
  const landed = sends.length && messages?.length
    ? new Set(messages.flatMap((message) => (message.role === "user" && message.sendId ? [message.sendId] : [])))
    : undefined;
  const delivered = landed ? sends.filter((send) => landed.has(send.sendId)) : [];
  const deliveredIds = delivered.map((send) => send.id).join(" ");
  useEffect(() => {
    for (const failedId of deliveredIds ? deliveredIds.split(" ") : []) forgetFailedComposerSend(id, failedId);
  }, [id, deliveredIds]);
  if (delivered.length) return sends.filter((send) => !delivered.includes(send));
  return sends;
}

// Reaching for localStorage is itself a failure point: on an origin with
// storage blocked the getter throws, and `typeof` doesn't shield it.
function getStore(session = false): Store {
  try {
    if (session) return sessionStorage;
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

/** useState for the composer text, persisted under `id` (a bot or room). */
export function useDraft(id: string, legacyId?: string): [string, (next: string, caret?: number) => void] {
  const store = getStore();
  const [text, setText] = useState(() => {
    const current = getDraft(store, id);
    if (current || !legacyId) return current;
    const legacy = getDraft(store, legacyId);
    if (!legacy) return "";
    setDraft(store, id, legacy);
    setDraft(store, legacyId, "");
    return legacy;
  });
  const set = useCallback(
    (next: string, caret?: number) => {
      setText(next);
      setDraft(store, id, next, caret);
    },
    [store, id],
  );
  useLayoutEffect(() => {
    const unsubscribe = subscribeToDraftRestores(id, (draft) => { if (draft.text !== undefined) setText(draft.text); });
    // Close the render-to-effect race: a rejected request may have restored
    // storage after this mount initialized but before its listener attached.
    met.delete(KEY + id);
    const now = getDraft(store, id);
    openBoxes.set(id, { text: now, attachments: [] });
    setText(now);
    return () => {
      openBoxes.delete(id);
      unsubscribe();
    };
  }, [id, store]);
  return [text, set];
}

/** A conversation's complete composer draft. Attachment storage is separate
 * from text so typing does not stringify a large pasted payload per keypress. */
export function useComposerDraft(
  id: string,
  legacyId?: string,
  legacyWins = false,
): [
  string,
  (next: string, caret?: number) => void,
  Attachment[],
  (next: SetStateAction<Attachment[]>) => void,
] {
  const store = getStore();
  useState(() => { if (legacyWins && legacyId && (getDraft(store, legacyId) || getDraftAttachments(store, legacyId).length)) { setDraft(store, id, ""); setDraftAttachments(store, id, []); } });
  const [text, setText] = useDraft(id, legacyId);
  const [attachments, setAttachmentState] = useState(() => {
    const current = getDraftAttachments(store, id);
    if (current.length > 0 || !legacyId) return current;
    const legacy = getDraftAttachments(store, legacyId);
    if (legacy.length === 0) return [];
    setDraftAttachments(store, id, legacy);
    setDraftAttachments(store, legacyId, []);
    return legacy;
  });
  const open = useRef<string | null>(null);
  useLayoutEffect(() => {
    const box = openBoxes.get(id);
    if (box) box.attachments = attachments;
  }, [id, attachments]);
  const setAttachments = useCallback(
    (next: SetStateAction<Attachment[]>) => {
      // the chat was left meanwhile: this box's own chips are old, the draft there now is what changes
      if (typeof next === "function" && open.current !== id) return changeDraftAttachments(id, next);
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
  useEffect(() => {
    open.current = id;
    const unsubscribe = subscribeToDraftRestores(id, ({ text: back, attachments: change }) => {
      // words that come back are stored with this box's own chips: the stored ones can be another window's
      if (back !== undefined && typeof change === "function") setAttachments(change);
      else setAttachmentState(change);
    });
    met.delete(ATTACHMENTS_KEY + id);
    setAttachmentState(getDraftAttachments(store, id));
    return () => {
      open.current = null;
      unsubscribe();
    };
  }, [id, store, setAttachments]);
  return [text, setText, attachments, setAttachments];
}
