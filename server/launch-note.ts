import { z } from "zod";
import { paneActivity, type HelperActivity } from "../shared/helper-job.ts";
import { steadyNow } from "../shared/steady-time.ts";
import { latestPaneRun, noteState, samePaneRun, unchangedSince, workerRuns, type WorkerRun } from "../src/lib/worker-runs.ts";
import { noteOlderRows } from "./cold-thread.ts";
import { paneKey } from "./message-db.ts";
import { paneStart } from "./pane-owners.ts";
import { redactSecretsInText } from "./redact.ts";
import type { Message, Store } from "./store.ts";
import { terminalSnapshotResponse, type TerminalBridgeAccess } from "./terminal-snapshot.ts";
import { paneRows } from "./worker-permissions.ts";

// oxlint-disable-next-line no-control-regex -- pane labels and folders come back from the terminal bridge
const line = (value: string) => value.replace(/[\x00-\x1f\x7f]+/g, " ").trim();

export type LaunchNote = { text: string; sessionId: string; activity?: HelperActivity; script?: boolean } | { error: "Unknown terminal" | "main terminal" };

const paneIdentity = z.object({ sessionId: z.string(), main: z.boolean().optional() });
const snapshotId = z.string().catch("");

/** The chat row for a pane a bot spawned, read back from the bridge so it names a real pane. Display only, never model input. */
export async function launchNoteFor(
  access: TerminalBridgeAccess | null,
  botId: string,
  sessionId: string,
  resumed = false,
  fetchImpl: typeof fetch = fetch,
): Promise<LaunchNote> {
  // No id reads the main terminal, which no spawn opened.
  if (!sessionId) return { error: "Unknown terminal" };
  const snapshot = await terminalSnapshotResponse(access, botId, sessionId, fetchImpl);
  if (snapshot.status !== 200) return { error: "Unknown terminal" };
  const actual = snapshotId.parse(snapshot.body.sessionId);
  if (resumed) {
    if (!actual || line(actual) !== actual) return { error: "Unknown terminal" };
    const { panes } = snapshot.body;
    // Older hosts omit the list. A malformed sibling must never hide the main terminal.
    const prefix = actual !== sessionId && sessionId.length >= 8 && actual.startsWith(sessionId);
    let matches = 0;
    let listed = panes === undefined && actual === sessionId;
    if (Array.isArray(panes)) {
      for (const entry of panes) {
        const pane = paneIdentity.safeParse(entry);
        if (!pane.success) continue;
        const { sessionId: id, main } = pane.data;
        if (main && (id === sessionId || id === actual)) return { error: "main terminal" };
        if (prefix && id.startsWith(sessionId)) matches++;
        if (id === actual) listed = true;
      }
    }
    if (!listed || (actual !== sessionId && !(prefix && matches === 1))) return { error: "Unknown terminal" };
  }
  const resolved = line(actual) || line(sessionId);
  const label = line(String(snapshot.body.label ?? "")) || "pane";
  const text = [
    `${resumed ? "Resumed" : "Launched"} ${label}`,
    `Label: ${label}`,
    `Working folder: ${line(String(snapshot.body.cwd ?? "")) || "unknown"}`,
    `Session: ${resolved}`,
  ].join("\n");
  const note: LaunchNote = { text: redactSecretsInText(text), sessionId: resolved };
  const exited = snapshot.body.exited === true;
  note.activity = { state: exited ? "ended" : "working", at: Date.now(), open: !exited };
  if (Array.isArray(snapshot.body.panes)) {
    const pane = snapshot.body.panes.find(entry => entry?.sessionId === resolved);
    if (pane?.script === true || pane?.script === false) note.script = pane.script;
    const activity = paneActivity.safeParse(pane?.workerActivity);
    if (!exited && activity.success) note.activity = { ...activity.data, open: true, ...(pane?.workerRecorded === true && { recorded: true }) };
  }
  return note;
}

function submittedResumeText(text: string, submittedAt: number): string {
  return `${text}\nSubmitted: ${submittedAt}`;
}

// Senders count ms since their Enter write began, so a phone's clock never matters. The pane's own process knows the moment itself.
export const submittedAgo = z.number().int().min(0).max(60_000).catch(0);
export const submitted = z.object({ submittedAt: z.number().int().positive().optional().catch(undefined), submittedAgo });

/** A report after the Enter write already answers the follow-up. */
function reportedSince(run: WorkerRun | undefined, submittedAt: number): boolean {
  return run?.notes.some(({ at, note }) => at > submittedAt && noteState(note) !== null) === true;
}

const helperId = z.string().regex(/^[\w-]{1,128}$/).optional().catch(undefined);
type LaunchFields = Pick<Message, "at" | "from" | "workerScript" | "helperId">;

type LaunchCommit = {
  access: TerminalBridgeAccess | null;
  botId: string;
  threadId: string;
  activeLeaf: Store["activeLeaf"];
  helperId?: unknown;
  member?: { id: string; name: string; color: string };
  appendMessage: (threadId: string, text: string, activity?: HelperActivity, fields?: LaunchFields) => { id: string };
  submittedAt?: number;
  submittedAgo?: number;
  afterMessageId?: string;
  canResume?: (run: WorkerRun | undefined) => boolean;
};

/** A resumed row is skipped when the pane's run changed during the snapshot. */
export async function commitLaunchNote(
  input: LaunchCommit,
  sessionId: string,
  resumed: boolean,
  fetchImpl: typeof fetch = fetch,
): Promise<{ error: "Unknown terminal" | "main terminal" } | { skipped: true } | { messageId: string }> {
  const submittedAt = input.submittedAt ?? steadyNow() - (input.submittedAgo ?? 0);
  const read = () => workerRuns(paneRows(input.threadId, input.activeLeaf(input.threadId), sessionId), undefined, { submittedAt, afterMessageId: input.afterMessageId });
  if (resumed) await noteOlderRows(input.threadId, paneKey(sessionId), paneStart(sessionId) ?? 0);
  const before = resumed ? read() : [];
  const note = await launchNoteFor(input.access, input.botId, sessionId, resumed, fetchImpl);
  if ("error" in note) return note;
  if (resumed) {
    const settled = latestPaneRun(before, note.sessionId);
    if (input.canResume && !input.canResume(settled)) return { skipped: true };
    if (input.afterMessageId && (!settled || !unchangedSince(settled, input.afterMessageId))) return { skipped: true };
    if (reportedSince(settled, submittedAt) || !samePaneRun(settled, latestPaneRun(read(), note.sessionId))) return { skipped: true };
  }
  const member = input.member;
  const fields: LaunchFields = { at: steadyNow() };
  if (member) {
    fields.from = { botId: member.id, name: member.name, color: member.color };
    fields.helperId = helperId.parse(input.helperId);
  }
  if (note.script !== undefined) fields.workerScript = note.script;
  const message = input.appendMessage(input.threadId, resumed ? submittedResumeText(note.text, submittedAt) : note.text, note.activity, fields);
  return { messageId: message.id };
}

export async function launchNoteText(
  access: TerminalBridgeAccess | null,
  botId: string,
  sessionId: string,
  fetchImpl: typeof fetch = fetch,
  resumed = false,
): Promise<string | null> {
  const note = await launchNoteFor(access, botId, sessionId, resumed, fetchImpl);
  return "text" in note ? note.text : null;
}
