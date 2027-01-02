import { pathPlaces, rowKind } from "../shared/path-rows.ts";
import { peerMessagePrompt } from "./chief-of-staff.ts";
import type { Message, Store } from "./store.ts";
import type { MailRead } from "./mail-types.ts";
import { webhookWork } from "./webhook-work.ts";
import type { WakeAdmission } from "./pane-wake.ts";
import { findDelegationReceipt, toldReceipts } from "./delegation-ledger.ts";
import { delegationGist } from "./delegation-context.ts";
import { isSendCancelled, stopReplyRow } from "./steer-queue.ts";

const delegated = rowKind((row: Message) => Boolean(row.comm?.taskId));

export function recentDelegations(store: Pick<Store, "botByThread" | "messagesFor">, botId: string, threadId: string, roster?: ReadonlySet<string>) {
  const tasks = toldReceipts().filter((row) => row.sourceThreadId === threadId && (!roster || roster.has(row.toBotId)) && (row.source?.botId ?? store.botByThread(row.sourceThreadId)?.id) === botId);
  const messages = tasks.length > 1 ? store.messagesFor(threadId) : [];
  const first = new Map<string, number>();
  for (const index of pathPlaces(messages, delegated)) {
    const id = messages[index]!.comm!.taskId!;
    if (!first.has(id)) first.set(id, index);
  }
  return tasks.map(row => {
    const index = first.get(row.id) ?? -1;
    return { row, at: messages[index]?.at ?? row.finishedAt, index };
  }).sort((a, b) => b.at - a.at || b.index - a.index).slice(0, 5).map(({ row }) => ({
    id: row.id.slice(0, 8), peer: row.toBotName,
    status: row.state === "dispatching" ? "running" : row.status === "done" || row.status === "queued" || row.status === "running" ? row.status : "failed",
    gist: delegationGist(row.result),
  }));
}

type MailStore = Pick<Store, "bot" | "botByThread" | "taskByThread" | "groupByThread" | "activePath" | "onActivePath" | "messagesFor" | "patchMessage" | "row" | "mailRow" | "patchRow">;
export interface MailPart { id: string; text: string; upto: number; part?: number }
const replyWakeKeys = new Set<string>();

function wakes(row: Message) {
  const key = row.comm?.mailKey;
  return key && !isSendCancelled(row.id) && (row.comm?.wake || replyWakeKeys.has(key));
}

export function registerReplyWake(row: Message): void {
  if (row.comm?.mailKey) replyWakeKeys.add(row.comm.mailKey);
}

export function unreadMail(store: MailStore, threadId: string, snapshot?: Message[]): Message[] {
  const bot = store.botByThread(threadId);
  const task = bot && store.taskByThread(bot.id, threadId);
  if (task && !task.mailUnread?.length) return [];
  if (task?.mailUnread && !snapshot) {
    const rows = task.mailUnread.flatMap((id) => store.row(threadId, id) ?? []).filter(unread);
    const live = rows.length ? store.onActivePath(threadId, rows.map((row) => row.id)) : undefined;
    return rows.filter((row) => live!.has(row.id));
  }
  const rows = snapshot ?? store.activePath(threadId);
  const byId = new Map(rows.map((row) => [row.id, row]));
  const ids = task?.mailUnread ?? (store.groupByThread(threadId) ? rows.filter((row) => row.comm?.mailKey && row.comm.peer === "reply").map((row) => row.id) : []);
  return ids.flatMap((id) => {
    const row = byId.get(id);
    return row && unread(row) ? [row] : [];
  });
}

/** A chat's replies not read to the end: a bot's chat lists them, a group's are among its rows. */
function openMail(store: MailStore, threadId: string): readonly Message[] {
  const bot = store.botByThread(threadId);
  const task = bot && store.taskByThread(bot.id, threadId);
  return task ? (task.mailUnread ?? []).flatMap((id) => store.row(threadId, id) ?? []) : store.messagesFor(threadId);
}

function unread({ comm, text }: Message): boolean {
  if (!comm?.mailKey || comm.peer !== "reply" || !text || comm.read?.state === "handed") return false;
  return comm.read?.state !== "read" || (comm.read.upto ?? text.length) < text.length;
}

const frame = (store: MailStore, row: Message, text: string) => peerMessagePrompt(
  store.bot(row.comm!.withBotId) ?? { name: row.comm!.withName }, text, "reply",
);
const tokens = (text: string) => Math.max(1, Math.ceil(Buffer.byteLength(text, "utf8") / 3)) + 6;

export function mailForTurn(store: MailStore, threadId: string, paneIds: readonly string[] = [], contextWindow = 128_000, usedTokens = 0, snapshot?: Message[], webhook = false, roster?: ReadonlySet<string>, ownTools = false): MailPart[] {
  const budget = Math.floor(contextWindow * 0.5);
  let left = Math.max(0, budget - Math.floor(budget * 0.35) - usedTokens);
  const parts: MailPart[] = [];
  for (const row of unreadMail(store, threadId, snapshot)) {
    if (roster && !roster.has(row.comm!.withBotId)) continue;
    if (paneIds.includes(row.id) || (row.comm?.wake && webhookWork(row) !== webhook)) continue;
    const offset = row.comm?.read?.upto ?? 0;
    const part = (row.comm?.read?.part ?? 0) + 1;
    const remainder = row.text!.slice(offset);
    const prefix = offset ? `[continued, part ${part}]\n` : "";
    const text = frame(store, row, `${prefix}${remainder}`);
    if (tokens(text) <= left) {
      parts.push({ id: row.id, text, upto: row.text!.length, part });
      left -= tokens(text);
      continue;
    }
    const tail = ownTools ? "\n[Reply continues next turn.]" : `\n[Reply continues next turn; check_delegation ${row.comm!.taskId}]`;
    let low = 0;
    let cap = remainder.length;
    while (low < cap) {
      const middle = Math.ceil((low + cap) / 2);
      if (tokens(frame(store, row, `${prefix}${remainder.slice(0, middle)}${tail}`)) <= left) low = middle;
      else cap = middle - 1;
    }
    if (cap <= 0) break;
    let cut = remainder.lastIndexOf("\n", cap - 1) + 1;
    if (!cut) cut = remainder.lastIndexOf(" ", cap - 1) + 1;
    if (!cut) cut = cap;
    parts.push({ id: row.id, text: frame(store, row, `${prefix}${remainder.slice(0, cut)}${tail}`), upto: offset + cut, part });
    break;
  }
  return parts;
}

export function markMailRead(store: MailStore, threadId: string, parts: readonly Pick<MailPart, "id" | "upto" | "part">[], turnId: string, via: "fold" | "steer" = "fold"): void {
  for (const part of parts) {
    const row = store.row(threadId, part.id);
    if (!row?.comm?.mailKey || row.comm.peer !== "reply") continue;
    const read = row.comm.read;
    if (read?.state === "read" && (read.upto ?? row.text?.length ?? 0) >= part.upto) continue;
    replyWakeKeys.delete(row.comm.mailKey);
    // A tool may already have fetched the tail, which still needs a clean turn end.
    const next: MailRead = read?.state === "handed" && read.turnId === turnId && read.requestId && (read.handedUpto ?? 0) > part.upto
      ? { ...read, via: "tool", upto: part.upto, part: part.part }
      : { state: "read", via, turnId, upto: part.upto, part: part.part, at: Date.now() };
    store.patchRow(threadId, row.id, { comm: { ...row.comm, read: next } });
  }
}

export function markPaneMailRead(store: MailStore, threadId: string, ids: readonly string[], turnId: string, via: "fold" | "steer"): void {
  markMailRead(store, threadId, ids.flatMap((id) => store.row(threadId, id) ?? []).map((row) => ({ id: row.id, upto: row.text?.length ?? 0 })), turnId, via);
}

export function handFoldedMail(store: MailStore, threadId: string, parts: MailPart[], paneIds: string[], turnId: string) {
  const held = new Map<string, MailRead | undefined>();
  const hand = (id: string, upto?: number) => {
    const row = store.row(threadId, id);
    if (!row?.comm?.mailKey || row.comm.peer !== "reply") return;
    const read = row.comm.read;
    const handedUpto = upto ?? row.text?.length ?? 0;
    if (read?.state === "handed" || read && (read.upto ?? handedUpto) >= handedUpto) return;
    held.set(id, read);
    store.patchRow(threadId, id, { comm: { ...row.comm, read: { state: "handed", via: "fold", turnId, upto: read?.upto, part: read?.part, handedUpto, at: Date.now() } } });
  };
  for (const part of parts) hand(part.id, part.upto);
  for (const id of paneIds) hand(id);
  return (accepted: boolean) => {
    if (accepted) {
      markMailRead(store, threadId, parts, turnId);
      markPaneMailRead(store, threadId, paneIds, turnId, "fold");
    } else {
      for (const [id, previous] of held) {
        const row = store.row(threadId, id);
        const read = row?.comm?.read;
        if (read?.state === "handed" && read.turnId === turnId && read.via === "fold") {
          store.patchRow(threadId, id, { comm: { ...row!.comm!, read: previous } });
        }
      }
    }
  };
}

export function handMail(store: MailStore, threadId: string, taskId: string, turnId: string, requestId: string, handedUpto?: number): void {
  for (const row of unreadMail(store, threadId)) {
    if (row.comm!.taskId !== taskId) continue;
    store.patchMessage(threadId, row.id, { comm: { ...row.comm!, read: { state: "handed", via: "tool", turnId, requestId, upto: row.comm!.read?.upto, part: row.comm!.read?.part, handedUpto, at: Date.now() } } });
  }
}

export function toolMailResult(store: MailStore, threadId: string, taskId: string, result: string | undefined, turn?: { turnId: string; requestId: string }): string | undefined {
  const isReply = (row: Message) => row.comm?.taskId === taskId && row.comm.peer === "reply";
  const row = openMail(store, threadId).find(isReply) ?? store.mailRow(threadId, `${taskId}:reply:${threadId}`);
  if (!row || !isReply(row)) return result;
  const full = row.text ?? result ?? "";
  const read = row.comm?.read;
  if (read?.state === "handed" && (!turn || read.turnId !== turn.turnId)
    || read?.state === "read" && (read.upto ?? full.length) >= full.length) return "already in your context";
  const offset = read?.state === "handed" ? read.handedUpto ?? full.length : read?.upto ?? 0;
  if (offset >= full.length) return "already in your context";
  const text = full.slice(offset, offset + 16_000);
  if (turn) {
    if (read?.state === "handed") store.patchMessage(threadId, row.id, { comm: { ...row.comm!, read: { ...read, requestId: turn.requestId, handedUpto: offset + text.length, at: Date.now() } } });
    else handMail(store, threadId, taskId, turn.turnId, turn.requestId, offset + text.length);
  }
  return offset + text.length < full.length ? `${text}\n\n[Reply continues; check_delegation ${taskId}]` : text;
}

export function settleMail(store: MailStore, threadId: string, turnId: string, ok: boolean, stopReason?: string): boolean {
  let reverted = false;
  for (const row of openMail(store, threadId)) {
    const read = row.comm?.read;
    if (read?.state !== "handed" || read.turnId !== turnId) continue;
    const clean = ok && stopReason !== "cancelled" && stopReason !== "interrupted";
    if (clean && row.comm?.mailKey) replyWakeKeys.delete(row.comm.mailKey);
    const next: MailRead | undefined = clean ? { ...read, state: "read", upto: read.handedUpto ?? row.text?.length, at: Date.now() }
      : read.upto ? { ...read, state: "read" } : undefined;
    store.patchMessage(threadId, row.id, { comm: { ...row.comm!, read: next } });
    reverted ||= !clean && Boolean(wakes(row));
  }
  return reverted;
}

export function mailReplayText(row: Message, offset = 0, upto?: number): string | null | undefined {
  if (row.role === "user" && row.from && row.comm?.withBotId) return peerMessagePrompt(row.from, row.text ?? "", "ask");
  if (!row.comm?.mailKey || row.comm.peer !== "reply") return undefined;
  if (row.comm.read?.state !== "read" && upto === undefined) return null;
  const text = row.text?.slice(offset, upto ?? row.comm.read?.upto) ?? "";
  return text ? peerMessagePrompt({ name: row.comm.withName }, text, "reply") : null;
}

export function stopReplyWakes(store: MailStore, threadId: string): void {
  const failures: unknown[] = [];
  for (const row of openMail(store, threadId)) {
    const comm = row.comm;
    if (comm?.peer !== "reply" || !comm.mailKey) continue;
    replyWakeKeys.delete(comm.mailKey);
    if (comm.wake && comm.read?.state !== "read") {
      stopReplyRow(row.id, () => store.patchMessage(threadId, row.id, { comm: { ...comm, wake: undefined } }), failures);
    }
  }
  if (failures.length) throw failures[0];
}

export function hasUnreadReplyWake(store: MailStore, threadId: string): boolean {
  return unreadMail(store, threadId).some(wakes);
}

/** Coalesced replies start one wake, for the request of the newest one. */
export function admitPaneWake(store: MailStore, threadId: string): WakeAdmission {
  const row = unreadMail(store, threadId).findLast(wakes);
  if (!row) return { rootId: null };
  const rootId = (row.comm!.taskId && findDelegationReceipt(row.comm!.taskId)?.root) || null;
  return { reply: true, rootId, ...(webhookWork(row) && { webhook: true }) };
}
