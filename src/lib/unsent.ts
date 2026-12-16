import { z } from "zod";
import type { Attachment } from "./composer-attachments.js";

export const FAILED_SENDS_KEY = "omb-failed-sends";
export const SENDING_PREFIX = FAILED_SENDS_KEY + ":";

export type SavedPictures = { names: string[]; uploaded: boolean; key?: string };
export interface FailedComposerSend {
  returned?: boolean;
  savedPictures?: SavedPictures;
  id: string;
  sendId: string;
  text: string;
  requestText: string;
  replyToId?: string;
  threadId: string;
  after?: boolean;
  /** Group members picked from the @ menu for this line. */
  mentionIds?: string[];
  pasted?: Array<[number, number]>;
  /** Set while the POST waits on the PC: kept, never shown, so a page lost mid-send sends it again on load. */
  sending?: UnconfirmedSend;
}
/** Where an unanswered send goes and the stamps it went with, so sending it again draws it where it was. */
export interface UnconfirmedSend {
  behind?: string | string[] | { botId: string; chatId: string; messageId?: string };
  headerSelection?: import("../../server/contracts.ts").ModelSelection;
  folder?: string | null;
  attachments?: Attachment[];
  waiting?: boolean;
  queued?: boolean;
  pictures?: boolean;
  botId?: string;
  groupId?: string;
  actedAt?: number;
  sendSeq?: number;
  sentAfterId?: string | null;
  waited?: boolean;
}
export type FailedComposerSendInput = Omit<FailedComposerSend, "id">;

export const isIdList = (value: unknown): value is string[] | undefined => value === undefined || (Array.isArray(value) && value.every((each) => typeof each === "string"));

type Values = Record<string, unknown>;
export type Store = Pick<Storage, "getItem" | "setItem"> | undefined;

// Storage is best-effort: a full quota, a locked-down origin, or a garbled
// value must never cost a keystroke — every failure reads as "no drafts".
export function read(store: Store, key: string): Values {
  try {
    const raw = store?.getItem(key);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Values) : {};
  } catch {
    return {};
  }
}

export const isSpans = (value: unknown): value is Array<[number, number]> =>
  Array.isArray(value) && value.every(span => Array.isArray(span) && span.length === 2 && span.every(Number.isInteger));

// Reaching for localStorage is itself a failure point: on an origin with
// storage blocked the getter throws, and `typeof` doesn't shield it.
export function getStore(): Storage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

function isFailedSend(value: unknown): value is FailedComposerSend {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const send = value as Record<string, unknown>;
  return (
    typeof send.id === "string" &&
    typeof send.sendId === "string" &&
    typeof send.text === "string" &&
    typeof send.requestText === "string" &&
    (send.savedPictures === undefined || (!!send.savedPictures && typeof send.savedPictures === "object" &&
      "names" in send.savedPictures && Array.isArray(send.savedPictures.names) && isIdList(send.savedPictures.names))) &&
    typeof send.threadId === "string" &&
    (send.replyToId === undefined || typeof send.replyToId === "string") &&
    (send.after === undefined || typeof send.after === "boolean") &&
    (send.pasted === undefined || isSpans(send.pasted)) &&
    isIdList(send.mentionIds) &&
    (send.sending === undefined || isUnconfirmedSend(send.sending))
  );
}

function isUnconfirmedSend(value: unknown): value is UnconfirmedSend {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const send = value as Record<string, unknown>;
  return typeof send.botId === "string" || typeof send.groupId === "string";
}

function storedSends(all: Values, id: string): FailedComposerSend[] {
  const stored = all[id];
  return Array.isArray(stored) ? stored.filter(isFailedSend) : [];
}

type Row = { draftId: string; position: number; send: FailedComposerSend };
type Posting = FailedComposerSend & { sending: UnconfirmedSend };

// Only a draft that could not be written needs to live in memory. Never
// cache a saved list: another window can change a single row at any time.
const unsaved = new Map<string, Row>();
const listeners = new Map<string, Set<() => void>>();

function changed(id: string) {
  for (const listener of listeners.get(id) ?? []) listener();
}

function onStorage(listener: (event: Event & { key?: string | null }) => void) {
  const events = (globalThis as { window?: EventTarget }).window;
  events?.addEventListener("storage", listener);
  return () => events?.removeEventListener("storage", listener);
}

export function onStoredSends(update: () => void) {
  return onStorage(event => {
    if (!event.key || event.key === FAILED_SENDS_KEY || event.key.startsWith(SENDING_PREFIX)) update();
  });
}

export function onFailedSends(id: string, update: () => void) {
  const local = listeners.get(id) ?? new Set();
  local.add(update);
  listeners.set(id, local);
  const stop = onStoredSends(update);
  return () => {
    local.delete(update);
    if (!local.size) listeners.delete(id);
    stop();
  };
}

function rows() {
  const store = getStore();
  const result = new Map<string, Row>();
  // Older releases stored all chats in one object. Read it without
  // requiring enough free space to rewrite every draft on upgrade.
  const all = read(store, FAILED_SENDS_KEY);
  for (const draftId of Object.keys(all)) {
    for (const send of storedSends(all, draftId)) {
      result.set(send.sending ? send.sendId : send.id, { draftId, send, position: result.size });
    }
  }
  if (store) for (let i = 0; i < store.length; i++) {
    const key = store.key(i);
    if (!key?.startsWith(SENDING_PREFIX)) continue;
    const { draftId, send, position } = read(store, key);
    if (typeof draftId === "string" && typeof position === "number" && isFailedSend(send) && key === SENDING_PREFIX + send.id) {
      result.set(send.id, { draftId, send, position });
    }
  }
  for (const [key, row] of unsaved) result.set(key, row);
  return [...result.values()].sort((a, b) => a.position - b.position || a.send.sendId.localeCompare(b.send.sendId));
}

function save(draftId: string, send: FailedComposerSend): boolean {
  const store = getStore();
  const key = SENDING_PREFIX + send.id;
  const prior = read(store, key);
  const position = typeof prior.position === "number" ? prior.position : performance.timeOrigin + performance.now();
  const row = { draftId, position, send };
  try {
    if (store) {
      store.setItem(key, JSON.stringify(row));
      unsaved.delete(send.id);
      return true;
    }
  } catch { /* Keep a refused draft editable when storage is unavailable. */ }
  if (!send.sending) unsaved.set(send.id, row);
  return false;
}

function remove(draftId: string, id: string, sending: boolean) {
  const store = getStore();
  // If even the smaller replacement was refused, a late completion must
  // leave the saved original alone. Only an explicit dismissal may remove it.
  const fallback = unsaved.get(id)?.draftId === draftId;
  if (fallback && sending) return;
  if (fallback) unsaved.delete(id);
  if (!store) return;
  const key = SENDING_PREFIX + id;
  const row = read(store, key);
  if (row.draftId === draftId && isFailedSend(row.send) && (fallback || !!row.send.sending === sending)) store.removeItem(key);
  const all = read(store, FAILED_SENDS_KEY);
  const old = storedSends(all, draftId);
  const rest = old.filter(send => send.sending ? send.sendId !== id : sending || send.id !== id);
  if (old.length === rest.length) return;
  if (rest.length) all[draftId] = rest;
  else delete all[draftId];
  store.setItem(FAILED_SENDS_KEY, JSON.stringify(all));
}

export function keepUnconfirmedSend(draftId: string, input: FailedComposerSendInput & { sending: UnconfirmedSend }) {
  return save(draftId, { ...input, id: input.sendId });
}

export function confirmUnconfirmedSend(draftId: string, sendId: string) {
  remove(draftId, sendId, true);
}

// The window that posts a line holds its key until the PC answers.
export function holdSend(sendId: string, sending: Promise<unknown>) {
  void navigator.locks?.request(SENDING_PREFIX + sendId, () => sending);
}

// A line that is still here after its window is gone waits to be sent again.
export function adoptSend(sendId: string, adopted: () => void) {
  function adopt() {
    const row = unconfirmedSends().find(row => row.send.sendId === sendId);
    if (row && keepUnconfirmedSend(row.draftId, { ...row.send, sending: { ...row.send.sending, waiting: true } })) adopted();
  }
  if (navigator.locks?.request) void navigator.locks.request(SENDING_PREFIX + sendId, adopt);
  else adopt();
}

export function unconfirmedSends(): { draftId: string; send: Posting }[] {
  return rows().flatMap(({ draftId, send }) => send.sending ? [{ draftId, send: { ...send, sending: send.sending } }] : []);
}

export function failedComposerSends(id: string) {
  return rows().filter(row => row.draftId === id && !row.send.sending).map(row => row.send);
}

// Refusal shrinks the waiting row in place. Stop keeps that same slot
// but gives the next deliberate Send a fresh identity.
export function rememberFailedComposerSend(id: string, input: FailedComposerSendInput, rowId = input.sendId) {
  const failed = { ...input, id: rowId };
  save(id, failed);
  changed(id);
  return failed;
}

export function forgetFailedComposerSend(id: string, failedId: string, forgetPictures?: (key: string) => void) {
  const failed = failedComposerSends(id).find(row => row.id === failedId);
  if (failed?.savedPictures) forgetPictures?.(failed.savedPictures.key ?? failed.sendId);
  remove(id, failedId, false);
  changed(id);
}

const pagePrefix = (botId: string) => "wink.unanswered:/api/t3/screen/" + encodeURIComponent(botId) + "/";
const pageDraft = z.object({
  chatId: z.string(), at: z.number(),
  payload: z.object({
    type: z.string().optional(), commandId: z.string().optional(), threadId: z.string(), messageId: z.string(), text: z.string(),
    attachments: z.array(z.object({ id: z.string(), name: z.string(), sizeBytes: z.number(), mimeType: z.string() })).optional(),
  }),
});

export function pageRows(store: Storage, botId: string, chatId: string) {
  const prefix = pagePrefix(botId);
  const rows = [];
  for (let i = 0; i < store.length; i++) {
    const key = store.key(i);
    if (!key?.startsWith(prefix)) continue;
    const row = pageDraft.safeParse(read(store, key)).data;
    if (row?.chatId === chatId) rows.push({ key, at: row.at, ...row.payload });
  }
  return rows.sort((a, b) => a.at - b.at);
}

// Both editors can send before this window has a page or a connection.
// Record only the commands already outstanding at the time of this Enter.
export function earlierPageCommands(botId: string, chatId: string) {
  const store = getStore();
  if (!store) return;
  const keys = pageRows(store, botId, chatId).filter(row => row.type === "message.dispatch" && row.commandId &&
    row.key === pagePrefix(botId) + encodeURIComponent(row.threadId) + ":" + row.commandId).map(row => row.key);
  return keys.length > 1 ? keys : keys[0];
}

const receipts = new Set<() => void>();
const submitting = new Set<string>();

// A picture already has a message ID while its command ID is still unknown.
// Hold the same lock as the waiting line so another window cannot pass it.
export function holdPageSend(botId: string, chatId: string, messageId: string | undefined, done: Promise<void>) {
  const id = messageId ?? chatId;
  submitting.add(id);
  void navigator.locks?.request("wink-waiting:" + chatId, () => done);
  void done.then(() => {
    submitting.delete(id);
    for (const notify of receipts) notify();
  });
  return { botId, chatId, messageId };
}

export function retirePageCommand(store: Storage, key: string, keepDraft = false) {
  if (keepDraft) {
    // The editor may have no room for a second entry. Shrink the command
    // in its own slot so it can be recovered but cannot run or block a send.
    const row = pageDraft.safeParse(read(store, key)).data;
    if (row?.payload.type !== "message.dispatch") return;
    const { threadId, messageId, text, attachments } = row.payload;
    const payload = { type: "draft", threadId, messageId, text, attachments };
    try { store.setItem(key, JSON.stringify({ at: row.at, chatId: row.chatId, payload })); }
    catch { return; } // Even overwriting is blocked. Keep the original.
  } else store.removeItem(key);
  // A version change reconciled here produces no storage event in this window.
  for (const notify of receipts) notify();
}

export function waitForPageCommands(behind: NonNullable<UnconfirmedSend["behind"]>, resume: () => void) {
  const keys = typeof behind === "string" ? [behind] : behind;
  function pending() {
    const store = getStore();
    if (Array.isArray(keys)) {
      return keys.some(key => pageDraft.safeParse(read(store, key)).data?.payload.type === "message.dispatch");
    }
    // After reopening, the upload may have become a saved command.
    const { botId, chatId, messageId } = keys;
    return submitting.has(messageId ?? chatId) || store && pageRows(store, botId, chatId)
      .some(row => row.type === "message.dispatch" && (!messageId || row.messageId === messageId));
  }
  if (!pending()) return;
  function check(event?: Event & { key?: string | null }) {
    if (event?.key && Array.isArray(keys) && !keys.includes(event.key)) return;
    if (!pending()) resume();
  }
  receipts.add(check);
  const stop = onStorage(check);
  return () => {
    receipts.delete(check);
    stop();
  };
}

export function forgetBotSends(botId: string, drop: (send: FailedComposerSend) => void) {
  const store = getStore();
  if (store) {
    const prefix = pagePrefix(botId);
    const keys = Array.from({ length: store.length }, (_, i) => store.key(i));
    for (const key of keys) if (key?.startsWith(prefix)) retirePageCommand(store, key);
  }
  const legacy = "bot:" + botId;
  for (const { draftId, send } of rows()) {
    if (draftId !== legacy && !draftId.startsWith(legacy + ":")) continue;
    drop(send);
    remove(draftId, send.sending ? send.sendId : send.id, !!send.sending);
    changed(draftId);
  }
}
