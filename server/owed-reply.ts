import { z } from "zod";

import { writeChatError } from "./chat-error.ts";
import { hasTable, makeTable } from "./lazy-table.ts";
import { messageDatabase } from "./message-db.ts";
import { lineDigest, owedLines } from "./owed-lines.ts";
import { plainQuestion } from "./quick-route.ts";
import { linkedAnswerText } from "./replies.ts";
import type { StartedTurn } from "./send-receipt.ts";
import { isSendCancelled, markSendCancelled, waitingSends } from "./steer-queue.ts";
import type { Message, Store } from "./store.ts";
import type { TerminalBridgeAccess } from "./terminal-snapshot.ts";

const receipt = z.object({
  threadId: z.string(),
  botId: z.string(),
  lineId: z.string(),
  groupId: z.string().nullable(),
  digest: z.string(),
  afterId: z.string().nullable(),
});
type Owed = z.infer<typeof receipt> & { sending?: boolean; turnId?: string };

export type AnswerStart = (botId: string, prompt: string, opts: {
  threadId: string;
  groupId?: string;
  excludeMessageIds: string[];
  cardContinuation: true;
  webReader: true;
  rootStart: { kind: "inherit-thread" };
  onDispatchError: () => void;
  answerPending: () => boolean;
}) => Promise<StartedTurn | void>;

type ReplyStore = Pick<Store, "bot" | "taskByThread" | "appendMessage"> & Partial<Pick<Store, "activePath" | "group" | "groupTaskByThread" | "row" | "botsFile" | "groupsFile">>;
const waiting = new Map<string, Owed>();
const head = "Reply only. The work may already be done. Do not act, use tools or repeat work. Answer each unanswered line below briefly in your own words, in the person's language. No tags.";

export function oweReply(botId: string, threadId: string, message: Message, groupId?: string, afterId?: string): void {
  const lineId = message.id;
  if (waiting.has(lineId)) return;
  const digest = lineDigest(message.text ?? "");
  waiting.set(lineId, { threadId, botId, lineId, digest, afterId: afterId ?? null, groupId: groupId ?? null });
  try {
    const db = makeTable(messageDatabase(), "owed_replies", "lineId TEXT PRIMARY KEY, threadId TEXT, botId TEXT, groupId TEXT, digest TEXT, afterId TEXT");
    db.prepare("INSERT OR IGNORE INTO owed_replies VALUES (?, ?, ?, ?, ?, ?)").run(lineId, threadId, botId, groupId ?? null, digest, afterId ?? null);
  } catch (error) {
    console.warn("could not save an unanswered line", error);
  }
}

export function recoverOwedReplies(): void {
  const db = messageDatabase();
  if (!hasTable(db, "owed_replies")) return;
  for (const row of db.prepare("SELECT * FROM owed_replies ORDER BY rowid").all()) {
    const parsed = receipt.safeParse(row);
    if (parsed.success && !isSendCancelled(parsed.data.lineId) && !waiting.has(parsed.data.lineId)) waiting.set(parsed.data.lineId, parsed.data);
  }
}

function forget(lines: Owed[]): void {
  const ids = lines.filter(line => waiting.get(line.lineId) === line).map(line => line.lineId);
  if (!ids.length) return;
  try {
    const db = messageDatabase();
    if (hasTable(db, "owed_replies")) db.prepare("DELETE FROM owed_replies WHERE lineId IN (SELECT value FROM json_each(?))").run(JSON.stringify(ids));
  } catch (error) {
    console.warn("could not clear an unanswered line", error);
    for (const id of ids) markSendCancelled(id);
  } finally {
    for (const id of ids) waiting.delete(id);
  }
}

export function cancelOwedReplies(botId?: string, threadId?: string): void {
  forget([...waiting.values()].filter(line => (!botId || line.botId === botId) && (!threadId || line.threadId === threadId)));
}

export function waitingForAnswer(threadId: string, botId: string): string[] {
  return [...waiting.values()].filter(line => line.threadId === threadId && line.botId === botId).map(line => line.lineId);
}

const nudge = (text: string) => /^[?？]+$/u.test(text.trim());

export function answering(threadId: string, question?: string, botId?: string): boolean {
  let digest: string | undefined;
  for (const line of waiting.values()) {
    if (!line.sending || line.threadId !== threadId || (botId && botId !== line.botId)) continue;
    if (question === undefined) return true;
    digest ??= lineDigest(question);
    if (line.digest === digest) return true;
  }
  return digest !== undefined && question !== undefined && (nudge(question) || plainQuestion(question));
}

export function bindOwedReply(threadId: string, turnId?: string): void {
  for (const line of waiting.values()) if (!line.groupId && line.sending && line.threadId === threadId) line.turnId ??= turnId;
}

export function finishOwedReply(threadId: string, turnId?: string): void {
  if (waiting.size) forget([...waiting.values()].filter(line => !line.groupId && line.sending && line.threadId === threadId && line.turnId === turnId));
}

export function isOwedReply(prompt?: string): boolean {
  return Boolean(prompt?.startsWith(head + "\n"));
}

function prepareAnswer(store: ReplyStore, batch: Owed[], joined?: Message) {
  if (!batch.length || !store.activePath) return;
  const { threadId, botId, groupId } = batch[0]!;
  const pathFor = store.activePath.bind(store, threadId);
  const path = pathFor();
  const inputs = batch.map(line => ({ id: line.lineId, taken: true, digest: line.digest, afterId: line.afterId }));
  const remaining = (rows: Message[]) => new Set(owedLines(rows, [{ botId, inputs }]).map(line => line.id));
  const ids = remaining(path);
  const lines = path.filter(row => ids.has(row.id));
  forget(batch.filter(line => !ids.has(line.lineId)));
  if (!lines.length) return;
  const words = lines.map(row => row.answersCard ? linkedAnswerText(path, path.length, row.answersCard, row.text!, id => store.row?.(threadId, id)) : row.text!);
  if (joined?.text && !lines.some(line => line.text === joined.text)) {
    if (!nudge(joined.text)) return;
    oweReply(botId, threadId, joined);
    const line = waiting.get(joined.id)!;
    batch.push(line);
    inputs.push({ id: line.lineId, taken: true, digest: line.digest, afterId: line.afterId });
    ids.add(joined.id);
    lines.push(joined);
    words.push(joined.text);
  }
  const selected = batch.filter(line => ids.has(line.lineId));
  for (const line of selected) line.sending = true;
  let changed = false;
  const done = () => { if (!changed) forget(selected); };
  const answerPending = () => {
    if (changed || !selected.every(line => waiting.get(line.lineId) === line)) return false;
    const open = remaining(pathFor());
    if (lines.every(line => open.has(line.id))) return true;
    changed = true;
    forget(selected.filter(line => !open.has(line.lineId)));
    for (const line of selected) line.sending = false;
    return false;
  };
  const opts: Parameters<AnswerStart>[2] = {
    threadId, ...(groupId && { groupId }), excludeMessageIds: lines.map(row => row.id),
    cardContinuation: true, webReader: true, rootStart: { kind: "inherit-thread" }, onDispatchError: done, answerPending,
  };
  return { prompt: head + "\n" + JSON.stringify(words), opts, done };
}

const privateBatch = (botId: string, threadId: string) => [...waiting.values()].filter(line => !line.groupId && line.threadId === threadId && line.botId === botId && !line.sending);

// A new turn's ordinary reply would otherwise close the older line too.
export function answerBeforeQueue(botId: string, threadId: string): boolean {
  const batch = privateBatch(botId, threadId);
  if (!batch.length) return false;
  const next = waitingSends()[threadId]?.[0];
  if (!next || nudge(next.text)) return false;
  const digest = lineDigest(next.text);
  return !batch.some(line => line.digest === digest);
}

export function joinQueuedAnswer(store: ReplyStore, botId: string, threadId: string, message: Message) {
  if (!waiting.size || !message.text || message.answersCard || message.call || message.replyToId || message.pasted?.length) return;
  return prepareAnswer(store, privateBatch(botId, threadId), message);
}

export function drainOwedReplies(store: ReplyStore, start: AnswerStart, busy: (botId: string, threadId: string) => boolean, started: Set<string>, access: TerminalBridgeAccess | null): void {
  for (const { botId, threadId, groupId, sending } of waiting.values()) {
    if (sending || started.has(botId) || busy(botId, threadId)) continue;
    const batch = [...waiting.values()].filter(line => line.threadId === threadId && line.botId === botId && !line.sending);
    const bot = store.bot(botId);
    const room = groupId && store.group?.(groupId);
    if (!bot || (groupId ? !room || !room.memberIds.includes(botId) || (room.threadId !== threadId && !store.groupTaskByThread?.(groupId, threadId)) : !store.taskByThread(botId, threadId))) {
      if (store.botsFile === "unreadable" || (groupId && store.groupsFile === "unreadable")) continue;
      forget(batch);
      continue;
    }
    const answer = prepareAnswer(store, batch);
    if (!answer) continue;
    started.add(botId);
    void start(botId, answer.prompt, answer.opts).then(result => {
      // A private start returns before dispatch. Keep its receipt until the turn ends.
      if (!groupId && (!result || result.cancelled || result.dispatchFailed)) answer.done();
    }).catch(error => {
      if (!batch.some(line => waiting.get(line.lineId) === line)) return;
      if (error?.code === "BOT_BUSY") {
        for (const line of batch) line.sending = false;
        return;
      }
      answer.done();
      const line = `queued message could not start - ${error instanceof Error ? error.message : String(error)}`;
      if (writeChatError(line, access)) store.appendMessage(threadId, { role: "bot", kind: "activity", tool: { name: `error: ${line}`, ok: false } });
    });
  }
}

export function _resetOwedReplies(): void {
  waiting.clear();
}
