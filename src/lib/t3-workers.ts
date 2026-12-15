import type { Message } from "../state/store-types.ts";
import { latestPaneRuns, parseWorkerLaunch, workerRuns, type WorkerRun } from "./worker-runs.ts";

export function chatWorkers(rows: Message[], history?: Message[]): WorkerRun[] {
  const visible = new Set(rows.map(row => row.id));
  const messages = history?.length ? [...history.filter(row => !visible.has(row.id)), ...rows] : rows;
  const panes = workerRuns(messages.flatMap(row => row.helper ? [] : [row, ...(row.paneEvents ?? [])]));
  const byMessage = new Map(panes.flatMap(run => run.messageIds.map(id => [id, run] as const)));
  const latest = latestPaneRuns(panes, new Set(panes.flatMap(run => run.sessionId ? [run.sessionId] : [])));
  const runs: WorkerRun[] = [];
  const seen = new Set<string>();
  // Launch order and identity belong to the transcript, even if a later report
  // supplies a different nickname, state or submission time for a pane.
  messages.forEach((row, index) => {
    if (row.kind !== "launch") return;
    const { id, helper, at } = row;
    if (!helper) {
      const { sessionId } = parseWorkerLaunch(row);
      if (sessionId && seen.has(sessionId)) return;
      if (sessionId) seen.add(sessionId);
      const launch = byMessage.get(id);
      const current = sessionId ? latest.get(sessionId)?.run ?? launch : launch;
      if (current) runs.push({ ...current, id, at, messageIds: [id], keepInList: true,
        folder: launch?.folder ?? current.folder, sessionId });
      return;
    }
    runs.push({
      id, helper, keepInList: true, nick: helper.title, provider: helper.driver, model: helper.model, effort: null,
      state: helper.state, at, latest: { at, index }, messageIds: [id], notes: [],
      pane8: null, sessionId: null, folder: null, botId: null,
    });
  });
  return runs;
}
