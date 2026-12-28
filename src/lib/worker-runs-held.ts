import { workerRuns, type WorkerRun } from "./worker-runs";
import type { Message } from "@/state/store";

type Held = { messages: readonly Message[]; older: readonly Message[] | undefined; runs: WorkerRun[] };

// by a chat's first loaded message, so a chat opened again keeps its list and a dropped one frees it
const held = new WeakMap<Message, Held>();

/** Only these rows reach a worker's history; words and tool steps never do. */
const workerRow = (message: Message) => message.role === "bot" && (message.kind === "launch" || message.kind === "note");

function sameWorkers(before: readonly Message[], after: readonly Message[]): boolean {
  if (after.length < before.length) return false;
  return after.every((message, index) => {
    const prior = before[index];
    return message === prior || (!workerRow(message) && !(prior && workerRow(prior)));
  });
}

/** The header uses the opening page and live updates. Older launches still belong in the transcript. */
export function paneWorkerRuns(messages: readonly Message[], chat: { messages: Message[]; pageHead?: string; pageLines?: string[]; workerPermissions?: Message[] }) {
  const first = chat.pageHead ? chat.messages.findIndex(message => message.id === chat.pageHead) : 0;
  if (first <= 0) return heldWorkerRuns(messages, chat.workerPermissions);
  const earlier = new Set(chat.messages.slice(0, first).map(message => message.id));
  for (const id of chat.pageLines ?? []) earlier.delete(id);
  return heldWorkerRuns(messages.filter(message => !earlier.has(message.id)), chat.workerPermissions);
}

/** `workerRuns`, read again only when a worker row arrived or changed. */
export function heldWorkerRuns(messages: readonly Message[], older: readonly Message[] | undefined): WorkerRun[] {
  const first = messages[0];
  if (!first) return workerRuns(messages, older);
  const last = held.get(first);
  const runs = last && last.older === older && sameWorkers(last.messages, messages) ? last.runs : workerRuns(messages, older);
  held.set(first, { messages, older, runs });
  return runs;
}
