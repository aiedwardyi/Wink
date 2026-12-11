import type { RoutineRun } from "@/lib/routines";
import { runThread } from "../../shared/working-thread";

type RingRun = Pick<RoutineRun, "runOn" | "status" | "threadId" | "sourceThreadId" | "seenAt">;

// a finished run is only unread; the glow is for runs still working or waiting on you
const RINGS = new Set(["running", "waiting"]);

/** A local run that fired in its chat and has not been opened there yet. */
export function isRinging(run: RingRun): boolean {
  return run.runOn !== "cloud" && !run.threadId && RINGS.has(run.status) && !run.seenAt;
}

export function ringingRuns<T extends RingRun>(runs: readonly T[], threadId: string): T[] {
  return runs.filter((run) => isRinging(run) && runThread(run) === threadId);
}

function isUnseenWake(run: RoutineRun): boolean {
  return Boolean(run.wakeChat && !run.seenAt && (RINGS.has(run.status) || run.status === "completed"));
}

export function unseenWakeChat(
  runs: readonly RoutineRun[],
  bot: { id: string; threadId: string; tasks?: readonly { threadId: string }[] },
): RoutineRun | undefined {
  return runs.find((run) => run.botId === bot.id && isUnseenWake(run) &&
    run.sourceThreadId !== bot.threadId && bot.tasks?.some(({ threadId }) => threadId === run.sourceThreadId));
}

export function unseenRunsInChat(runs: readonly RoutineRun[], threadId: string): RoutineRun[] {
  return runs.filter((run) => runThread(run) === threadId && (isRinging(run) || isUnseenWake(run)));
}

export function canOpenWakeChat(
  view: Parameters<typeof routineChatOnScreen>[0] & {
    selectedId: string | null;
    bots: readonly { id: string; threadId: string; busy?: boolean; workingThreadId?: string | null }[];
  },
  offer: { botId: string; fromThreadId: string; threadId: string },
  hasDraft: boolean,
  navigated: boolean,
): boolean {
  const bot = view.bots.find(({ id }) => id === offer.botId);
  return !hasDraft && !navigated && routineChatOnScreen(view) && view.selectedId === offer.botId &&
    bot?.threadId === offer.fromThreadId && (!bot.busy || bot.workingThreadId === offer.threadId);
}

function runInChat(run: RingRun, threadId: string, tasks?: readonly { threadId: string }[]): boolean {
  if (!isRinging(run)) return false;
  const thread = runThread(run);
  if (!thread) return false;
  if (thread === threadId) return true;
  // The sidebar row is the bot or room, so an older task's ring still belongs to it.
  return tasks?.some((task) => task.threadId === thread) ?? false;
}

export function routineRinging(
  runs: readonly RingRun[],
  threadId: string,
  tasks?: readonly { threadId: string }[],
): boolean {
  return runs.some((run) => runInChat(run, threadId, tasks));
}

/** App settings and plugins cover the chat. */
export function routineChatOnScreen(view: {
  workspaceOpen: boolean;
  appSettingsOpen: boolean;
  pluginsOpen: boolean;
}): boolean {
  return !view.workspaceOpen && !view.appSettingsOpen && !view.pluginsOpen;
}

/** anyChatNeedsYou for the ring: any listed chat but the open one. */
export function anyRoutineRinging(
  runs: readonly RingRun[],
  chats: Iterable<{ id: string; threadId: string; hidden?: boolean; tasks?: readonly { threadId: string }[] }>,
  exceptId?: string,
): boolean {
  for (const chat of chats) {
    if (chat.id !== exceptId && !chat.hidden && routineRinging(runs, chat.threadId, chat.tasks)) return true;
  }
  return false;
}
