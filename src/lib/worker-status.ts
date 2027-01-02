import { activeWorker } from "./worker-state.ts";
import type { MessageKey } from "./i18n-catalog.ts";
import { listedRuns, openPanes, rosterLabels, shownWorkers, workerRuns, type WorkerShownState } from "./worker-runs.ts";

type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;

/** An unresolved wait can have its own row without adding another pane. */
export function openWorkerCount(runs: readonly { state: WorkerShownState; run?: { sessionId: string | null } }[], panes?: ReadonlySet<string> | null): number {
  if (!panes) return runs.length;
  return runs.filter(({ run }) => run?.sessionId).length;
}

export function sidebarWorkers(messages: Parameters<typeof workerRuns>[0], panes: Parameters<typeof rosterLabels>[0], t: Translate, permissions?: Parameters<typeof workerRuns>[1]) {
  if (!panes?.length) return;
  const runs = workerRuns(messages, permissions);
  const live = openPanes(new Set(panes.map((pane) => pane.sessionId)), runs);
  const listed = listedRuns(shownWorkers(runs, live), live, rosterLabels(panes));
  if (!listed.some(({ state }) => activeWorker(state))) return;
  const count = openWorkerCount(listed, live);
  return { count, label: t(count === 1 ? "workers.countOne" : "workers.countMany", { count }) };
}

export const sidebarWorkerStatus = (...args: Parameters<typeof sidebarWorkers>) => sidebarWorkers(...args)?.label ?? "";
