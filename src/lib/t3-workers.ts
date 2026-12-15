import type { Message } from "../state/store-types.ts";
import { listedHelpers, pickerBrands } from "./helper-record.ts";
import { latestPaneRuns, parseWorkerLaunch, workerProvider, workerRuns, type WorkerRun } from "./worker-runs.ts";

type Engine = { instanceId: string; driverKind?: string; models: { options: readonly { id: string; label: string }[] } };

export function chatWorkers(rows: Message[], history?: Message[], instances: readonly Engine[] = []): WorkerRun[] {
  const listed = listedHelpers(rows, history);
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
    // Older saved launches have only the transport and model slug.
    const brand = pickerBrands.get(helper.providerInstanceId ?? "") ?? workerProvider(helper.model) ?? helper.driver;
    const engine = instances.find(p => p.instanceId === helper.providerInstanceId) ??
      instances.find(p => p.driverKind === brand || (brand === "geminiAgent" && p.driverKind === "antigravityAgent"));
    const option = engine?.models.options.find(o => o.id === helper.model ||
      (engine.driverKind === "antigravityAgent" && o.id.replace(/-(low|medium|high|xhigh)$/, "") === helper.model));
    const provider = engine?.driverKind ?? brand;
    // Some catalogs only list tiered variants. A base model didn't select the first variant's effort.
    const model = option && option.id !== helper.model ? option.label.replace(/\s+\((low|medium|high|xhigh)\)$/i, "")
      : option?.label ?? helper.modelLabel ?? helper.model;
    runs.push({
      id, helper, keepInList: listed.has(id), nick: helper.title, provider, model, effort: null,
      state: helper.state, at, latest: { at, index }, messageIds: [id], notes: [],
      pane8: null, sessionId: null, folder: null, botId: null,
    });
  });
  return runs;
}
