// What a teammate's PC that was away for a long gap is asked: the requests in it for their own bots.
import { askEndLine } from "../../shared/ask-end.ts";
import { lineWakes, tagsAgain } from "../../shared/bot-chain.ts";
import { ROOM_LINE_WAKES_MS } from "../../shared/room-routing.ts";
import { steadyNow } from "../../shared/steady-time.ts";
import { askById, roomAskDeps, type HostedGroup } from "./asks.ts";
import { recentTeamEntries, roomBotEntries, roomBotLastSeq, roomCallsAfter, roomEntry, roomPeople, type RoomEntry, type RoomPerson } from "./db.ts";
import { teamBotsWorking } from "./door-streams.ts";
import { chainStopped, teamBotSend } from "./send.ts";
import { teamBots } from "./team-bots.ts";
import { roomTurnRoot } from "./turn-root.ts";
import { WINDOW_ENTRIES, wordsWindow } from "./windows.ts";

/** The lines a request came with: the ones before it, the one it answers and the ones its chain began with. */
function linesOf(roomId: string, entry: RoomEntry): RoomEntry[] {
  const lines = new Map<string, RoomEntry>();
  const pending = [entry];
  while (pending.length) {
    const line = pending.pop()!;
    for (const id of [line.replyToId, line.turnRootId, ...(line.requestIds ?? [])]) {
      const earlier = id === undefined || lines.has(id) ? null : roomEntry(roomId, id);
      if (!earlier || earlier.seq >= line.seq) continue;
      lines.set(earlier.id, earlier);
      pending.push(earlier);
    }
  }
  for (const line of wordsWindow(recentTeamEntries(roomId, WINDOW_ENTRIES, entry.seq))) lines.set(line.id, line);
  return [...lines.values()].sort((a, b) => a.seq - b.seq);
}

function botAnswers(roomId: string, botId: string, after: number) {
  const replies = roomBotEntries(roomId, botId, after);
  const answered = new Set<string>();
  const quoted = new Set<string>();
  for (const reply of replies) {
    if (reply.replyToId) quoted.add(reply.replyToId);
    if (!reply.askEnd && (!reply.askId || reply.files?.length || askById(reply.askId)?.state === "done")) {
      const root = roomTurnRoot(reply, (id) => roomEntry(roomId, id));
      if (root) answered.add(root);
    }
  }
  return { replies, answered, quoted };
}

/** Calls arrive in log order, so a bot's first lookup covers the rest of this pass. */
function owed(group: HostedGroup, person: RoomPerson, only?: string) {
  const { roomId } = group.hosted;
  const { store, hostName } = roomAskDeps();
  const bots = [...group.memberIds.flatMap((id) => store.bot(id) ?? []).filter((bot) => !bot.hidden), ...teamBots(roomId)];
  const people = [hostName(), ...roomPeople(roomId).map((one) => one.name)];
  const seen = new Map<string, ReturnType<typeof botAnswers>>();
  const answers = (id: string, after: number) => {
    if (!seen.has(id)) seen.set(id, botAnswers(roomId, id, after));
    return seen.get(id)!;
  };
  return (entry: RoomEntry) => {
    const hits = lineWakes(entry, entry.replyToId ? roomEntry(roomId, entry.replyToId) : null, bots, people)
      .filter((bot) => "owner" in bot && bot.owner === person.id && (!only || bot.id === only));
    if (!hits.length || chainStopped(roomId, entry)) return [];
    const tag = entry.author.kind === "bot";
    const later = tag ? answers(entry.author.id, entry.seq).replies.filter(line => line.seq > entry.seq) : [];
    return hits.filter((bot) => {
      if (tagsAgain(entry, later, bot.id, bots, people, (id) => roomEntry(roomId, id))) return false;
      const { answered, quoted } = answers(bot.id, entry.seq);
      // Rounds between bots share a root. Only a reply to that tag answers it.
      return (tag || !answered.has(entry.id)) && !quoted.has(entry.id);
    }).map((bot) => bot.id);
  };
}

/** At most `limit` lines are read and about `bytes` sent; `through` is how far this answer got. */
export function missedRequests<T>(group: HostedGroup, person: RoomPerson, after: number, through: number, limit: number, bytes: number, wire: (entry: RoomEntry) => T): { requests: Array<{ entry: T; bots: string[]; lines: T[] }>; through: number } {
  const { roomId } = group.hosted;
  const requests: Array<{ entry: T; bots: string[]; lines: T[] }> = [];
  const calls = roomCallsAfter(roomId, after, through, steadyNow() - ROOM_LINE_WAKES_MS, limit);
  const waiting = owed(group, person);
  let size = 0;
  for (const entry of calls) {
    const bots = entry.author.id === person.id || entry.seat === person.id ? [] : waiting(entry);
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
  const after = running?.seq ?? roomBotLastSeq(roomId, botId);
  const pending = owed(group, owner, botId);
  const waiting = roomCallsAfter(roomId, after, Number.MAX_SAFE_INTEGER, steadyNow() - ROOM_LINE_WAKES_MS, -1).filter((entry) => pending(entry).length);
  for (const { id } of [...(running ? [running] : []), ...waiting]) teamBotSend(group, owner, bot, askEndLine("failed", bot.name), id, undefined, [], undefined, false, { askEnd: "failed" });
}
