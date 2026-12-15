// A shared bot group's runtime: what the answering bot is told about who
// asked, and the one room entry each finished turn leaves for every viewer.
import { rootForStart } from "../comms-root.ts";
import { lineWords } from "../replies.ts";
import type { Message, Store } from "../store.ts";
import { askById, askRequests, roomAsks, settleAsk, type HostedGroup, type RoomAsk } from "./asks.ts";
import { appendRoomEntry, committedRoomText, roomBotReplies, roomEntry, roomPeople } from "./db.ts";
import { broadcastDoorEntry } from "./door-streams.ts";
import { alertHostMention } from "./send.ts";
import { teamBots } from "./team-bots.ts";
import { roomTurnRoot } from "./turn-root.ts";

export function hostedTurnRoot(roomId: string, entryId: string): string | undefined {
  const entry = roomEntry(roomId, entryId);
  return entry ? roomTurnRoot(entry, (id) => roomEntry(roomId, id)) : undefined;
}

/** One bot-turn budget per person's line, shared by every bot that answers it. A bot's line with no person behind it gets none. */
export function askRoot(store: Pick<Store, "messagesFor">, ask: RoomAsk): string | undefined {
  const line = hostedTurnRoot(ask.roomId, ask.entryId);
  const author = line ? roomEntry(ask.roomId, line)?.author : undefined;
  if (!line || !author || author.kind === "bot") return undefined;
  // the host's own turn names its budget after its chat row
  const row = author.kind === "host" ? store.messagesFor(ask.threadId).find((message) => message.roomEntryId === line) : undefined;
  return rootForStart(ask.threadId, { kind: "human", messageKey: row?.sendId ?? row?.id ?? line }) ?? undefined;
}

/** One answer can take along several queued requests. Its line names them, but a read-only one names none, so each request's own ask says it too. */
export function hostedBotAnswered(roomId: string, rootId: string, botId: string): boolean {
  const root = roomEntry(roomId, rootId);
  const asksRoot = (entryId: string) => hostedTurnRoot(roomId, entryId) === rootId;
  return roomBotReplies(roomId, botId, root?.seq ?? 0).some((reply) =>
    (!reply.askId || reply.files?.length || askById(reply.askId)?.state === "done") &&
    (roomTurnRoot(reply, (id) => roomEntry(roomId, id)) === rootId || reply.requestIds?.some(asksRoot))) ||
    roomAsks(roomId, ["done"]).some((ask) => ask.botId === botId && ask.at >= (root?.at ?? 0) && asksRoot(ask.entryId));
}

/** The turn's last line to the bot: the teammates and words it answers, in order, so a delayed turn never answers the host's task instead. */
export function askNote(askId: string | undefined, botName: string, riders: readonly RoomAsk[] = []): string {
  const ask = askId ? askById(askId) : null;
  const asked = (ask ? [ask, ...riders] : []).flatMap((row) => roomEntry(row.roomId, row.entryId) ?? []);
  if (!asked.length) return `(Reply to the conversation above as ${JSON.stringify(botName)}.)`;
  const lines = asked.map((entry) => `${JSON.stringify(entry.author.name)} asked you: ${JSON.stringify(lineWords(entry, entry.text, true))}`).join(". Then ");
  return `(${lines}. Reply to them as ${JSON.stringify(botName)}.)`;
}

/** A teammate's ask as a lane may hand it off: who asked, in their own words. */
export function laneAsk(askId: string): { asker: string; ask: string } | null {
  const ask = askById(askId);
  const entry = ask && roomEntry(ask.roomId, ask.entryId);
  return entry ? { asker: entry.author.name, ask: lineWords(entry, entry.text, true) } : null;
}

/** `refusal` is what the bot says when someone read-only asks it to do more than read. */
export const collabLine = (refusal: string) =>
  `Any member's request here is collab work for this team: help them as you would your owner. Someone read-only may ask you to read, explain and answer, but not to change files, run commands, use connected apps or ask other bots; instead of trying, tell them plainly: "${refusal}"`;

export const SHARED_ANSWER_LINE =
  "When people ask you the same question, answer them together once. If you already answered it here, point them to your answer above in one short reply and add only what's new. Answer different questions normally.";

export const COLLAB_LINE = `${collabLine("The host has to turn this on for you.")} ${SHARED_ANSWER_LINE}`;

/** Every group turn's last line: a reply in a group reads like a chat message, not a report. */
export const GROUP_REPLY_LINE =
  "(Answer like a chat message in a group: lead with the answer or result, keep it to a few short lines, no headings or long lists unless someone asks for detail, and don't repeat what another bot already said. Code, file paths and a full output someone asked for, like a draft or a plan, stay complete.)";

export const REACH_LINE = "Each is on its owner's PC; only @ here reaches it.";

export function teammatesLine(group: { hosted?: { roomId: string } }): string {
  if (!group.hosted) return "";
  try {
    const people = roomPeople(group.hosted.roomId);
    const names = people.map((person) => (person.works ? person.name : `${person.name} (read-only)`));
    const line = names.length ? `Teammates in this room: ${names.join(", ")}. ${COLLAB_LINE}` : "";
    const bots = teamBots(group.hosted.roomId).flatMap((bot) => {
      const owner = people.find((person) => person.id === bot.owner);
      return owner ? [`${JSON.stringify(bot.name)} (${JSON.stringify(owner.name)})`] : [];
    });
    return [line, bots.length && `Team bots (owner): ${bots.join(", ")}. ${REACH_LINE} @ one only to hand it real work, never just to thank or confirm; it answers here. When the job is done, say so and tag no bot. Unlisted @names reach no one.`].filter(Boolean).join("\n");
  } catch {
    return "";
  }
}

// a row already linked is a room line of its own, like an ask's "Cancelled."
const shown = (message: Message, botId: string) =>
  message.role === "bot" && message.kind === "text" && message.from?.botId === botId && !message.summarized && !message.queued && !message.quick && !message.comm && !message.roomEntryId && Boolean(message.text?.trim());

/** Prefer the text answer. Only a settled picture-only turn hands off through a picture. */
export function askAnswer(askId: string): string | undefined {
  const ask = askById(askId);
  const asked = ask && roomEntry(ask.roomId, ask.entryId);
  if (!asked || (ask.state !== "done" && ask.state !== "failed")) return undefined;
  const replies = roomBotReplies(ask.roomId, ask.botId, asked.seq).filter((reply) => reply.askId === askId && reply.requestIds);
  return (replies.find((reply) => !reply.files?.length) ?? (ask.state === "done" ? replies.at(-1) : undefined))?.id;
}

/** A settled turn's shown words as one bot entry. Its thread row is linked by `roomEntryId`, never copied. A chained hop without `follows` names no request. */
export function publishTurnAnswer(store: Pick<Store, "messagesFor" | "patchMessage">, group: HostedGroup, threadId: string, bot: { id: string; name: string }, since: number, askId?: string, turnRootId?: string, follows?: string, readOnly = false): boolean {
  if (threadId !== group.threadId) return false;
  const turn = store.messagesFor(threadId).slice(since);
  const rows = turn.filter((message) => shown(message, bot.id));
  const text = committedRoomText("bot", rows.map((row) => row.text).join("\n\n"));
  const pictured = turn.some((message) => message.kind === "screen" && message.from?.botId === bot.id && message.roomEntryId);
  const ask = askId ? askById(askId) : null;
  if (askId && ask?.state !== "running") return false;
  if (!text) {
    if (ask) settleAsk(ask.id, pictured);
    return pictured;
  }
  const end = rows.at(-1)!.askEnd;
  const entry = appendRoomEntry(group.hosted.roomId, {
    author: { kind: "bot", id: bot.id, name: bot.name },
    text,
    ...(ask ? { replyToId: ask.entryId, askId: ask.id, grant: "work" as const, clean: ask.clean } : { turnRootId }),
    requestIds: readOnly ? [] : ask ? askRequests(ask) : turnRootId && follows ? [follows] : undefined,
    ...(end ? { askEnd: end } : {}),
  });
  if (ask) settleAsk(ask.id, true);
  broadcastDoorEntry(group.hosted.roomId, entry);
  store.patchMessage(threadId, rows.at(-1)!.id, { roomEntryId: entry.id });
  alertHostMention(group, entry);
  return true;
}
