import { paneNoteText } from "./context-compaction.ts";
import { cancelHelperPanes } from "./helper-jobs.ts";
import { heldSpawnText } from "./own-tools.ts";
import { guestPanes, ownerNotes, ownPanes, paneAsker, paneLine, panesReported, paneStopped, stopPaneWakes } from "./pane-owners.ts";
import { roomsDatabase } from "./rooms/db.ts";
import { webhookWork } from "./webhook-work.ts";
import { isWakeNote, paneWakeStart } from "./pane-wake.ts";
import { isSendCancelled, stopReplyRow } from "./steer-queue.ts";
import type { Message, Store } from "./store.ts";
import { launchPane, messageDatabase, openLaunchChats, rowToMessage, workerReportFilter } from "./message-db.ts";
import { paneRows } from "./worker-permissions.ts";
import { parsePaneNote } from "../shared/pane-note.ts";
import { latestPaneRun, parseWorkerLaunch, scriptPane, shownState, workerRuns } from "../src/lib/worker-runs.ts";
import { activeWorker, finishedWorker } from "../src/lib/worker-state.ts";

type RoomStore = Pick<Store, "activePath" | "patchRow" | "groupByThread">;

function roomWorkerNotes(rows: readonly Message[], botId: string) {
  return rows.filter(row => row.roomWorker?.botId === botId && !row.roomWorker.delivered && !isSendCancelled(row.id) && isWakeNote(row) && row.text);
}

const noteLine = (row: Message) => row.roomWorker?.line ?? (row.workerSessionId ? paneLine(row.workerSessionId) : undefined);

/** `wake`: a turn that starts by itself answers one line, so the reports for another line start their own. */
export function roomWorkerDelivery(store: RoomStore, threadId: string, rows: readonly Message[], botId: string, ask?: string, webhook = false, ownTools = false, wake?: { line?: string }) {
  const notes = roomWorkerNotes(rows, botId).filter(row => row.roomWorker?.ask === ask && webhookWork(row) === webhook && (!wake || noteLine(row) === wake.line));
  const panes = notes.flatMap(row => row.workerSessionId ?? []);
  const read = Date.now();
  const mark = (state: "delivered" | "skipped") => {
    for (const row of notes) store.patchRow(threadId, row.id, { roomWorker: { ...row.roomWorker!, [state]: true } });
  };
  return {
    text: notes.map(row => row.noteType === "held-spawn" ? heldSpawnText(row.text!, ownTools) : paneNoteText(row.text!)),
    guest: guestPanes(botId, panes),
    asOwner: ownerNotes(botId, notes),
    /** The owner's reports are a request of their own, keyed to the newest one this turn delivers. */
    start: notes.length > 0 && panes.length === notes.length && ownPanes(botId, panes) ? paneWakeStart(notes) : undefined,
    delivered() {
      mark("delivered");
      panesReported(botId, panes, read);
      return notes.length > 0 && roomWorkerNotes(store.activePath(threadId), botId).length > 0;
    },
    /** The model refused them: they wait for the next message or report, and no start or wake sends them by itself. */
    skipped: () => mark("skipped"),
  };
}

const workerAsker = ({ asker, ask }: NonNullable<Message["roomWorker"]>) => (asker === undefined ? ask : asker) ?? undefined;

export function stopRoomWorkers(store: RoomStore, threadId: string, of?: (ask?: string) => boolean, close?: (bot: string, pane: string) => void): void {
  const failures: unknown[] = [];
  let panes: Array<{ pane: string; bot: string }> = [];
  try { panes = stopPaneWakes(threadId, of); } catch (error) { failures.push(error); }
  const stopped = new Set(panes.map(({ pane }) => pane));
  const at = Date.now();
  for (const row of store.activePath(threadId)) {
    const worker = row.roomWorker;
    if (worker && !worker.delivered && (!of || of(workerAsker(worker)))) {
      stopReplyRow(row.id, () => store.patchRow(threadId, row.id, { roomWorker: { ...worker, delivered: true } }), failures);
    }
    if (row.kind === "launch" && row.workerActivity?.open !== false && stopped.has(parseWorkerLaunch(row).sessionId ?? "")) {
      const state = row.workerActivity?.state === "done" || row.workerActivity?.state === "failed" ? row.workerActivity.state : "ended";
      try { store.patchRow(threadId, row.id, { workerActivity: { state, at, open: false } }); } catch (error) { failures.push(error); }
    }
  }
  for (const { bot, pane } of panes) try { close?.(bot, pane); } catch (error) { failures.push(error); }
  const roomId = panes.length ? store.groupByThread(threadId)?.hosted?.roomId : undefined;
  if (roomId) try { cancelHelperPanes(roomsDatabase(), roomId, panes); } catch (error) { failures.push(error); }
  if (failures.length) throw failures[0];
}

export function roomWorkerWake(store: RoomStore, botId: string, threadId: string) {
  const group = store.groupByThread(threadId);
  if (!group || !group.memberIds.includes(botId)) return;
  const pending = () => roomWorkerNotes(store.activePath(threadId), botId).filter(row => !row.roomWorker!.skipped);
  const first = pending()[0];
  if (!first) return;
  return {
    ...(webhookWork(first) && { webhook: true }),
    groupId: group.id, hop: 0, chainAsk: first.roomWorker?.ask, asker: workerAsker(first.roomWorker!), line: noteLine(first),
    ready: async () => pending().some(row => row.id === first.id),
  };
}

/** The open launches no later report answers: finished helpers can keep any number of terminals open. A queued report may be older than its place. */
function unreportedLaunches(threadId: string): Message[] {
  if (!openLaunchChats().has(threadId)) return [];
  // SAFETY: json is the NOT NULL column of the launch step, report the first line of a note.
  const rows = messageDatabase().prepare(`SELECT s.json, (SELECT substr(text, 1, instr(text || char(10), char(10))) FROM row_keys k CROSS JOIN messages m ON m.rowid = k.position AND m.thread_id = k.thread_id
      WHERE k.thread_id = o.thread_id AND k.key = '[pane ' || ${launchPane.replaceAll("json", "s.json")} || ']' AND k.position > o.position AND ${workerReportFilter}
        AND at >= json_extract(s.json, '$.at') AND json_extract(json, '$.queuedReport') IS NULL AND instr(s.json, json_extract(json, '$.workerSessionId')) ORDER BY k.position DESC LIMIT 1) AS report
    FROM open_launches o CROSS JOIN worker_step_rows s ON s.thread_id = o.thread_id AND s.position = o.position WHERE o.thread_id = ? ORDER BY o.position`).all(threadId) as Array<{ json: string; report: string | null }>;
  return rows.filter(({ report }) => !report || !parsePaneNote(report).status).map(rowToMessage);
}

/** Each bot with a helper that still works for this chat, and since when. A script or a helper that reported does not count. `asks` takes every ask they work for. */
export function workingHelpers(store: Pick<Store, "activeLeaf" | "botByThread" | "groupByThread" | "activePath">, threadId: string, runs: (pane: string) => boolean, asks?: Set<string | undefined>): Map<string, number> {
  const found = new Map<string, number>();
  for (const message of unreportedLaunches(threadId)) {
    const pane = parseWorkerLaunch(message).sessionId;
    const bot = message.from?.botId ?? store.botByThread(threadId)?.id;
    if (!pane || !bot || (found.has(bot) && !asks) || !runs(pane) || paneStopped(bot, pane)) continue;
    const run = latestPaneRun(workerRuns(paneRows(threadId, store.activeLeaf(threadId), pane)), pane);
    if (run && !scriptPane(undefined, run) && !finishedWorker(run.state) && activeWorker(shownState(run, new Set([pane])))) {
      if (!found.has(bot)) found.set(bot, message.at);
      asks?.add(paneAsker(bot, pane));
    }
  }
  if (asks && store.groupByThread(threadId)) for (const { roomWorker } of store.activePath(threadId)) if (roomWorker && !roomWorker.delivered && !roomWorker.skipped) asks.add(workerAsker(roomWorker));
  return found;
}
