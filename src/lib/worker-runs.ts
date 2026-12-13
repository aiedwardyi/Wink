import type { Message } from "../../server/store.ts";
import { parsePaneNote, type PaneNote } from "../../shared/pane-note.ts";
import { currentModelEffort } from "../../shared/model-effort.ts";

type WorkerMessage = Pick<Message, "id" | "at" | "role" | "kind" | "text" | "from" | "workerPermission">;

export type WorkerState = "working" | "waiting" | "failed" | "done";
/** `ended` only comes from client pane liveness, never from the transcript. */
export type WorkerShownState = WorkerState | "ended";

export type WorkerRun = {
  id: string;
  nick: string;
  /** The MODEL part of a `NICK | MODEL | EFFORT` label. */
  model: string | null;
  /** The EFFORT part, lowercased; null when the label names no known effort. */
  effort: string | null;
  /** A ProviderMark driver kind, "script", or null when the model names no known provider. */
  provider: string | null;
  state: WorkerState;
  permission?: boolean;
  at: number;
  latest: { at: number; index: number };
  pane8: string | null;
  sessionId: string | null;
  folder: string | null;
  /** Rooms: the member that launched it. */
  botId: string | null;
  /** Launch rows first, then notes, each in transcript order. */
  messageIds: string[];
  notes: Array<{ id: string; at: number; note: PaneNote }>;
};

const PROVIDERS: Array<[RegExp, string]> = [
  [/^script\b/i, "script"],
  [/\b(opus|sonnet|haiku|fable|claude)(?=\b|\d)/i, "claudeAgent"],
  [/\b(gpt|codex|astra|sol|terra|luna)(?=\b|\d)/i, "codex"],
  [/\b(gemini|carbon|neon|argon|hydrogen|flash)(?=\b|\d)/i, "geminiAgent"],
  [/\bgrok(?=\b|\d)/i, "grokAgent"],
  [/\b(muse|meta|llama|ember)(?=\b|\d)/i, "museAgent"],
  [/\bkimi(?=\b|\d)/i, "kimiAgent"],
  [/\bqwen(?=\b|\d)/i, "qwenAgent"],
];

export function workerProvider(model: string | null): string | null {
  if (!model) return null;
  return PROVIDERS.find(([pattern]) => pattern.test(model))?.[1] ?? null;
}

const EFFORT_RE = /^(?:(?:extra|x)[\s-]*high|minimal|low|medium|high|max|ultra|persistent)\b/;

/** Third label part, lowercased; `extra high` in any spelling reads as `xhigh`, and a trailing note like `high API` is dropped. */
function normalizeEffort(part: string | undefined, provider: string | null): string | null {
  const effort = EFFORT_RE.exec((part ?? "").trim().toLowerCase())?.[0];
  if (!effort) return null;
  if (effort === "ultra" || effort === "persistent") return provider === "codex" ? currentModelEffort(provider, effort) : null;
  return effort.endsWith("high") && effort !== "high" ? "xhigh" : effort;
}

export function parseWorkerLabel(label: string | null | undefined) {
  const [nick, model, effort] = (label ?? "").split("|").map((part) => part.trim());
  return { nick: nick || null, model: model || null, effort: normalizeEffort(effort, workerProvider(model || null)) };
}

const URGENCY = { waiting: 0, failed: 1, working: 2, done: 3, ended: 4 } satisfies Record<WorkerShownState, number>;

export function byUrgency<T extends { run: WorkerRun; state: WorkerShownState }>(a: T, b: T): number {
  return URGENCY[a.state] - URGENCY[b.state] || Number(a.run.provider === "script") - Number(b.run.provider === "script") || a.run.at - b.run.at;
}

/** Pane this run opens. A note-only run matches when one live id starts with its pane8. */
export function listedSessionId(run: { sessionId: string | null; pane8: string | null }, livePanes: ReadonlySet<string> | null): string | null {
  if (run.sessionId) return livePanes?.has(run.sessionId) ? run.sessionId : null;
  const pane8 = run.pane8;
  if (!livePanes || !pane8) return null;
  const matches = [...livePanes].filter((id) => id.startsWith(pane8));
  const [only, extra] = matches;
  return extra === undefined ? only ?? null : null;
}

type ShownLike = { run: WorkerRun; state: WorkerShownState };

/** Newest transcript run per live pane. */
function paneRuns<T extends ShownLike>(runs: readonly T[], livePanes: ReadonlySet<string>): Map<string, T> {
  const panes = new Map<string, T>();
  for (const shown of runs) {
    const sessionId = listedSessionId(shown.run, livePanes);
    if (!sessionId) continue;
    const held = panes.get(sessionId);
    const latest = shown.run.latest;
    if (!held || latest.at > held.run.latest.at || (latest.at === held.run.latest.at && latest.index > held.run.latest.index)) panes.set(sessionId, shown);
  }
  return panes;
}

/** Live panes in any state; one with no transcript run gets a working placeholder. Unknown liveness keeps today's working and waiting runs. Panes in `ended` list as ended. */
export function listedRuns(runs: readonly ShownLike[], livePanes: ReadonlySet<string> | null, labels?: ReadonlyMap<string, string>, ended?: ReadonlySet<string>): ShownLike[] {
  if (!livePanes) return runs.filter((shown) => shown.state === "working" || shown.state === "waiting").sort(byUrgency);
  const panes = paneRuns(runs, livePanes);
  const listed: ShownLike[] = [...panes].map(([sessionId, shown]) => (ended?.has(sessionId) ? { ...shown, state: "ended" } : shown));
  const claimed = new Set(panes.keys());
  for (const sessionId of livePanes) {
    if (claimed.has(sessionId)) continue;
    const pane8 = sessionId.slice(0, 8);
    const { nick, model, effort } = parseWorkerLabel(labels?.get(sessionId));
    listed.push({
      state: ended?.has(sessionId) ? "ended" : "working",
      run: { id: `pane:${sessionId}`, nick: nick ?? pane8, model, effort, provider: workerProvider(model), state: "working", at: Number.MAX_SAFE_INTEGER, latest: { at: 0, index: 0 }, pane8, sessionId, folder: null, botId: null, messageIds: [], notes: [] },
    });
  }
  return listed.sort(byUrgency);
}

type RosterPane = { sessionId: string; label?: string | null; exited?: boolean; changedAt?: number };

/** A terminal view's chip input from its own pane roster: exited panes stay listed so their last screen can still open. */
export function rosterChip(runs: readonly WorkerRun[], panes: readonly RosterPane[]) {
  const live = new Set(panes.filter((pane) => !pane.exited).map((pane) => pane.sessionId));
  const changedAt = new Map(panes.flatMap((pane) => (pane.changedAt ? [[pane.sessionId, pane.changedAt] as const] : [])));
  const shown = runs.map((run) => ({ run, state: shownState(run, live, changedAt) }));
  const livePanes = new Set(panes.map((pane) => pane.sessionId));
  const permissionPanes = new Set<string>();
  for (const { run, state } of shown) {
    const id = run.permission && state === "waiting" && listedSessionId(run, livePanes);
    if (id && live.has(id)) permissionPanes.add(id);
  }
  return {
    runs: shown, livePanes, permissionPanes,
    endedPanes: new Set(panes.filter((pane) => pane.exited).map((pane) => pane.sessionId)),
    paneLabels: new Map(panes.flatMap((pane) => (pane.label ? [[pane.sessionId, pane.label] as const] : []))),
  };
}

export function latestPaneRun(runs: readonly WorkerRun[], sessionId: string): WorkerRun | undefined {
  return paneRuns(runs.map((run) => ({ run, state: run.state })), new Set([sessionId])).get(sessionId)?.run;
}

/** The mark a pane's worker row shows: its transcript run's provider, else the label's model. */
export function paneProvider(runs: readonly WorkerRun[], sessionId: string, label: string | null | undefined): string | null {
  const run = latestPaneRun(runs, sessionId);
  return run ? run.provider : workerProvider(parseWorkerLabel(label).model);
}

/** Only informational notes may follow the row seen when Enter was pressed. */
export function unchangedSince(run: WorkerRun, messageId: string): boolean {
  if (run.messageIds.at(-1) === messageId) return true;
  const index = run.messageIds.lastIndexOf(messageId);
  if (index < 0) return false;
  const later = new Set(run.messageIds.slice(index + 1));
  for (const { id, note } of run.notes) if (later.has(id) && noteState(note) === null) later.delete(id);
  return later.size === 0;
}

/** True when the pane's run is still the one captured before a snapshot await. */
export function samePaneRun(before: WorkerRun | undefined, after: WorkerRun | undefined): boolean {
  if (!before || !after) return before === after;
  if (before.id !== after.id) return false;
  const last = before.messageIds.at(-1);
  if (last !== after.messageIds.at(-1)) return last !== undefined && unchangedSince(after, last);
  return before.latest.at === after.latest.at && before.latest.index === after.latest.index;
}

// Alerts a pane can move past on its own: a stall, a usage limit, an on-screen prompt.
const SCREEN_ALERTS = new Set(["stalled", "limit", "waiting"]);
// The stall watcher stamps a change on its next check, so the prompt behind a WAITING note can land just after the note.
const NOTE_SETTLE_MS = 30_000;

/** Live pane and note time of a failed run or a run waiting on one of those alerts. */
function screenWait(run: WorkerRun, livePanes: Set<string>): { sessionId: string; at: number } | null {
  if (run.permission) return null;
  const last = run.notes.findLast(({ note }) => !note.permission);
  if (!last || (run.state !== "failed" && (run.state !== "waiting" || !last.note.alert || !SCREEN_ALERTS.has(last.note.alert.kind)))) return null;
  const sessionId = listedSessionId(run, livePanes);
  return sessionId ? { sessionId, at: last.at } : null;
}

/** A live run still waits on a failure or alert its pane has not moved past, so fresh change times can still flip it. */
export function waitingOnScreen(runs: readonly WorkerRun[], livePanes: Set<string> | null, changedAt?: ReadonlyMap<string, number>): boolean {
  return livePanes !== null && runs.some((run) => screenWait(run, livePanes) !== null && shownState(run, livePanes, changedAt) === run.state);
}

export function shownState(run: WorkerRun, livePanes: Set<string> | null, changedAt?: ReadonlyMap<string, number>): WorkerShownState {
  if (!livePanes || run.state === "done") return run.state;
  const live = run.sessionId ? livePanes.has(run.sessionId) : run.pane8 ? [...livePanes].some((id) => id.startsWith(run.pane8!)) : true;
  const wait = screenWait(run, livePanes);
  if (wait && (changedAt?.get(wait.sessionId) ?? 0) > wait.at + NOTE_SETTLE_MS) return "working";
  return live || run.state === "failed" ? run.state : "ended";
}

/** Each run renders at its newest mounted message; null folds its other messages. */
export function workerAnchors<T extends { run: WorkerRun }>(workers: readonly T[], mounted: readonly WorkerMessage[]): Map<string, T | null> {
  const ids = mounted.map((m) => m.id).reverse();
  const at = new Map<string, T | null>();
  for (const shown of workers) {
    const anchor = ids.find((id) => shown.run.messageIds.includes(id));
    for (const id of shown.run.messageIds) at.set(id, id === anchor ? shown : null);
  }
  return at;
}

export function noteState(note: PaneNote): WorkerState | null {
  if (note.permission === "closed") return null;
  if (note.status === "done") return "done";
  if (note.status === "failed") return "failed";
  if (note.status === "blocked" || (note.alert && note.alert.kind !== "kept")) return "waiting";
  return "working";
}

/** One run per worker pane job, keyed by pane and nickname. */
export function workerRuns(messages: readonly WorkerMessage[], older: readonly WorkerMessage[] = []): WorkerRun[] {
  const transcript = older.length ? [...new Map([...older, ...messages].map((message) => [message.id, message])).values()].sort((a, b) => a.at - b.at) : messages;
  const runs = new Map<string, WorkerRun>();
  // newest run per pane, for notes that carry no nickname of their own
  const paneRun = new Map<string, WorkerRun>();
  const paneNotes = new Map<string, { at: number; index: number }>();
  const events = new Map<WorkerRun, Array<{ at: number; index: number; state: WorkerState; launch?: boolean; resume?: boolean; permission?: boolean }>>();
  const launches = new Map<WorkerRun, number>();
  const add = (key: string, seed: Omit<WorkerRun, "id" | "state" | "latest" | "messageIds" | "notes">, index: number): WorkerRun => {
    let run = runs.get(key);
    if (!run) {
      run = { ...seed, id: key, state: "working", latest: { at: seed.at, index }, messageIds: [], notes: [] };
      runs.set(key, run);
      events.set(run, []);
    }
    if (seed.at > run.latest.at || (seed.at === run.latest.at && index > run.latest.index)) run.latest = { at: seed.at, index };
    if (seed.pane8) paneRun.set(`${seed.botId ?? ""}:${seed.pane8}`, run);
    return run;
  };
  transcript.forEach((message, index) => {
    const botId = message.from?.botId ?? null;
    if (message.kind === "launch") {
      const [header = "", ...details] = (message.text ?? "").split("\n");
      const field = (name: string) => details.find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2).trim() || null;
      const resumed = header.startsWith("Resumed ");
      const label = field("Label") ?? header.replace(/^(?:Launched|Resumed) /, "");
      const { nick, model, effort } = parseWorkerLabel(label);
      const sessionId = field("Session");
      const pane8 = sessionId?.slice(0, 8) ?? null;
      const name = nick ?? pane8 ?? "pane";
      const key = pane8 ? `${botId ?? ""}:${pane8}:${name.toLowerCase()}` : message.id;
      const run = add(key, { nick: name, model, effort, provider: workerProvider(model), at: message.at, pane8, sessionId, folder: field("Working folder"), botId }, index);
      run.sessionId ??= sessionId;
      run.folder ??= field("Working folder");
      if (resumed) {
        run.messageIds.push(message.id);
        const submitted = field("Submitted");
        const parsed = submitted && /^\d{1,16}$/.test(submitted) ? Number(submitted) : Number.NaN;
        // The row can land after the report; order it by when the line was submitted.
        events.get(run)!.push({ at: Number.isSafeInteger(parsed) ? parsed : message.at, index, state: "working", resume: true });
        return;
      }
      const launched = launches.get(run) ?? 0;
      run.messageIds.splice(launched, 0, message.id);
      launches.set(run, launched + 1);
      run.at = Math.min(run.at, message.at);
      events.get(run)!.push({ at: message.at, index, state: "working", launch: true });
      return;
    }
    if (message.kind !== "note" || !message.text) return;
    const note = parsePaneNote(message.text);
    if (!note.pane8) return;
    if (message.workerPermission) {
      note.permission = message.workerPermission;
      if (note.permission === "open") note.alert = { kind: "waiting" };
    }
    const labelled = parseWorkerLabel(note.label);
    // A restart note lists several dead panes, so it is Wink's own row, not its first pane's.
    const nick = note.alert?.kind === "restarted" ? "Wink" : note.nick ?? (paneRun.get(`${botId ?? ""}:${note.pane8}`)?.nick || labelled.nick || note.pane8);
    const key = `${botId ?? ""}:${note.pane8}:${nick.toLowerCase()}`;
    const run = add(key, { nick, model: labelled.model, effort: labelled.effort, provider: workerProvider(labelled.model), at: message.at, pane8: note.pane8, sessionId: null, folder: null, botId }, index);
    run.messageIds.push(message.id);
    run.notes.push({ id: message.id, at: message.at, note });
    // Closing a wait defaults to working only when the run has no report.
    events.get(run)!.push({ at: message.at, index, state: noteState(note) ?? "working", permission: !!note.permission });
    if (note.permission) return;
    const pane = `${botId ?? ""}:${note.pane8}`;
    const newest = paneNotes.get(pane);
    if (!newest || message.at > newest.at || (message.at === newest.at && index > newest.index)) paneNotes.set(pane, { at: message.at, index });
  });
  for (const [run, list] of events) {
    const noted = run.pane8 ? paneNotes.get(`${run.botId ?? ""}:${run.pane8}`) : undefined;
    const pending = list.filter((event) => !event.resume || !noted || event.at > noted.at || (event.at === noted.at && event.index >= noted.index));
    if (!pending.length) {
      runs.delete(run.id);
      continue;
    }
    // A fast pane's final report can land before its launch note.
    const reported = run.notes.some(({ note }) => note.status && !note.permission);
    const updates = reported ? pending.filter((event) => !event.launch && !event.permission) : pending;
    run.state = updates.reduce((newest, event) => (event.at > newest.at || (event.at === newest.at && event.index > newest.index) ? event : newest)).state;
    run.notes.sort((a, b) => a.at - b.at);
    const last = run.notes.findLast(({ note }) => note.permission);
    if (last?.note.permission === "open" && !pending.some(event => event.resume && event.at >= last.at)) {
      run.permission = true;
      run.state = "waiting";
    }
  }
  return [...runs.values()];
}
