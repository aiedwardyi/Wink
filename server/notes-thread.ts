import type { BotRecord, TaskRecord } from "./store.ts";

/** A group's notes chat stays on the PC that took it: chat sync never carries it and a restart never opens it. */
export const isNotesThread = (task: Pick<TaskRecord, "notesFrom"> | undefined) => Boolean(task?.notesFrom);

export const notesThreadIds = (bots: readonly Pick<BotRecord, "tasks">[]) =>
  new Set(bots.flatMap((bot) => (bot.tasks ?? []).filter(isNotesThread).map((task) => task.threadId)));
