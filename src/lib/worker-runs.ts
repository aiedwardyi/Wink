import type { Message } from "../../server/store.ts";
import { parsePaneNote, type PaneNote } from "../../shared/pane-note.ts";
import { currentModelEffort } from "../../shared/model-effort.ts";

type WorkerMessage = Pick<Message, "id" | "at" | "role" | "kind" | "text" | "from" | "workerPermission" | "workerSessionId" | "verify" | "roomEcho" | "parentId" | "queuedReport" | "workerPermissionSettled"> & {
  workerSessionMatch?: "inferred" | "ambiguous";
};

type Submission = { submittedAt: number; afterMessageId?: string };

export type WorkerState = "working" | "waiting" | "failed" | "done";
export type WorkerShownState = WorkerState | "starting" | "ended";

export type WorkerRun = {
  helper?: import("./helper-record.ts").HelperRecord;
  /** New chat launches stay in transcript order, including closed terminals. */
  keepInList?: boolean;
  id: string;
  nick: string;
  /** The MODEL part of a `NICK | MODEL | EFFORT` label. */
  model: string | null;
  /** The EFFORT part, lowercased; null when the label names no known effort. */
  effort: string | null;
  /** A ProviderMark driver kind, "script", or null when the model names no known provider. */
  provider: string | null;
  state: WorkerShownState;
  permission?: boolean;
  ambiguous?: boolean;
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

const URGENCY = { waiting: 0, failed: 1, starting: 2, working: 2, done: 3, ended: 4 } satisfies Record<WorkerShownState, number>;

export function byUrgency<T extends { run: WorkerRun; state: WorkerShownState }>(a: T, b: T): number {
  return URGENCY[a.state] - URGENCY[b.state] || Number(a.run.provider === "script") - Number(b.run.provider === "script") || a.run.at - b.run.at;
}

function panePrefixes(ids: ReadonlySet<string>) {
  const lengths = new Map<number, Map<string, string | null>>();
  return (prefix: string) => {
    let index = lengths.get(prefix.length);
    if (!index) {
      index = new Map();
      for (const id of ids) recordUnique(index, id.slice(0, prefix.length), id);
      lengths.set(prefix.length, index);
    }
    return index.get(prefix);
  };
}

/** Pane this run opens. A note-only run matches when one live id starts with its pane8. */
export function listedSessionId(run: Pick<WorkerRun, "sessionId" | "pane8" | "ambiguous">, livePanes: ReadonlySet<string> | null, lookup?: ReturnType<typeof panePrefixes>): string | null {
  if (run.ambiguous) return null;
  if (run.sessionId) return livePanes?.has(run.sessionId) ? run.sessionId : null;
  const pane8 = run.pane8;
  if (!livePanes || !pane8) return null;
  return (lookup ?? panePrefixes(livePanes))(pane8) ?? null;
}

type ShownLike = { run: WorkerRun; state: WorkerShownState };

/** Newest transcript run per live pane. */
function paneRuns<T extends ShownLike>(runs: readonly T[], livePanes: ReadonlySet<string>, unresolved?: ShownLike[]): Map<string, T> {
  const panes = new Map<string, T>();
  const lookup = panePrefixes(livePanes);
  for (const shown of runs) {
    const sessionId = listedSessionId(shown.run, livePanes, lookup);
    if (!sessionId) {
      // A shared prefix can show a wait, but cannot offer a pane action.
      if (unresolved && shown.run.permission && !shown.run.sessionId && shown.state === "waiting" && shown.run.pane8 && lookup(shown.run.pane8) !== undefined) {
        unresolved.push(shown);
      }
      continue;
    }
    const held = panes.get(sessionId);
    if (held && held.run.botId === shown.run.botId && held.run.sessionId === shown.run.sessionId && !!held.run.permission !== !!shown.run.permission) {
      if (shown.run.permission) panes.set(sessionId, shown);
      continue;
    }
    const latest = shown.run.latest;
    if (!held || latest.at > held.run.latest.at || (latest.at === held.run.latest.at && latest.index > held.run.latest.index)) panes.set(sessionId, shown);
  }
  return panes;
}

/** Live panes in any state; one with no transcript run gets a working placeholder. Unknown liveness keeps today's working and waiting runs. Panes in `ended` list as ended. */
export function listedRuns(runs: readonly ShownLike[], livePanes: ReadonlySet<string> | null, labels?: ReadonlyMap<string, string>, ended?: ReadonlySet<string>): ShownLike[] {
  if (runs.length && runs.every(({ run }) => run.keepInList || run.helper)) return runs.filter(({ run }) => run.keepInList);
  if (!livePanes) return runs.filter((shown) => shown.state === "working" || shown.state === "waiting").sort(byUrgency);
  const listed: ShownLike[] = [];
  const panes = paneRuns(runs, livePanes, listed);
  for (const [sessionId, shown] of panes) {
    const run = shown.run.sessionId ? shown.run : { ...shown.run, sessionId };
    const state = ended?.has(sessionId) ? "ended" : shown.state;
    listed.push(run === shown.run && state === shown.state ? shown : { run, state });
  }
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
  const shown = shownWorkers(runs, live, changedAt);
  const livePanes = new Set(panes.map((pane) => pane.sessionId));
  const listed = panePrefixes(livePanes);
  const permissionPanes = new Set<string>();
  for (const { run, state } of shown) {
    const id = run.permission && state === "waiting" && listedSessionId(run, livePanes, listed);
    if (id && live.has(id)) permissionPanes.add(id);
  }
  return {
    runs: shown, livePanes, permissionPanes,
    endedPanes: new Set(panes.filter((pane) => pane.exited).map((pane) => pane.sessionId)),
    paneLabels: new Map(panes.flatMap((pane) => (pane.label ? [[pane.sessionId, pane.label] as const] : []))),
  };
}

export function latestPaneRuns(runs: readonly WorkerRun[], sessions: ReadonlySet<string>) {
  return paneRuns(runs.map((run) => ({ run, state: run.state })), sessions);
}

export function latestPaneRun(runs: readonly WorkerRun[], sessionId: string): WorkerRun | undefined {
  return latestPaneRuns(runs, new Set([sessionId])).get(sessionId)?.run;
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
function screenWait(run: WorkerRun, livePanes: Set<string>, lookup: ReturnType<typeof panePrefixes>): { sessionId: string; at: number } | null {
  if (run.permission) return null;
  const last = run.notes.findLast(({ note }) => !note.permission && noteState(note) !== null);
  if (!last || (run.state !== "failed" && (run.state !== "waiting" || !last.note.alert || !SCREEN_ALERTS.has(last.note.alert.kind)))) return null;
  const sessionId = listedSessionId(run, livePanes, lookup);
  return sessionId ? { sessionId, at: last.at } : null;
}

/** A live run still waits on a failure or alert its pane has not moved past, so fresh change times can still flip it. */
export function waitingOnScreen(runs: readonly WorkerRun[], livePanes: Set<string> | null, changedAt?: ReadonlyMap<string, number>): boolean {
  if (!livePanes) return false;
  const lookup = panePrefixes(livePanes);
  return runs.some((run) => screenWait(run, livePanes, lookup) !== null && shownState(run, livePanes, changedAt, lookup) === run.state);
}

export function shownState(run: WorkerRun, livePanes: Set<string> | null, changedAt?: ReadonlyMap<string, number>, lookup?: ReturnType<typeof panePrefixes>): WorkerShownState {
  if (!livePanes || run.state === "done") return run.state;
  lookup ??= panePrefixes(livePanes);
  const live = run.sessionId ? livePanes.has(run.sessionId) : !run.pane8 || lookup(run.pane8) !== undefined;
  const wait = screenWait(run, livePanes, lookup);
  if (wait && (changedAt?.get(wait.sessionId) ?? 0) > wait.at + NOTE_SETTLE_MS) return "working";
  return live || run.state === "failed" ? run.state : "ended";
}

export function shownWorkers(runs: readonly WorkerRun[], livePanes: Set<string> | null, changedAt?: ReadonlyMap<string, number>) {
  const lookup = livePanes ? panePrefixes(livePanes) : undefined;
  return runs.map(run => ({ run, state: shownState(run, livePanes, changedAt, lookup) }));
}

/** Each run renders at its newest mounted message; null folds its other messages. */
export function workerAnchors<T extends { run: WorkerRun }>(workers: readonly T[], mounted: readonly WorkerMessage[]): Map<string, T | null> {
  const positions = new Map(mounted.map((message, index) => [message.id, index]));
  const at = new Map<string, T | null>();
  for (const shown of workers) {
    let anchor = -1;
    for (const id of shown.run.messageIds) {
      anchor = Math.max(anchor, positions.get(id) ?? -1);
      at.set(id, null);
    }
    if (anchor >= 0) at.set(mounted[anchor]!.id, shown);
  }
  return at;
}

export function noteState(note: PaneNote): WorkerState | null {
  if (note.permission === "closed") return null;
  if (note.status === "done") return "done";
  if (note.status === "failed") return "failed";
  if (note.status === "blocked" || (note.alert && note.alert.kind !== "kept")) return "waiting";
  return null;
}

export function parseWorkerLaunch(message: Pick<WorkerMessage, "text" | "at">) {
  const [header = "", ...details] = (message.text ?? "").split("\n");
  const field = (name: string) => details.find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2).trim() || null;
  const label = field("Label") ?? header.replace(/^(?:Launched|Resumed) /, "");
  const sessionId = field("Session");
  const submitted = field("Submitted");
  const parsed = submitted && /^\d{1,16}$/.test(submitted) ? Number(submitted) : Number.NaN;
  // A resume row can land after the report it prompted.
  const resumedAt = header.startsWith("Resumed ") ? (Number.isSafeInteger(parsed) ? parsed : message.at) : undefined;
  return { label, sessionId, pane8: sessionId?.slice(0, 8) ?? null, folder: field("Working folder"), resumedAt, submitted: Number.isSafeInteger(parsed) };
}

type WorkerEvent = { at: number; index: number; state: WorkerState; launch?: boolean; resume?: boolean; permission?: PaneNote["permission"] };
const newestEvent = (a: WorkerEvent, b: WorkerEvent) => b.at > a.at || (b.at === a.at && b.index > a.index) ? b : a;

type Launch = ReturnType<typeof parseWorkerLaunch>;

function recordUnique(index: Map<string, string | null>, key: string, value: string) {
  if (!index.has(key)) index.set(key, value);
  else if (index.get(key) !== value) index.set(key, null);
}

type WorkerRow = {
  message: WorkerMessage;
  index: number;
  at: number;
  pane: string;
  name?: string;
  sessionId?: string | null;
  label?: string;
  launch?: Launch;
  note?: PaneNote;
  settled?: "resolved" | "superseded";
  ambiguous?: boolean;
};

const eventOrder = (a: WorkerRow, b: WorkerRow) => a.at - b.at || a.index - b.index;

/** Resolve one owner's prefix. Only full session identities outlive a permission cycle. */
function resolvePermissions(events: WorkerRow[], projected: ReadonlySet<string>) {
  const known = new Map<string, string | null>();
  const active = new Set<WorkerRow>();
  let unpaired: string | null | undefined;
  let competing = false;
  const remember = (ids: Map<string, string | null>, row: WorkerRow) => {
    if (!row.sessionId) return;
    recordUnique(ids, "", row.sessionId);
    if (row.name) recordUnique(ids, row.name, row.sessionId);
  };
  const identify = (row: WorkerRow) => {
    if (!row.name || known.size <= 1) return known.get("");
    return known.get(row.name);
  };
  const launches = new Map<string, string | null>();
  const first = new Map<string, WorkerRow>();
  for (const row of events) {
    if (row.sessionId && !first.has(row.sessionId)) first.set(row.sessionId, row);
    if (row.launch) remember(launches, row);
    // A late legacy close may already have seen two indistinguishable launches.
    if (row.message.workerPermission === "closed" && !row.sessionId && launches.get(row.name ?? "") === null) row.ambiguous = true;
  }

  for (const row of events.sort(eventOrder)) {
    const { message, name, launch } = row;
    // A paged request carries its own identity, not evidence for a later request.
    if (!projected.has(message.id)) remember(known, row);
    if (launch && launch.resumedAt === undefined) {
      if (unpaired === undefined) unpaired = row.sessionId;
      else if (unpaired !== row.sessionId) unpaired = null;
      continue;
    }
    if (message.workerPermission === "open") {
      if (row.sessionId === undefined) {
        row.sessionId = identify(row);
        if (row.sessionId === null && unpaired) row.sessionId = unpaired;
      }
      if (row.sessionId === unpaired) unpaired = undefined;
      if (!active.size) competing = false;
      for (const prior of active) {
        const same = row.sessionId ? prior.sessionId === row.sessionId
          : row.sessionId === undefined && prior.sessionId === undefined && prior.name === name;
        if (same) {
          prior.settled = "superseded";
          active.delete(prior);
        } else if (prior.name && name && prior.name !== name) competing = true;
      }
      active.add(row);
      continue;
    }

    const id = row.sessionId === undefined ? identify(row) : row.sessionId;
    if (launch || id === unpaired) unpaired = undefined;
    let candidates: WorkerRow[] = [];
    for (const open of active) {
      if (open.sessionId === null || (open.ambiguous && !row.sessionId)) continue;
      if (open.sessionId && row.sessionId) {
        if (open.sessionId === row.sessionId) candidates.push(open);
        continue;
      }
      if (open.name && name && open.name !== name) continue;
      if (open.sessionId && id && open.sessionId !== id) continue;
      if (!open.sessionId && id && identify(open) !== id && (known.get("") !== id || name)) continue;
      // A resume without a submission timestamp cannot disambiguate later prefix reuse.
      if (launch && !launch.submitted && !open.sessionId && launches.get(open.name ?? "") === null) continue;
      candidates.push(open);
    }
    if (!candidates.length) {
      if (active.size && !id && name) competing = true;
      row.sessionId = row.ambiguous || (active.size && !id) ? null : id;
      continue;
    }
    if (id && !name && competing) {
      const exact = candidates.filter(open => open.sessionId === id);
      if (exact.length) candidates = exact;
    }
    const distinct = new Set(candidates.map(open => open.sessionId).filter(Boolean));
    if (id === null || row.ambiguous || distinct.size > 1 || (!name && competing && !distinct.size)) {
      for (const open of candidates) open.ambiguous = true;
      continue;
    }
    const last = candidates.at(-1)!;
    const session = id ?? last.sessionId;
    const label = candidates.find(open => open.note?.label)?.note?.label ?? row.note?.label ?? undefined;
    row.sessionId = session;
    row.label = label;
    for (const open of candidates) {
      open.sessionId = session;
      open.label = label;
      open.settled = open === last && !launch ? "resolved" : "superseded";
      active.delete(open);
    }
  }

  const current = new Map<string, WorkerRow>();
  for (const open of active) {
    if (open.ambiguous) open.sessionId = null;
    if (open.sessionId === undefined) open.sessionId = identify(open) ?? (competing || known.size ? null : undefined);
    if (open.sessionId === null) continue;
    const evidence = open.sessionId && first.get(open.sessionId);
    // A delayed resume cannot identify a request made after Enter.
    if (evidence && evidence.launch?.resumedAt !== undefined && evidence.index > open.index && evidence.at < open.at) open.sessionId = undefined;
    const key = open.sessionId ?? "";
    const prior = current.get(key);
    if (prior) prior.settled = "superseded";
    current.set(key, open);
  }
}

/** Resolve permission cycles in event order, retaining transcript order for display and receipts. */
export function workerTimeline(messages: readonly WorkerMessage[], startIndex = 0, projected: ReadonlySet<string> = new Set(), pending?: Submission) {
  const rows: WorkerRow[] = [];
  const panes = new Map<string, WorkerRow[]>();
  const completions = new Map<string, Map<string, number>>();
  const unique = new Map<string, string | null>();
  const byName = new Map<string, string | null>();
  const latest = new Map<string, Launch>();
  messages.forEach((message, index) => {
    if (index < startIndex && message.kind !== "launch" && !message.workerPermission) return;
    if (message.role !== "bot" || message.verify || message.roomEcho) return;
    const launch = message.kind === "launch" ? parseWorkerLaunch(message) : undefined;
    const note = message.kind === "note" && message.text ? parsePaneNote(message.text) : undefined;
    const turnEnded = message.queuedReport?.turnEnded && !message.workerSessionMatch && message.workerSessionId && note?.pane8 === message.workerSessionId.slice(0, 8);
    if (turnEnded && note && !note.status && !note.alert && !note.snag && !message.workerPermission) note.status = "done";
    if (note?.status && message.queuedReport?.historical && !message.workerPermission) {
      // Keep the delivered note with the current run without changing its status.
      note.status = null;
      note.nick = null;
    }
    const prefix = launch?.pane8 ?? note?.pane8;
    if (!prefix && !launch) return;
    const member = message.from?.botId ?? "";
    const pane = `${member}:${prefix}`;
    const sessionId = launch?.sessionId ?? message.workerSessionId;
    const scoped = note?.status && !message.workerPermission && sessionId && message.workerSessionMatch !== "inferred" && note.pane8 === sessionId.slice(0, 8);
    const sentAt = scoped ? message.queuedReport?.sentAt : undefined;
    // An outbox receipt crossing Enter wasn't part of the run the user saw.
    if (pending && sentAt !== undefined && sentAt < pending.submittedAt && message.at >= pending.submittedAt && message.id !== pending.afterMessageId) return;
    const name = parseWorkerLabel(launch?.label ?? note?.label).nick?.toLowerCase();
    const row: WorkerRow = { message, index, at: launch?.resumedAt ?? sentAt ?? message.at, pane, name, launch, note, sessionId };
    if (message.workerSessionMatch === "ambiguous") row.ambiguous = true;
    if (launch || message.workerPermission) {
      const events = panes.get(pane);
      if (events) events.push(row);
      else panes.set(pane, [row]);
    }
    // Only an authenticated completion can retire a wait. Do not infer
    // permission changes from a label, a prefix or a historical delivery.
    if (scoped && note.status === "done" && !turnEnded) {
      const times = completions.get(pane) ?? new Map<string, number>();
      times.set(sessionId, Math.max(times.get(sessionId) ?? 0, row.at));
      completions.set(pane, times);
    }
    // A cached report can be the only full ID left for a following plain
    // note. The permission resolver above uses only launches and requests.
    if (sessionId && (launch || message.workerPermission || note?.status)) {
      recordUnique(unique, pane, sessionId);
      if (name) recordUnique(byName, `${pane}:${name}`, sessionId);
    } else if (!message.workerPermission && sessionId === undefined) {
      row.sessionId = (name ? byName.get(`${pane}:${name}`) : undefined) ?? unique.get(pane);
    }
    if (launch && sessionId) {
      const key = `${member}:${sessionId}`;
      const last = latest.get(key);
      if (!last || (launch.resumedAt ?? 0) >= (last.resumedAt ?? 0)) latest.set(key, launch);
    }
    if (index >= startIndex) rows.push(row);
  });
  for (const events of panes.values()) resolvePermissions(events, projected);
  for (const row of rows) {
    const { message, pane } = row;
    if (message.workerPermission === "open" && message.workerSessionId && message.workerSessionMatch !== "inferred" && (completions.get(pane)?.get(message.workerSessionId) ?? 0) > row.at) {
      row.settled = "superseded";
    }
    if (!message.workerPermission && row.sessionId === undefined) row.sessionId = unique.get(pane);
    if (row.sessionId) {
      row.pane = `${message.from?.botId ?? ""}:${row.sessionId}`;
      row.label = latest.get(row.pane)?.label ?? row.label;
    } else {
      row.pane = row.sessionId === null && message.workerPermission ? `${pane}:?:${message.id}` : `${pane}:?`;
    }
  }
  return rows;
}

function projectedTimeline(messages: readonly WorkerMessage[], older?: readonly WorkerMessage[], pending?: Submission) {
  const projectedIds = new Set<string>();
  let transcript = messages;
  if (older?.length) {
    const prior = new Map<string, WorkerMessage>();
    for (const row of older) if (prior.get(row.id)?.workerSessionId === undefined) prior.set(row.id, row);
    const visible = messages.map<WorkerMessage>(message => {
      const projected = prior.get(message.id);
      prior.delete(message.id);
      if (message.workerPermission === "open" && projected?.workerPermission === "open" && projected.from?.botId === message.from?.botId) {
        if (message.workerSessionId === undefined && projected.workerSessionId !== undefined) {
          projectedIds.add(message.id);
          return { ...message, workerSessionId: projected.workerSessionId, workerSessionMatch: projected.workerSessionMatch };
        }
        if (projected.workerSessionMatch === "ambiguous" && message.workerSessionId === projected.workerSessionId) return { ...message, workerSessionMatch: "ambiguous" };
      }
      return message;
    });
    for (const row of prior.values()) if (row.workerPermission === "open") projectedIds.add(row.id);
    transcript = [...prior.values()].sort((a, b) => a.at - b.at).concat(visible);
  }
  const snapshot = older && new Set(older.filter(row => row.workerPermission === "open").map(row => row.id));
  // Older pages only identify the first row as part of the original cut.
  const boundary = messages[0]?.parentId ? messages[0] : undefined;
  const rows = workerTimeline(transcript, 0, projectedIds, pending);
  for (const row of rows) {
    const { message } = row;
    if (message.workerPermission !== "open" || row.settled) continue;
    if ((message.workerPermissionSettled || snapshot && message.id === boundary?.id) && !snapshot?.has(message.id)) {
      row.settled = "superseded";
    }
  }
  return rows;
}

/** Bound status history separately from the exact set of outstanding requests. */
export const WORKER_STATUS_LIMIT = 200;

// Only an original full ID can settle a wait. Keep it even when a legacy close disabled pane actions.
function projectedSession({ message, sessionId, ambiguous }: WorkerRow): Pick<WorkerMessage, "workerSessionId" | "workerSessionMatch"> {
  if (message.workerSessionId && message.workerSessionMatch !== "inferred") {
    if (ambiguous) return { workerSessionId: message.workerSessionId, workerSessionMatch: "ambiguous" };
    return { workerSessionId: message.workerSessionId };
  }
  return sessionId ? { workerSessionId: sessionId, workerSessionMatch: "inferred" } : { workerSessionId: sessionId };
}

/** Project the current branch before its close, resume or report drops out of a page or cached tail. */
export function workerProjection(messages: readonly WorkerMessage[], older?: readonly WorkerMessage[], settledIds?: Set<string>) {
  const open: WorkerMessage[] = [];
  const latest = new Map<string, WorkerRow>();
  for (const row of projectedTimeline(messages, older)) {
    const { message, sessionId, settled, pane, note, launch } = row;
    if (message.workerPermission) {
      if (message.workerPermission === "open") {
        if (settled) settledIds?.add(message.id);
        else open.push(sessionId === undefined ? message : { ...message, ...projectedSession(row) });
      }
      continue;
    }
    if (launch?.resumedAt === undefined && !note?.status) continue;
    // A tied event later in the transcript wins, as it does in workerRuns.
    if ((latest.get(pane)?.at ?? -1) <= row.at) latest.set(pane, row);
  }
  const reports = [...latest.values()].filter(row => row.note?.status);
  if (reports.length > WORKER_STATUS_LIMIT) reports.sort((a, b) => a.at - b.at || a.index - b.index);
  for (const row of reports.slice(-WORKER_STATUS_LIMIT)) {
    const { id, at, text, from, queuedReport } = row.message;
    open.push({ id, at, role: "bot", kind: "note", text: text?.split("\n", 1)[0], ...projectedSession(row), from, queuedReport });
  }
  return open;
}

/** One run per worker pane job, keyed by pane and nickname. */
export function workerRuns(messages: readonly WorkerMessage[], older?: readonly WorkerMessage[], pending?: Submission): WorkerRun[] {
  const runs = new Map<string, WorkerRun>();
  // newest run per pane, for notes that carry no nickname of their own
  const paneRun = new Map<string, WorkerRun>();
  const paneNotes = new Map<string, { at: number; index: number }>();
  const paneByRun = new Map<WorkerRun, string>();
  const events = new Map<WorkerRun, WorkerEvent[]>();
  const launches = new Map<WorkerRun, string[]>();
  const add = (pane: string, key: string, seed: Omit<WorkerRun, "id" | "state" | "latest" | "messageIds" | "notes">, index: number, rank = true): WorkerRun => {
    let run = runs.get(key);
    if (!run) {
      run = { ...seed, id: key, state: "working", latest: { at: 0, index: -1 }, messageIds: [], notes: [] };
      runs.set(key, run);
      events.set(run, []);
      paneByRun.set(run, pane);
    }
    // Rank a resolved wait at its opening. Its close cannot overtake a newer report.
    if (!rank) return run;
    if (seed.at > run.latest.at || (seed.at === run.latest.at && index > run.latest.index)) run.latest = { at: seed.at, index };
    // A delayed report for a previous job cannot claim the next progress note.
    if (seed.pane8 && (paneRun.get(pane)?.latest.at ?? -1) <= seed.at) paneRun.set(pane, run);
    return run;
  };
  projectedTimeline(messages, older, pending).forEach(({ message, index, at, pane, sessionId, launch, note, label, settled }) => {
    const botId = message.from?.botId ?? null;
    if (launch) {
      const { label, sessionId, pane8, folder, resumedAt } = launch;
      const { nick, model, effort } = parseWorkerLabel(label);
      const name = nick ?? pane8 ?? "pane";
      const key = pane8 ? `${pane}:${name.toLowerCase()}` : message.id;
      const run = add(pane, key, { nick: name, model, effort, provider: workerProvider(model), at: resumedAt ?? message.at, pane8, sessionId, folder, botId }, index);
      run.folder ??= folder;
      if (resumedAt !== undefined) {
        run.messageIds.push(message.id);
        events.get(run)!.push({ at: resumedAt, index, state: "working", resume: true });
        return;
      }
      const launched = launches.get(run);
      if (launched) launched.push(message.id);
      else launches.set(run, [message.id]);
      run.at = Math.min(run.at, message.at);
      events.get(run)!.push({ at: message.at, index, state: "working", launch: true });
      return;
    }
    if (!note?.pane8) return;
    if (message.workerPermission) {
      note.permission = message.workerPermission;
      if (note.permission === "open") note.alert = { kind: "waiting" };
    }
    const previous = paneRun.get(pane);
    const labelled = parseWorkerLabel(note.permission ? label ?? note.label : note.label ?? label);
    const job = note.permission ? labelled.nick : previous?.nick ?? labelled.nick;
    // A restart note lists several dead panes, so it is Wink's own row, not its first pane's.
    const nick = note.alert?.kind === "restarted" ? "Wink" : note.nick ?? job ?? note.pane8;
    const key = `${pane}:${nick.toLowerCase()}`;
    const waiting = note.permission === "open" && !settled;
    const run = add(pane, key, { nick, model: labelled.model, effort: labelled.effort, provider: workerProvider(labelled.model), at, pane8: note.pane8, sessionId: sessionId ?? null, folder: null, botId }, index, !note.permission || waiting || settled === "resolved");
    if (waiting) run.permission = true;
    if (note.permission && sessionId === null) run.ambiguous = true;
    run.messageIds.push(message.id);
    run.notes.push({ id: message.id, at, note });
    const state = note.permission ? "working" : noteState(note);
    if (!state) return;
    // Closing a wait defaults to working only when the run has no report.
    events.get(run)!.push({ at, index, state, permission: note.permission });
    if (note.permission) return;
    const newest = paneNotes.get(pane);
    if (!newest || at > newest.at || (at === newest.at && index > newest.index)) paneNotes.set(pane, { at, index });
  });
  for (const [run, list] of events) {
    const launched = launches.get(run);
    if (launched) run.messageIds = launched.concat(run.messageIds);
    run.notes.sort((a, b) => a.at - b.at);
    if (!list.length) continue;
    const noted = paneNotes.get(paneByRun.get(run)!);
    const current = list.filter((event) => !event.resume || !noted || event.at > noted.at || (event.at === noted.at && event.index >= noted.index));
    if (!current.length) {
      runs.delete(run.id);
      continue;
    }
    // A fast pane's final report can land before its launch note.
    const reported = run.notes.some(({ note }) => note.status && !note.permission);
    const updates = reported ? current.filter((event) => !event.launch && !event.permission) : current;
    run.state = updates.reduce(newestEvent).state;
    if (run.permission) run.state = "waiting";
  }
  return [...runs.values()];
}
