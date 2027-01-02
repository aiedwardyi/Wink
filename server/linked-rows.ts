// The rows a linked-file request checks: only a row with link syntax can link a file, and the 237k-row Wink chat has 521 (loading all of it took 952 ms and kept 146 MB).
import { webhookWork } from "../shared/open-question.ts";
import { appMakerPick } from "../shared/app-maker.ts";
import { coldLinkRows } from "./cold-thread.ts";
import type { LinkedMessage } from "./linked-files.ts";
import { keepLinkPositions, LINK_MARKS, linkRows, messageDatabase, storedHead, unfilledRows } from "./message-db.ts";
import type { Message, Store } from "./store.ts";

/** Link-row text kept across chats; a chat with more is read again on each request instead. */
const MEMO_CHARS = 4_000_000;

/** Matches the link markers kept by linkRows. */
export function linkish(text: string): boolean {
  const lower = text.toLowerCase();
  return LINK_MARKS.some((mark) => lower.includes(mark));
}

const linked = (message: Message): LinkedMessage => ({ id: message.id, at: message.at, replyTurnId: message.replyTurnId, role: message.role, text: message.text, fromBotId: message.from?.botId, author: message.author, webhook: webhookWork(message) || undefined });

function* fromThread(messages: readonly Message[]): Iterable<LinkedMessage> {
  for (const message of messages) yield linked(message);
}

type Kept = { rows: LinkedMessage[]; chars: number };

/** Messages that may link a file: stored link rows, kept and updated as rows arrive; one read answers every file in the chat. */
export function linkedRows(store: Pick<Store, "messagesFor" | "onChange" | "group" | "loaded" | "botByThread">, live: (threadId: string) => string | undefined = () => undefined) {
  const memo = new Map<string, Kept>();
  let total = 0;
  const drop = (threadId: string) => {
    total -= memo.get(threadId)?.chars ?? 0;
    memo.delete(threadId);
  };
  const fit = () => {
    while (total > MEMO_CHARS && memo.size) drop(memo.keys().next().value!);
  };
  store.onChange((change) => {
    if (change.type === "message" || change.type === "message.patch") {
      const kept = memo.get(change.threadId);
      if (!kept) return;
      const at = kept.rows.findIndex((row) => row.id === change.message.id);
      const text = change.message.text ?? "";
      const keep = linkish(text);
      // a patch that adds a link mid-thread would sit out of order; read the chat again instead
      if (at < 0 && keep && change.type === "message.patch") return drop(change.threadId);
      const before = at < 0 ? 0 : (kept.rows[at]!.text ?? "").length;
      if (at >= 0 && keep) kept.rows[at] = linked(change.message);
      else if (at >= 0) kept.rows.splice(at, 1);
      else if (keep) kept.rows.push(linked(change.message));
      const delta = (keep ? text.length : 0) - before;
      kept.chars += delta;
      total += delta;
      fit();
    } else if (change.type === "group") {
      // room imports write their rows outside the store and announce only the room
      const room = store.group(change.groupId);
      if (room) drop(room.threadId);
    } else if ("threadId" in change && change.type !== "task.packet") drop(change.threadId);
  });
  const keep = (threadId: string, found: ReturnType<typeof linkRows>) => {
    const rows = found.map((row) => ({ id: row.id, at: row.at, replyTurnId: row.replyTurnId ?? undefined, role: row.role, text: row.text, fromBotId: row.fromBotId ?? undefined, author: row.author, webhook: row.webhook }));
    const chars = rows.reduce((sum, row) => sum + row.text.length, 0);
    if (chars > MEMO_CHARS) return rows;
    memo.set(threadId, { rows, chars });
    total += chars;
    fit();
    return rows;
  };
  const read = (threadId: string, _target: string): Iterable<LinkedMessage> => {
    const hit = memo.get(threadId);
    if (hit) return hit.rows;
    // no stored rows: the store imports a legacy file on read
    if (storedHead(threadId) === undefined) return fromThread(store.messagesFor(threadId));
    return keep(threadId, linkRows(threadId));
  };
  const prepare = (threadId: string) => {
    if (memo.has(threadId) || !unfilledRows(messageDatabase(), "lookup_rows")) return;
    return coldLinkRows(threadId).then((positions) => keepLinkPositions(threadId, positions));
  };
  // A running turn's page can stand in no saved line yet; its chat is in memory. A group's line needs its sender.
  const running = (threadId: string, target: string): LinkedMessage[] => {
    const rows = /\.html?$/i.test(target) && store.loaded(threadId) && store.botByThread(threadId) ? store.messagesFor(threadId) : [];
    const pick = appMakerPick(rows);
    return pick ? [{ id: threadId, role: "bot", text: live(threadId) }, ...rows.slice(rows.indexOf(pick)).flatMap((row) => row.tool?.ok && row.tool.name === "Write" ? [{ ...linked(row), wrote: row.tool.writes }] : [])] : [];
  };
  return Object.assign((threadId: string, target: string) => [...read(threadId, target), ...running(threadId, target)], { prepare });
}
