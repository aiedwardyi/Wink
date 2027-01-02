import type { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";

import { fillWorkerSteps, messageDatabase } from "./message-db.ts";
import type { HelperActivity } from "../shared/helper-job.ts";
import type { Message, Store } from "./store.ts";
import { openLaunches, paneLaunch, unfinishedLaunches, unmarkedLaunches } from "./worker-permissions.ts";
import type { PaneCounts } from "./terminal-snapshot.ts";
import { parseWorkerLaunch } from "../src/lib/worker-runs.ts";
import type { OpenPanes, PaneRequest } from "./worker-panes.ts";
import type { WorkerTurnResolver } from "./worker-turn.ts";

interface PaneDeps {
  store?: Pick<Store, "activeLeaf" | "patchRow">;
  caller(token: string): { botId: string; threadId: string; webhook?: true } | undefined;
  resolve: WorkerTurnResolver;
  /** Whether this PC, not another one of the owner's, launched the row's pane. */
  launchedHere?(threadId: string): (row: Message) => boolean;
  /** Puts a launch row in the chat for a pane a restart opened again. */
  launched?(botId: string, threadId: string, pane: string): Promise<unknown>;
  /** A restart left panes of this chat running. */
  kept?(threadId: string): void;
  room(slot: string): string;
  ask?(slot: string): string | undefined;
  /** The chat row this turn answers. */
  line?(slot: string): string | undefined;
  /** Whether someone else had a part in the bot's turn in this chat. */
  guest?(botId: string, room: string): boolean;
  /** Whether this turn runs on the owner's own request. */
  asked?(botId: string, slot: string): boolean;
  /** Whether only the owner is behind this turn. */
  asOwner?(botId: string, slot: string): boolean;
}

const ready = new WeakSet<DatabaseSync>();

function database() {
  const db = messageDatabase();
  if (ready.has(db)) return db;
  db.exec("CREATE TABLE IF NOT EXISTS pane_origins (pane TEXT PRIMARY KEY, bot TEXT NOT NULL, thread TEXT NOT NULL, ask TEXT)");
  db.exec("CREATE TABLE IF NOT EXISTS pane_starts (pane TEXT PRIMARY KEY, at INTEGER NOT NULL)");
  db.exec("CREATE TABLE IF NOT EXISTS webhook_panes (pane TEXT PRIMARY KEY, bot TEXT NOT NULL)");
  db.exec("CREATE TABLE IF NOT EXISTS stopped_panes (pane TEXT PRIMARY KEY, bot TEXT NOT NULL)");
  db.exec("CREATE TABLE IF NOT EXISTS own_panes (pane TEXT PRIMARY KEY, bot TEXT NOT NULL)");
  db.exec("CREATE TABLE IF NOT EXISTS owner_panes (pane TEXT PRIMARY KEY, bot TEXT NOT NULL)");
  db.exec("CREATE TABLE IF NOT EXISTS guest_panes (pane TEXT PRIMARY KEY, bot TEXT NOT NULL, at INTEGER NOT NULL)");
  db.exec("CREATE TABLE IF NOT EXISTS pane_lines (pane TEXT PRIMARY KEY, line TEXT NOT NULL)");
  db.exec("CREATE INDEX IF NOT EXISTS pane_lines_by_line ON pane_lines (line, pane)");
  db.exec("CREATE TABLE IF NOT EXISTS pane_askers (pane TEXT PRIMARY KEY, ask TEXT)");
  // an open transaction can still take the tables back
  if (!db.isTransaction) ready.add(db);
  return db;
}

/** Whether someone else's turn gave any of these panes work since its last report. */
export function guestPanes(bot: string, panes: readonly string[]): boolean {
  const query = database().prepare("SELECT 1 FROM guest_panes WHERE pane = ? AND bot = ?");
  return panes.some((pane) => query.get(pane, bot));
}

/** Whether only the owner's own requests ever gave these panes work. A pane without a row doesn't count. */
export function ownPanes(bot: string, panes: readonly string[]): boolean {
  const query = database().prepare("SELECT 1 FROM own_panes WHERE pane = ? AND bot = ?");
  return panes.every((pane) => query.get(pane, bot));
}

/** Whether each of these notes comes from a helper only the owner's own turns ever gave work. */
export function ownerNotes(bot: string, notes: readonly (Pick<Message, "workerSessionId"> | undefined)[]): boolean {
  const query = database().prepare("SELECT 1 FROM owner_panes WHERE pane = ? AND bot = ?");
  return notes.every((note) => note?.workerSessionId && query.get(note.workerSessionId, bot));
}

export function panesReported(bot: string, panes: readonly string[], before: number) {
  const query = database().prepare("DELETE FROM guest_panes WHERE pane = ? AND bot = ? AND at <= ?");
  for (const pane of panes) query.run(pane, bot, before);
}

export function webhookPane(bot: string, pane: string): boolean {
  return Boolean(database().prepare("SELECT 1 FROM webhook_panes WHERE pane = ? AND bot = ?").get(pane, bot));
}

/** Every pane of a chat, and the ask it works for now. */
export const threadPanes = (thread: string) => database().prepare("SELECT pane, bot FROM pane_origins WHERE thread = ?").all(thread).map(({ pane, bot }) => ({ pane: String(pane), bot: String(bot), ask: paneAsker(String(bot), String(pane)) }));

export function stopPaneWakes(thread: string, of: (ask?: string) => boolean = () => true): Array<{ pane: string; bot: string }> {
  const stop = database().prepare("INSERT OR IGNORE INTO stopped_panes VALUES (?, ?)");
  const stopped: Array<{ pane: string; bot: string }> = [];
  for (const { pane, bot, ask } of threadPanes(thread)) if (of(ask)) { stop.run(pane, bot); stopped.push({ pane, bot }); }
  return stopped;
}

export function paneStopped(bot: string, pane: string): boolean {
  return Boolean(database().prepare("SELECT 1 FROM stopped_panes WHERE pane = ? AND bot = ?").get(pane, bot));
}

export function paneOrigin(bot: string, pane: string): string | undefined {
  return database().prepare("SELECT thread FROM pane_origins WHERE pane = ? AND bot = ?").get(pane, bot)?.thread as string | undefined;
}

/** When a pane opened, by its session or the start of it; unknown for one from before this was kept. */
export function paneStart(pane: string): number | undefined {
  const at = database().prepare("SELECT MIN(at) AS at FROM pane_starts WHERE substr(pane, 1, 8) = ?").get(pane.slice(0, 8))?.at;
  return typeof at === "number" ? at : undefined;
}

type InRoom = (bot: string, thread: string) => boolean;

/** The group a pane works for. Once the group is gone or its bot left, the pane's news goes to the bot's open chat, like any other pane's. */
export function paneRoom(bot: string, pane: string, inRoom: InRoom): string | undefined {
  const origin = paneOrigin(bot, pane);
  return origin !== undefined && inRoom(bot, origin) ? origin : undefined;
}

export function chatPanes(body: PaneCounts | { error: string }, current: (botId: string) => string | undefined, inRoom: InRoom) {
  if (!("sessions" in body) || !body.sessions) return body;
  const counts: Record<string, number> = {};
  const panes: Record<string, string[]> = {};
  const threads: Record<string, { sessionId: string; label: string; botId?: string; script?: boolean }[]> = {};
  for (const [bot, labels] of Object.entries(body.panes)) {
    const personal = current(bot);
    const ids = body.sessions[bot];
    if (ids?.length !== labels.length) continue;
    ids.forEach((sessionId, index) => {
      const room = paneRoom(bot, sessionId, inRoom);
      if (!room) counts[bot] = (panes[bot] ??= []).push(labels[index]);
      (threads[room ?? bot] ??= []).push({ sessionId, label: labels[index], ...(room && { botId: bot }), script: body.scripts?.[sessionId] });
    });
    // A page opened before the update still asks by chat.
    if (personal && threads[bot]) threads[personal] = threads[bot];
  }
  return { counts, panes, threads };
}

export function paneAsk(bot: string, pane: string): string | undefined {
  const value = database().prepare("SELECT ask FROM pane_origins WHERE pane = ? AND bot = ?").get(pane, bot)?.ask;
  return typeof value === "string" ? value : undefined;
}

/** The ask a pane works for now, for a Stop. Rights and reports stay with the ask that opened it. */
export function paneAsker(bot: string, pane: string): string | undefined {
  const now = database().prepare("SELECT ask FROM pane_askers WHERE pane = ?").get(pane);
  return now ? now.ask as string | null ?? undefined : paneAsk(bot, pane);
}

export function noteAsk(botId: string, row: Pick<Message, "roomWorker" | "workerSessionId">) {
  return row.roomWorker?.asker ?? row.roomWorker?.ask ?? (row.workerSessionId ? paneAsker(botId, row.workerSessionId) : undefined);
}

/** The chat row whose turn last gave this pane work. */
export function paneLine(pane: string): string | undefined {
  return database().prepare("SELECT line FROM pane_lines WHERE pane = ?").get(pane)?.line as string | undefined;
}

export function createPaneOwners(deps: PaneDeps) {
  const writers = new Map<string, string>();
  const recovered = new Map<string, string>();
  let running = new Set<string>();
  let held = new Set<string>();
  const session = (row: Message) => parseWorkerLaunch(row).sessionId ?? "";
  function remember(bot: string, pane: string, thread: string, ask?: string, webhook = false) {
    if (webhook) database().prepare("INSERT OR IGNORE INTO webhook_panes VALUES (?, ?)").run(pane, bot);
    database().prepare("INSERT OR IGNORE INTO pane_origins VALUES (?, ?, ?, ?)").run(pane, bot, thread, ask ?? null);
  }
  function activity(bot: string, pane: string, next: HelperActivity) {
    const thread = paneOrigin(bot, pane);
    if (!thread || !deps.store) return;
    const launch = paneLaunch(thread, deps.store.activeLeaf(thread), pane);
    if (next.open === false) {
      running.delete(pane);
      const open = openLaunches().filter(({ message }) => message.id !== launch?.id && session(message) === pane);
      for (const { threadId, message } of launch ? [...open, { threadId: thread, message: launch }] : open) close(threadId, message, next.at);
      return;
    }
    if (!launch) return;
    const prior = launch.workerActivity;
    if (prior?.open === false) return;
    if (prior && (prior.at > next.at || (prior.state === next.state && (prior.recorded || !next.recorded)) || prior.state === "done" || prior.state === "failed")) return;
    deps.store.patchRow(thread, launch.id, { workerActivity: prior?.open ? { ...next, open: true } : next });
  }
  function close(thread: string, { id, workerActivity: prior }: Message, at: number) {
    if (prior?.open === false) return;
    const state = prior?.state === "done" || prior?.state === "failed" ? prior.state : "ended";
    deps.store?.patchRow(thread, id, { workerActivity: { state, at, open: false } });
  }
  /** Says of a row from an older version whether its pane still runs. */
  function mark(threadId: string, row: Message, at: number, here = deps.launchedHere?.(threadId)) {
    if (row.workerActivity?.open !== undefined || row.at > at || !here?.(row)) return;
    if (running.has(session(row))) deps.store?.patchRow(threadId, row.id, { workerActivity: { state: "working", at: row.at, ...row.workerActivity, open: true } });
    else close(threadId, row, at);
  }
  /** Ends the rows of every pane this PC ran that no longer runs. Chats from before rows said so are read once. */
  async function started({ at, open, held: away }: OpenPanes) {
    held = new Set(away);
    running = new Set([...open, ...[...running].filter((pane) => (paneStart(pane) ?? 0) > at)]);
    for (const { threadId, message } of openLaunches()) {
      if (running.has(session(message))) deps.kept?.(threadId);
      else if (message.at <= at && deps.launchedHere?.(threadId)(message)) close(threadId, message, at);
    }
    const reopened = [...recovered];
    recovered.clear();
    await Promise.all(reopened.map(([pane, bot]) => {
      const thread = paneOrigin(bot, pane);
      return thread && running.has(pane) ? deps.launched?.(bot, thread, pane) : undefined;
    }));
    await fillWorkerSteps();
    const db = database();
    db.exec("CREATE TABLE IF NOT EXISTS unmarked_chats AS SELECT DISTINCT thread_id AS thread FROM worker_steps");
    for (const { thread } of db.prepare("SELECT thread FROM unmarked_chats WHERE thread NOT IN (SELECT thread_id FROM worker_steps_unfilled)").all()) {
      const threadId = String(thread);
      const here = deps.launchedHere?.(threadId);
      for await (const row of unfinishedLaunches(threadId, (id) => running.has(id))) {
        mark(threadId, row, at, here);
        await setImmediate();
      }
      db.prepare("DELETE FROM unmarked_launches WHERE thread_id = ?").run(threadId);
      db.prepare("DELETE FROM unmarked_chats WHERE thread = ?").run(threadId);
      await setImmediate();
    }
    for (let rows; (rows = unmarkedLaunches()).length; await setImmediate()) for (const { threadId, position, message } of rows) {
      if (message) mark(threadId, message, at);
      db.prepare("DELETE FROM unmarked_launches WHERE thread_id = ? AND position = ?").run(threadId, position);
    }
  }
  return {
    activity,
    started,
    /** Known to run since this start: a row from before it can name a pane that is gone or out of reach. */
    runs: (pane: string) => running.has(pane) && !held.has(pane),
    claim({ botId, paneId, caller, recoveredFrom, opening, activity: update, probe }: PaneRequest) {
      if (probe) return writers.get(paneId);
      if (opening || recoveredFrom) database().prepare("INSERT OR IGNORE INTO pane_starts VALUES (?, ?)").run(paneId, Date.now());
      if (update) {
        activity(botId, paneId, update);
        return;
      }
      if (recoveredFrom) {
        const origin = paneOrigin(botId, recoveredFrom);
        if (origin) remember(botId, paneId, origin, paneAsk(botId, recoveredFrom), webhookPane(botId, recoveredFrom));
        running.add(paneId);
        // A send that opens a closed pane posts its own launch row.
        if (origin && !caller) recovered.set(paneId, botId);
        database().prepare("INSERT OR REPLACE INTO pane_lines SELECT ?, line FROM pane_lines WHERE pane = ?").run(paneId, recoveredFrom);
        database().prepare("INSERT OR REPLACE INTO pane_askers SELECT ?, ask FROM pane_askers WHERE pane = ?").run(paneId, recoveredFrom);
        database().prepare("INSERT OR REPLACE INTO guest_panes SELECT ?, bot, at FROM guest_panes WHERE pane = ? AND bot = ?").run(paneId, recoveredFrom, botId);
        for (const table of ["own_panes", "owner_panes", "stopped_panes"]) database().prepare(`INSERT OR REPLACE INTO ${table} SELECT ?, bot FROM ${table} WHERE pane = ? AND bot = ?`).run(paneId, recoveredFrom, botId);
        return;
      }
      const source = caller && deps.caller(caller);
      const turn = source && source.botId === botId && deps.resolve(botId, source.threadId);
      if (!source || !turn || turn.readOnly) throw new Error("This chat has no active terminal turn.");
      const owner = writers.get(paneId);
      if (owner && owner !== source.threadId) throw new Error("Your other chat is using this pane, so you can only read it until that turn finishes.");
      const room = deps.room(source.threadId);
      const guest = deps.guest?.(botId, room);
      const own = deps.asked?.(botId, source.threadId) && !guest && !source.webhook;
      for (const [table, holds] of [["own_panes", own], ["owner_panes", own && deps.asOwner?.(botId, source.threadId)]] as const) {
        if (!holds) database().prepare(`DELETE FROM ${table} WHERE pane = ? AND bot = ?`).run(paneId, botId);
        else if (!paneOrigin(botId, paneId)) database().prepare(`INSERT OR IGNORE INTO ${table} VALUES (?, ?)`).run(paneId, botId);
      }
      const ask = deps.ask?.(source.threadId);
      if (opening || !paneOrigin(botId, paneId)) remember(botId, paneId, room, ask, source.webhook);
      const line = deps.line?.(source.threadId);
      // a report's own turn carries the rights of the ask that opened its pane, but works for whoever asked this line
      const asked = line && database().prepare("SELECT ask FROM pane_lines JOIN pane_askers USING (pane) WHERE line = ?").get(line);
      database().prepare("INSERT OR REPLACE INTO pane_askers VALUES (?, ?)").run(paneId, asked ? asked.ask! : ask ?? null);
      if (line) database().prepare("INSERT OR REPLACE INTO pane_lines VALUES (?, ?)").run(paneId, line);
      if (guest) database().prepare("INSERT OR REPLACE INTO guest_panes VALUES (?, ?, ?)").run(paneId, botId, Date.now());
      database().prepare("DELETE FROM stopped_panes WHERE pane = ? AND bot = ?").run(paneId, botId);
      running.add(paneId);
      writers.set(paneId, source.threadId);
      return source.threadId;
    },
    settled(threadId: string) {
      for (const [pane, writer] of writers) if (writer === threadId) writers.delete(pane);
    },
  };
}
