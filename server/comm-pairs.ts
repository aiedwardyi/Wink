import type { Message } from "./store.ts";

/** A message to another bot, sent at once or when that bot is free. */
export const isAsk = (row: Message) => row.comm?.peer === "message" || row.comm?.asked === true;

/** The row that asked, for each row that came back from another bot: its reply, or word that none comes. A message names its task only once its reply outlived the wait, so what comes back for a task that no row above names is for the last one waited for. */
export function askedBy(line: readonly Message[]): Map<Message, Message> {
  const back = new Map<Message, Message>();
  const begun = new Map<string, Message>();
  const waited = new Map<string, Message>();
  for (const row of line) {
    if (!row.comm || row.comm.peer === "from") continue;
    const { peer, taskId, withBotId } = row.comm;
    if (peer === "message" && !taskId) waited.set(withBotId, row);
    if (!taskId) continue;
    const first = begun.get(taskId) ?? (peer === "reply" || row.tool?.ok === false ? waited.get(withBotId) : undefined) ?? row;
    begun.set(taskId, first);
    if (first !== row) back.set(row, first);
  }
  return back;
}
