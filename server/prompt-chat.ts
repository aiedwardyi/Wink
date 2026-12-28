import { isCompactionRow, rowCompaction } from "../shared/context-compaction.ts";
import { isVoiceLine } from "../shared/live-call.ts";
import { asksOrAnswers, askStates, isAskUserCard, isSentByPerson, takenBack, webhookWork } from "../shared/open-question.ts";
import { pathPlaces, pathRows, pathRuns, rowKind } from "../shared/path-rows.ts";
import { handedOn } from "./boot-reads.ts";
import { coldLoad, coldPromptRows, WARM_ROW_CAP } from "./cold-thread.ts";
import { applicableCompaction, routineCardLanded } from "./context-compaction.ts";
import { isTaskReply } from "./delegation-context.ts";
import { recoverHandedMail } from "./mail-index.ts";
import { importMemoryTool } from "./memory-import-offer.ts";
import { keepPromptRows, messageDatabase, promptRowsFor, promptRowsOn, rowCursor, threadVersion, type PromptRows } from "./message-db.ts";
import { endsNoteWindow } from "./pane-wake.ts";
import { CHAT_ROWS, chatLines } from "./rest-back.ts";
import type { Message, Store, TaskRecord } from "./store.ts";
import { untaken } from "./task-recovery-flush.ts";

/** Takes the first row of each speaker: a reaction is told by the name on it. */
const firstWords = (heard = new Set<string>()) => ({ from, author }: Message): boolean =>
  [from?.botId, author?.kind === "person" && `person:${author.id}`].filter((id) => id && !heard.has(id) && heard.add(id)).length > 0;
const byLastUse = (names: string[]) => [...new Set(names.reverse())].reverse();
const mayKeep = rowKind((row: Message) => isAskUserCard(row) || isTaskReply(row) || Boolean(row.from || row.author || row.reactions?.length || row.roomEcho || row.routineRun || row.tool?.writes?.length || row.recorded?.length));

const outside = rowKind((row: Message) => row.role === "user" && (webhookWork(row) || takenBack(row)));

export function skipOutside(path: readonly Message[], skip: Set<string>): void {
  for (const row of pathRows(path, outside)) skip.add(row.id);
}

// Appending below a summary keeps its places array. A new branch or a change above it gets a new one.
const checked = new WeakMap<readonly number[], ReturnType<typeof applicableCompaction>>();

export function saveNextPrompt(store: Store, threadId: string): void {
  if (!store.loaded(threadId)) return;
  const rows = store.messagesFor(threadId);
  if (rows.length <= WARM_ROW_CAP || !pathPlaces(rows, isCompactionRow).length) return;
  const path = store.activePath(threadId);
  if (path[0]?.parentId) return;
  const summaries = pathPlaces(path, isCompactionRow);
  for (let i = summaries.length - 1; i >= 0; i--) {
    const summary = rowCompaction(path[summaries[i]!]!);
    if (summary.status === "unsupported") return;
    if (summary.status === "invalid") continue;
    const { coveredThroughId, firstKeptId } = summary.value;
    if (promptRowsFor(threadId) === coveredThroughId) return;
    if (rowCursor(threadId, coveredThroughId) === undefined || (firstKeptId && rowCursor(threadId, firstKeptId) === undefined)) continue;
    let found = checked.get(summaries);
    if (found === undefined) {
      found = applicableCompaction(path);
      checked.set(summaries, found);
    }
    return savePromptRows(threadId, path, rows, found);
  }
}

/** Keeps what a turn's start looks for above a long chat's newest summary: the first turn after a start then need not wait for the whole chat. */
export function savePromptRows(threadId: string, path: Message[], rows: Message[], summary = applicableCompaction(path)): void {
  // a first line that names a parent waits for it from another PC, and more of the chat comes back above it
  if (!summary || "unsupported" in summary || path[0]!.parentId || promptRowsFor(threadId) === summary.value.coveredThroughId) return;
  const cut = path[summary.coveredIndex]!;
  const tail = new Set(path.slice(summary.coveredIndex + 1));
  const old = pathRows(path, mayKeep).filter((row) => row !== cut && !tail.has(row));
  // a card its answer only marked stays open to the lines after it, as askStates replays them
  const asks = old.some(isAskUserCard) ? pathRows(path, asksOrAnswers).filter((row) => row !== cut && !tail.has(row))
    .map((row) => row.card?.answered ? { ...row, card: { ...row.card, answered: undefined, dismissed: undefined } } : row) : [];
  const waiting = new Set([...askStates(asks)].flatMap(([card, { state }]) => state === "waiting" ? card.id : []));
  const speaks = firstWords();
  const kept = old.flatMap((row) => isAskUserCard(row)
    ? waiting.has(row.id) ? row : { ...row, card: { ...row.card!, answered: undefined, dismissed: true } }
    : speaks(row) || row.reactions?.length || (row.roomEcho && !row.roomEcho.noted) || (row.routineRun && (routineCardLanded(row.routineRun) || row.routineRun.status === "failed")) ? { ...row, answersCard: row.answersCard ?? "" } : []);
  const writes = byLastUse(old.flatMap((row) => row.tool?.writes ?? []));
  const recorded = byLastUse(old.flatMap((row) => row.recorded?.map(({ ref }) => ref) ?? [])).map((ref) => ({ ref, label: "" }));
  const files: Message = { id: "files", at: 0, role: "bot", kind: "activity", tool: { name: "", writes }, recorded };
  // a synced line can stand early in the chat and late in the file: the kept rows stand for all up to the last covered one, so those after the cut stored before it are kept too
  const runs = pathRuns(rows, rows.lastIndexOf(cut)).toSorted(([a], [b]) => a - b);
  const last = runs.at(-1)![1] - 1;
  const opens = firstWords();
  const found = new Set(pathPlaces(rows, mayKeep).filter((at) => at <= last && (isTaskReply(rows[at]!) || opens(rows[at]!))));
  const strays: string[] = [];
  for (const [index, [from]] of runs.entries()) {
    for (let at = runs[index - 1]?.[1] ?? 0; at < from; at++) {
      const row = rows[at]!;
      strays.push(row.id);
      if (tail.has(row)) found.add(at);
    }
  }
  const all = [...found].sort((a, b) => a - b).map((at) => rows[at]!);
  keepPromptRows(threadId, rows[last]!.id, rows.length - last - 1, { cut: cut.id, path: [...kept, files, cut], all }, strays);
}

/** Whether a turn's start finds every row it looks for: before the cut stands only what savePromptRows kept. */
function holdsPrompt(threadId: string, { cut, path }: PromptRows, { sent, skip, task, packet }: { sent: string; skip: ReadonlySet<string>; task: TaskRecord; packet: { instructionId?: string; settledInstructionId?: string } | null }): boolean {
  const rows = path.slice(path.findIndex((row) => row.id === cut));
  const at = rows.findIndex((row) => row.id === sent);
  const before = at < 0 ? rows : rows.slice(0, at);
  const summary = applicableCompaction(path);
  if (!summary || "unsupported" in summary || summary.value.deferredMail || summary.value.uncoveredIds) return false;
  // A shortened read cannot disprove a copied line whose source may be above the cut.
  const saved = rowCompaction(path[summary.pathIndex]!);
  if (saved.status === "valid" && saved.value.summary !== summary.value.summary) return false;
  const past = untaken(packet, path, skip);
  const typed = before.findLastIndex((row) => endsNoteWindow(row) && isSentByPerson(row) && !row.queued && !past.has(row.id));
  const notes = task.paneNotesPendingIds ?? [];
  const here = new Set(rows.map((row) => row.id));
  const covers = rows.map(rowCompaction).flatMap((read) => (read.status === "valid" ? read.value.coveredThroughId : []));
  // countSessionToolRounds stops at the first summary of the newest one's span
  const named = [...covers.slice(covers.indexOf(summary.value.coveredThroughId)), ...rows.flatMap((row) => [row.quick?.askId, ...row.quick?.covers ?? []])];
  return typed >= 0 && chatLines(before).length === CHAT_ROWS && !importMemoryTool(path) &&
    before.some((row) => row.role === "bot" && row.kind === "text" && !row.quick && !row.roomEcho && !isVoiceLine(row)) &&
    !rows.some((row, index) => row.workerPermission && (index > typed || notes.includes(row.id))) &&
    [...notes, packet?.instructionId, packet?.settledInstructionId, ...named].every((id) => !id || here.has(id) || rowCursor(threadId, id) === undefined);
}

/** The chat a turn's start reads: with `turn`, one not in memory is the rows kept for it while they hold all it looks for, read again once the chat moved. `told` gets each path first. */
export async function promptChat(store: Store, threadId: string, turn: Parameters<typeof holdsPrompt>[2] | undefined, told: (path: readonly Message[]) => void) {
  const state = () => `${threadVersion(threadId)} ${store.activeLeaf(threadId)}`;
  let part: PromptRows | undefined;
  let seen = "";
  let cut: string | undefined;
  const take = (now: string, rows: PromptRows | undefined) => {
    if (rows) told(rows.path);
    part = turn && rows && holdsPrompt(threadId, rows, turn) ? rows : undefined;
    seen = now;
    cut = part?.cut ?? cut;
    return part;
  };
  const readAgain = () => take(state(), promptRowsOn(messageDatabase(), threadId, WARM_ROW_CAP));
  const current = () => part && (state() === seen ? part : readAgain());
  const path = () => current()?.path ?? store.activePath(threadId);
  const place = (rows: readonly Message[]) => cut === undefined ? -1 : rows.findLastIndex((row) => row.id === cut);
  const whole = async () => {
    part = undefined;
    if (!store.loaded(threadId)) await coldLoad(store, threadId);
    told(store.activePath(threadId));
  };
  if (turn && !store.loaded(threadId)) {
    // a reply a dead turn had in hand is this one's, and the start's own read of the store may come after it
    recoverHandedMail(store, handedOn(messageDatabase()).filter((row) => row.threadId === threadId), performance.timeOrigin);
    const [before, rows] = [state(), await coldPromptRows(threadId)];
    if (state() === before) take(before, rows);
    else readAgain();
  }
  if (!part) await whole();
  return {
    path,
    whole,
    all: () => current()?.all ?? store.messagesFor(threadId),
    partial: () => part !== undefined,
    recheck: async () => { if (part && !current()) await whole(); },
    /** The row that stands now where the last of `rows` stood, counted from the cut a part has. */
    at: (rows: readonly Message[], now = path()) => now[place(now) + rows.length - 1 - place(rows)],
  };
}
