import { MESSAGE_PAGE, type Group, type Message } from "@/state/store";
import { needsYou, openRequests } from "./open-question";
import { request } from "./api-request";
import { hostJobLines, joinedJobLines, type GroupJobsInput, type JobPage } from "./group-jobs";
import { fetchOlderPage } from "./message-pages";
import { mainSpeakerId } from "./group-speakers";
import { messageMedia } from "./show-media";
import { isRoomImage, sharedFileUrl } from "./chat-media";
import type { JoinedEntry } from "./team-rooms";
import { slotStep } from "../../shared/tool-step";

export function hostActivity(threadId: string, messages: readonly Message[], host: string, more = false, roomId?: string, end = messages.length): JobPage {
  const start = Math.max(0, end - MESSAGE_PAGE);
  const page = messages.slice(start, end);
  const before = page[0]?.id;
  const older = async () => {
    if (start) return hostActivity(threadId, messages, host, more, roomId, start);
    const next = await fetchOlderPage(threadId, before!);
    return hostActivity(threadId, next.messages, host, next.hasMore, roomId);
  };
  return { lines: hostJobLines(page, host, message => messageMedia(threadId, message, roomId)), ids: page.map(row => row.id), older: before && (start || more) ? older : undefined };
}

/** A question without a text answer belongs to its own ask, even if an earlier turn posted a reply. */
export function withOwnAsks(working: GroupJobsInput["working"], lines: JobPage["lines"], asked: Iterable<readonly [botId: string, askId?: string]>): GroupJobsInput["working"] {
  const own = [...asked].filter(([id, askId]) => askId && !working.some(bot => bot.id === id)
    && !lines.some(line => line.author.id === id && line.tie === askId && !line.progress && !line.end));
  return [...working, ...own.map(([id, askId]) => ({ id, askId }))];
}

export function localActivity(group: Group, room: Omit<GroupJobsInput, "lines">, label: string): GroupJobsInput {
  const page = hostActivity(group.threadId, group.messages, room.host, group.hasMore, group.hosted?.roomId);
  const open = needsYou(group);
  const questions = [...open.questions, ...(open.request ? openRequests(group.messages) : [])];
  const pending = questions.flatMap(row => row.from ? [{ id: row.id, botId: row.from.botId, at: row.at, card: row.card, askId: row.turnLineId }] : []);
  const { taskState } = group;
  const mainId = mainSpeakerId(group);
  const turn = mainId && group.messages.findLast(row => row.from?.botId === mainId && row.turnLineId);
  const instruction = taskState?.instructionId !== taskState?.settledInstructionId ? taskState?.instructionId : undefined;
  const askId = group.mainTurn ? group.mainTurn.lineId : turn && !turn.turnEnd && !turn.roomEntryId && !turn.askEnd ? turn.turnLineId : instruction;
  const working = room.working.map(bot => {
    const reply = bot.id === mainId ? undefined : group.replying?.find(work => work.id === bot.id);
    if (reply) {
      const posted = group.messages.findLast(row => row.roomReplyId && "room-reply-" + row.roomReplyId === reply.slot);
      return { ...bot, askId: posted?.turnLineId ?? reply.lineId, step: slotStep(group.messages, reply.slot, bot.id) };
    }
    return bot.id === mainId ? { ...bot, askId, label } : bot;
  });
  const legacy = !group.hosted && !group.dm && !group.plans?.length && taskState?.instructionStep === undefined && taskState?.plan.length
    ? [{ botId: taskState.botId, goal: taskState.instructionGoal === undefined ? taskState.goal : undefined, plan: taskState.plan, updatedAt: taskState.updatedAt }]
    : undefined;
  return { ...room, ...page, name: group.name, plans: legacy ?? group.plans, questions: pending, working: withOwnAsks(working, page.lines, pending.map(({ botId, askId }) => [botId, askId])), answers: group.defaultResponder, queued: group.waitingBotIds, needs: new Set(pending.map(({ botId }) => botId)) };
}

export function joinedActivity(base: string, entries: readonly JoinedEntry[], more = false, end = entries.length): JobPage {
  const start = Math.max(0, end - MESSAGE_PAGE);
  const page = entries.slice(start, end);
  const before = page[0]?.seq;
  const older = async (): Promise<JobPage> => {
    if (start) return joinedActivity(base, entries, more, start);
    const result = await request(`${base}/older`, { method: "POST", body: JSON.stringify({ before }) });
    if (!result.more) return { lines: [] };
    // Joined reads count back from the newest entry, even while this list is reading an older page.
    const limit = entries.at(-1)!.seq - before! + 1 + MESSAGE_PAGE;
    const { room } = await request(`${base}?limit=${limit}`);
    const rows: JoinedEntry[] = room.entries;
    const cut = rows.findIndex(row => row.seq >= before!);
    return joinedActivity(base, rows, room.hasMore, cut < 0 ? rows.length : cut);
  };
  const files = (entry: JoinedEntry) => [...(entry.files ?? []).filter(file => !file.deleted), ...Object.values(entry.links ?? {})].map(file => ({
    name: file.name, src: sharedFileUrl(base, file), image: isRoomImage(file), video: file.type.startsWith("video/"),
  }));
  return { lines: joinedJobLines(page, files), ids: page.map(row => row.id), older: before && (start || more) ? older : undefined };
}

// Keep this list's own older cursor. Chat can prepend pages, replace the tail or finish a row in place.
export function updateActivity(held: JobPage, fresh: JobPage): JobPage {
  if (!held.ids?.length) return fresh;
  if (!fresh.ids?.length) return held;
  const seen = new Set(held.ids);
  const start = fresh.ids.findIndex(id => seen.has(id));
  if (start < 0) return fresh;
  const ids = fresh.ids.slice(start);
  const current = new Set(ids);
  const lines = held.lines.filter(line => !current.has(line.id));
  for (const line of fresh.lines) if (current.has(line.id)) lines.push(line);
  return { ...held, lines, ids };
}
