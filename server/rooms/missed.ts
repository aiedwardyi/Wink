// What a teammate's PC that was away for a long gap is asked: the requests in it for their own bots.
import { askEndLine } from "../../shared/ask-end.ts";
import { lineWakes, tagsAgain } from "../../shared/bot-chain.ts";
import { ROOM_LINE_WAKES_MS } from "../../shared/room-routing.ts";
import { ROOT_TURNS } from "../comms-root.ts";
import { roomAskDeps, type HostedGroup } from "./asks.ts";
import { recentRoomEntries, roomBotEntries, roomBotReplies, roomBotTurns, roomCallsAfter, roomEntry, roomPeople, type RoomEntry, type RoomPerson } from "./db.ts";
import { hostedBotAnswered } from "./multiplayer.ts";
import { teamBotsWorking } from "./door-streams.ts";
import { chainStopped, teamBotSend } from "./send.ts";
import { teamBots } from "./team-bots.ts";
import { WINDOW_ENTRIES, wordsWindow } from "./windows.ts";

/** The lines a request came with: the ones before it, the one it answers and the ones its chain began with. */
function linesOf(roomId: string, entry: RoomEntry): RoomEntry[] {
  const lines = new Map<string, RoomEntry>();
  const chain = (line: RoomEntry) => {
    for (const id of [line.replyToId, line.turnRootId, ...(line.requestIds ?? [])]) {
      const earlier = id === undefined || lines.has(id) ? null : roomEntry(roomId, id);
      if (!earlier) continue;
      lines.set(earlier.id, earlier);
      chain(earlier);
    }
  };
  chain(entry);
  for (const line of wordsWindow(recentRoomEntries(roomId, WINDOW_ENTRIES, entry.seq))) lines.set(line.id, line);
  return [...lines.values()].sort((a, b) => a.seq - b.seq);
}

/** The person's own bots a line still has to start: not answered, ended, stopped or too old. */
function owed(group: HostedGroup, person: RoomPerson, entry: RoomEntry): string[] {
  const { roomId } = group.hosted;
  const { store, hostName } = roomAskDeps();
  const bots = [...group.memberIds.flatMap((id) => store.bot(id) ?? []).filter((bot) => !bot.hidden), ...teamBots(roomId)];
  const people = [hostName(), ...roomPeople(roomId).map((one) => one.name)];
  const hits = lineWakes(entry, entry.replyToId ? roomEntry(roomId, entry.replyToId) : null, bots, people)
    .filter((bot) => "owner" in bot && bot.owner === person.id);
  const tag = entry.author.kind === "bot";
  if (!hits.length || (tag && (chainStopped(roomId, entry) || roomBotTurns(roomId, entry) >= ROOT_TURNS))) return [];
  const later = tag ? roomBotEntries(roomId, entry.author.id, entry.seq) : [];
  // rounds between bots share a root: only a reply to that very tag answers it
  return hits.filter((bot) => !tagsAgain(entry, later, bot.id, bots, people, (id) => roomEntry(roomId, id)) && (tag || !hostedBotAnswered(roomId, entry.id, bot.id)) && !roomBotReplies(roomId, bot.id, entry.seq).some((reply) => reply.replyToId === entry.id)).map((bot) => bot.id);
}

/** At most `limit` lines are read and about `bytes` sent; `through` is how far this answer got. */
export function missedRequests<T>(group: HostedGroup, person: RoomPerson, after: number, through: number, limit: number, bytes: number, wire: (entry: RoomEntry) => T): { requests: Array<{ entry: T; bots: string[]; lines: T[] }>; through: number } {
  const { roomId } = group.hosted;
  const requests: Array<{ entry: T; bots: string[]; lines: T[] }> = [];
  const calls = roomCallsAfter(roomId, after, through, Date.now() - ROOM_LINE_WAKES_MS, limit);
  let size = 0;
  for (const entry of calls) {
    const bots = entry.author.id === person.id || entry.seat === person.id ? [] : owed(group, person, entry);
    if (!bots.length) continue;
    const request = { entry: wire(entry), bots, lines: linesOf(roomId, entry).map(wire) };
    size += Buffer.byteLength(JSON.stringify(request));
    if (requests.length && size > bytes) return { requests, through: entry.seq - 1 };
    requests.push(request);
  }
  return { requests, through: calls.length < limit ? through : calls.at(-1)!.seq };
}

/** The host takes a member's bot out: the request it works on and those still waiting for it each end with a line. */
export function endTeamBotRequests(group: HostedGroup, botId: string): void {
  const { roomId } = group.hosted;
  const bot = teamBots(roomId).find((one) => one.id === botId);
  const owner = bot && roomPeople(roomId).find((one) => one.id === bot.owner);
  if (!owner) return;
  const askId = teamBotsWorking(roomId).find((one) => one.id === botId)?.askId;
  const running = askId === undefined ? null : roomEntry(roomId, askId);
  const after = running?.seq ?? roomBotEntries(roomId, botId, 0).at(-1)?.seq ?? 0;
  const waiting = roomCallsAfter(roomId, after, Number.MAX_SAFE_INTEGER, Date.now() - ROOM_LINE_WAKES_MS, -1).filter((entry) => owed(group, owner, entry).includes(botId));
  for (const { id } of [...(running ? [running] : []), ...waiting]) teamBotSend(group, owner, bot, askEndLine("failed", bot.name), id, undefined, [], undefined, false, { askEnd: "failed" });
}
