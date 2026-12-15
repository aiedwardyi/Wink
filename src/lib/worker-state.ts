import type { PaneNoteStatus } from "../../shared/pane-note.ts";

export type WorkerActivity = { state: "starting" | "working" | "waiting" | "helpers" | "unknown"; at: number; unavailable?: boolean };
export type WorkerState = WorkerActivity["state"] | PaneNoteStatus;
export type WorkerShownState = WorkerState | "ended";
export const WORKER_READ_MS = 3_000;

export function activeWorker(state: WorkerShownState) {
  return state === "starting" || state === "working" || state === "waiting" || state === "helpers";
}

export function finishedWorker(state: WorkerShownState) {
  return state === "done" || state === "failed" || state === "blocked";
}

// As in T3 Code, a result belongs to its run even while the engine stays alive.
export function workerState(state: WorkerState, activity?: WorkerActivity): WorkerState {
  if (!activity || finishedWorker(state) || state === "waiting") return state;
  return activity.state;
}

export function paneActivities(panes: readonly { sessionId: string; workerActivity?: WorkerActivity }[]) {
  return new Map(panes.flatMap(pane => pane.workerActivity ? [[pane.sessionId, pane.workerActivity] as const] : []));
}
