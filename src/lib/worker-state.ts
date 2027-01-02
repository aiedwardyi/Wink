import type { SafetyEngine } from "../../shared/chat-error.ts";
import type { PaneNoteStatus } from "../../shared/pane-note.ts";

/** `recorded`: the state comes from the AI's own session record, so it says whether a turn goes on. */
export type WorkerActivity = { state: "working" | "waiting" | "helpers" | "ended"; at: number; unavailable?: boolean; recorded?: boolean; safetyRefusal?: SafetyEngine };
export type WorkerState = WorkerActivity["state"] | PaneNoteStatus;
export type WorkerShownState = WorkerState;
export const WORKER_READ_MS = 3_000;

export function activeWorker(state: WorkerShownState) {
  return state === "working" || state === "waiting" || state === "helpers";
}

export function finishedWorker(state: WorkerShownState) {
  return state === "done" || state === "failed" || state === "blocked" || state === "ended";
}

type LaunchActivity = { state: WorkerShownState; at: number; recorded?: boolean };

/** The live state of a turn that goes on, by the newer of a terminal read and the launch row. */
export function liveTurn(read: WorkerActivity | undefined, row: LaunchActivity | undefined): WorkerShownState | undefined {
  let latest: LaunchActivity | undefined;
  for (const activity of [read, row]) {
    if (activity && (activity.recorded || !activeWorker(activity.state)) && (!latest || activity.at > latest.at)) latest = activity;
  }
  return latest && activeWorker(latest.state) ? latest.state : undefined;
}

export function watchWorker(run: { state: WorkerState; provider: string | null; remote?: boolean; activity?: LaunchActivity } | undefined, activity?: WorkerActivity) {
  if (run?.state === "done") return liveTurn(activity, run.remote ? undefined : run.activity) !== undefined;
  if (run && finishedWorker(run.state)) return false;
  if (activity) return !activity.unavailable;
  return run?.state === "working" && (run.provider === "codex" || run.provider === "claudeAgent");
}

type ActivePane = { workerActivity?: WorkerActivity; workerRecorded?: boolean };

export function paneActivity({ workerActivity, workerRecorded }: ActivePane): WorkerActivity | undefined {
  return workerActivity && workerRecorded ? { ...workerActivity, recorded: true } : workerActivity;
}

export function paneActivities(panes: readonly (ActivePane & { sessionId: string })[]) {
  const activities = new Map<string, WorkerActivity>();
  for (const pane of panes) {
    const { sessionId } = pane;
    const workerActivity = paneActivity(pane);
    if (workerActivity && (activeWorker(workerActivity.state) || workerActivity.state === "ended")) activities.set(sessionId, workerActivity);
  }
  return activities;
}
