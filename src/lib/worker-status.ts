import { activeWorker, liveTurn } from "./worker-state.ts";
import type { MessageKey } from "./i18n-catalog.ts";
import { parseWorkerLabel, workerRuns, workerProvider, type WorkerShownState } from "./worker-runs.ts";

type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;

/** An unresolved wait can have its own row without adding another pane. */
export function openWorkerCount(runs: readonly { state: WorkerShownState; run?: { sessionId: string | null } }[], panes?: ReadonlySet<string> | null): number {
  if (!panes) return runs.length;
  return runs.filter(({ run }) => run?.sessionId).length;
}

function workerStatusText(runs: readonly { state: WorkerShownState }[], t: Translate): string {
  if (!runs.some(({ state }) => activeWorker(state))) return "";
  const count = openWorkerCount(runs);
  return t(count === 1 ? "workers.countOne" : "workers.countMany", { count });
}

export function sidebarWorkerStatus(messages: Parameters<typeof workerRuns>[0], labels: readonly string[], t: Translate, permissions?: Parameters<typeof workerRuns>[1]): string {
  if (!labels.length) return "";
  const runs = workerRuns(messages, permissions).sort((a, b) => b.latest.at - a.latest.at || b.latest.index - a.latest.index);
  const panes = new Map<string, WorkerShownState>();
  const names = new Map<string, WorkerShownState>();
  for (const run of runs) {
    const key = `${run.botId ?? ""}:${run.sessionId ?? run.pane8 ?? run.id}`;
    const state = panes.get(key) ?? (run.state === "done" && !run.remote && liveTurn(undefined, run.activity) || run.state);
    panes.set(key, state);
    if (!names.has(run.nick)) names.set(run.nick, state);
    for (const { note } of run.notes) {
      const nick = parseWorkerLabel(note.label).nick;
      if (nick && !names.has(nick)) names.set(nick, state);
    }
  }
  return workerStatusText(labels.flatMap(label => {
    const { model, nick } = parseWorkerLabel(label);
    return workerProvider(model) === "script" ? [] : [{ state: names.get(nick ?? "") ?? "working" }];
  }), t);
}
