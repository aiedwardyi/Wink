import type { PaneNoteStatus } from "../../shared/pane-note.ts";

export type WorkerActivity = { state: "working" | "waiting" | "helpers" | "ended"; at: number; unavailable?: boolean };
export type WorkerState = WorkerActivity["state"] | PaneNoteStatus;
export type WorkerShownState = WorkerState;
export const WORKER_READ_MS = 3_000;

export function activeWorker(state: WorkerShownState) {
  return state === "working" || state === "waiting" || state === "helpers";
}

export function finishedWorker(state: WorkerShownState) {
  return state === "done" || state === "failed" || state === "blocked" || state === "ended";
}

export function watchWorker(run: { state: WorkerState; provider: string | null } | undefined, activity?: WorkerActivity) {
  if (run && finishedWorker(run.state)) return false;
  if (activity) return !activity.unavailable;
  return run?.state === "working" && (run.provider === "codex" || run.provider === "claudeAgent");
}

export function paneActivities(panes: readonly { sessionId: string; workerActivity?: WorkerActivity }[]) {
  const activities = new Map<string, WorkerActivity>();
  for (const { sessionId, workerActivity } of panes) {
    if (workerActivity && (activeWorker(workerActivity.state) || workerActivity.state === "ended")) activities.set(sessionId, workerActivity);
  }
  return activities;
}
