import { randomUUID } from "node:crypto";
import type { Reservation, RootStart } from "./comms-root.ts";
import type { Message, Store } from "./store.ts";

export const PANE_WAKE_PROMPT = "A pane note arrived. Act on it.";
export const PANE_WAKE_DEBOUNCE_MS = 3_000;

export interface WakeAdmission { rootId: string | null; reservation: Reservation | null }

export interface PaneWakeDeps {
  enabled(botId: string, threadId: string): boolean;
  busy(botId: string, threadId: string): boolean;
  paused?(botId: string): boolean;
  /** A user turn since the note already delivered it. */
  hasNotes(threadId: string): boolean;
  /** Every pane was closed by this bot's own terminal_close. */
  closedByBot?(botId: string, paneIds: string[]): Promise<boolean>;
  /** A burst was dropped because the bot closed all its panes. */
  skipped?(botId: string, threadId: string): void;
  /** Starts with the admission's own root and reservation, never a re-read. */
  wake(botId: string, threadId: string, admission: WakeAdmission): void | Promise<unknown>;
  admit?(botId: string, threadId: string): WakeAdmission | null;
}

const isReportNote = (message: Message) => message.kind === "note" && Boolean(message.reportIds?.length);

/** The user's own message carried the notes before it; a teammate's peer turn held them. */
export const endsNoteWindow = (message: Message) =>
  message.role === "user" && message.kind === "text" && Boolean(message.text?.trim()) && !message.steered && !message.quick && !message.from?.botId;

export function isWakeNote(message: Message): boolean {
  return (!message.quiet || isReportNote(message)) && !message.comm?.read && (message.kind === "note" || (message.kind === "activity" && message.comm?.peer === "reply" && message.comm.wake === true));
}

/** Walk the current branch. Past a send or watermark only explicitly held rows qualify. */
export function* paneNoteWindow(newestFirst: Iterable<Message>, deliveredId?: string, pendingIds?: readonly string[], skip?: ReadonlySet<string>, skippedId?: string) {
  const pending = new Set(pendingIds);
  let past = false;
  for (const row of newestFirst) {
    if (row.id === skippedId) break;
    if (row.id === deliveredId || (!skip?.has(row.id) && endsNoteWindow(row))) past = true;
    const held = pending.delete(row.id);
    if ((!past || held) && !skip?.has(row.id)) yield row;
    if (past && !pending.size) break;
  }
}

export function* backwards(rows: readonly Message[]) {
  for (let i = rows.length - 1; i >= 0; i--) yield rows[i]!;
}

/** A pane-note wake's own root, keyed to the newest note so a retry of the same burst reuses it. */
export function paneWakeStart(store: Pick<Store, "findLastOnPath">, threadId: string): Extract<RootStart, { kind: "scheduled" }> {
  return { kind: "scheduled", fireKey: `pane:${store.findLastOnPath(threadId, isWakeNote)?.id ?? randomUUID()}` };
}

export function paneNoteWaiting(store: Pick<Store, "bot" | "taskByThread" | "activePathBack">, botId: string, threadId: string): boolean {
  const sharing = store.bot(botId)?.shareTerminalWithChat !== false;
  const task = store.taskByThread(botId, threadId);
  for (const message of paneNoteWindow(store.activePathBack(threadId), task?.paneNotesDeliveredId ?? undefined, task?.paneNotesPendingIds)) {
    if (message.kind === "note" && (sharing || isReportNote(message)) && isWakeNote(message) && message.text?.trim()) return true;
  }
  return false;
}

export function paneWakeEnabled(store: Store, botId: string, threadId: string): boolean {
  const bot = store.bot(botId);
  if (!bot) return false;
  if (bot.shareTerminalWithChat !== false) return true;
  const task = store.taskByThread(botId, threadId);
  for (const message of paneNoteWindow(store.activePathBack(threadId), task?.paneNotesDeliveredId ?? undefined, task?.paneNotesPendingIds, undefined, task?.paneNotesSkippedId)) {
    if ((message.kind === "activity" || isReportNote(message)) && isWakeNote(message) && message.text?.trim()) return true;
  }
  return false;
}

export function hasLocalUndeliveredPaneNote(messages: Message[], deliveredId: string | undefined, deviceId: string, skippedId?: string): boolean {
  return localNoteBack(messages.toReversed(), deliveredId, deviceId, skippedId);
}

function localNoteBack(newestFirst: Iterable<Message>, deliveredId: string | undefined, deviceId: string, skippedId?: string, pendingIds?: string[]): boolean {
  for (const message of paneNoteWindow(newestFirst, deliveredId, pendingIds, undefined, skippedId)) {
    if (!message.quiet && isWakeNote(message) && message.text?.trim() && message.origin === deviceId) return true;
  }
  return false;
}

export interface PaneWakeChat { botId: string; threadId: string; deliveredId: string | null; skippedId?: string; pendingIds?: string[] }

/** Open chats that track pane note delivery, in bot order. */
export function paneWakeChats(store: Pick<Store, "bots" | "taskByThread">): PaneWakeChat[] {
  return store.bots.flatMap((bot) => {
    const task = store.taskByThread(bot.id, bot.threadId);
    return task?.paneNotesDeliveredId === undefined ? [] : [{ botId: bot.id, threadId: bot.threadId, deliveredId: task.paneNotesDeliveredId, skippedId: task.paneNotesSkippedId, pendingIds: task.paneNotesPendingIds }];
  });
}

/** The chats whose stored local pane notes were never delivered; reads only each chat's tail. */
export function bootPaneWakes(chats: PaneWakeChat[], back: (threadId: string) => Iterable<Message>, deviceId: string): Array<{ botId: string; threadId: string }> {
  return chats.flatMap(({ botId, threadId, deliveredId, skippedId, pendingIds }) => (localNoteBack(back(threadId), deliveredId ?? undefined, deviceId, skippedId, pendingIds) ? [{ botId, threadId }] : []));
}

interface Pending {
  botId: string;
  threadId: string;
  timer: ReturnType<typeof setTimeout> | null;
  panes: Set<string>;
  /** A note with no known pane joined: always wake. */
  unknownPane: boolean;
  notes: number;
}

/** One teacher turn per burst of pane notes, only once the bot is idle. */
export class PaneWakeScheduler {
  private readonly pending = new Map<string, Pending>();
  private readonly firing = new Map<string, { resume?: () => void }>();
  private readonly deps: PaneWakeDeps;

  constructor(deps: PaneWakeDeps) {
    this.deps = deps;
  }

  noteArrived(botId: string, threadId: string, paneId?: string): void {
    if (!this.deps.enabled(botId, threadId) || this.deps.paused?.(botId)) return;
    const key = `${botId}\0${threadId}`;
    const entry = this.pending.get(key) ?? { botId, threadId, timer: null, panes: new Set(), unknownPane: false, notes: 0 };
    if (paneId) entry.panes.add(paneId);
    else entry.unknownPane = true;
    entry.notes++;
    this.pending.set(key, entry);
    this.arm(key, entry);
  }

  /** A ready peer yields through the pane check and asynchronous start.
   * Re-enter the queue even if the wake was dropped or finished during dispatch. */
  beforePeer(botId: string, threadId: string, resume: () => void): boolean {
    const key = `${botId}\0${threadId}`;
    const entry = this.pending.get(key);
    if (!entry && !this.firing.has(key)) return false;
    // The caller already ruled out active turns. A usage hold only blocks wakes.
    if (this.deps.busy(botId, threadId)) return false;
    if (entry) this.fire(key, entry);
    const flight = this.firing.get(key);
    if (!flight) return false;
    flight.resume = resume;
    return true;
  }

  /** Any turn settled: retry every burst that found its bot busy. */
  settled(freedBot?: string): void {
    for (const [key, entry] of this.pending) {
      if (entry.botId === freedBot && !this.deps.busy(entry.botId, entry.threadId)) this.fire(key, entry);
      else this.arm(key, entry);
    }
  }

  forgetBot(botId: string): void {
    for (const [key, entry] of this.pending) {
      if (entry.botId !== botId) continue;
      if (entry.timer) clearTimeout(entry.timer);
      this.pending.delete(key);
    }
  }

  private arm(key: string, entry: Pending): void {
    if (entry.timer) return;
    entry.timer = setTimeout(() => this.fire(key, entry), PANE_WAKE_DEBOUNCE_MS);
    entry.timer.unref?.();
  }

  private fire(key: string, entry: Pending): void {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    if (this.firing.has(key)) return;
    const { botId, threadId } = entry;
    if (this.deps.busy(botId, threadId)) return;
    if (!this.deps.enabled(botId, threadId) || this.deps.paused?.(botId) || !this.deps.hasNotes(threadId)) {
      this.pending.delete(key);
      return;
    }
    const flight: { resume?: () => void } = {};
    this.firing.set(key, flight);
    void this.dispatch(key, entry).finally(() => {
      this.firing.delete(key);
      const next = this.pending.get(key);
      if (next && next !== entry) this.arm(key, next);
      flight.resume?.();
    });
  }

  /** Drops a burst whose panes the bot closed itself; any doubt wakes. */
  private async dispatch(key: string, entry: Pending): Promise<void> {
    const { botId, threadId } = entry;
    if (entry.unknownPane || !this.deps.closedByBot) {
      this.pending.delete(key);
      await this.wake(entry);
      return;
    }
    const notes = entry.notes;
    let closed = false;
    try {
      closed = await this.deps.closedByBot(botId, [...entry.panes]);
    } catch {}
    if (this.pending.get(key) !== entry) return;
    if (entry.notes !== notes) return this.arm(key, entry);
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    if (this.deps.busy(botId, threadId)) return;
    this.pending.delete(key);
    if (!this.deps.enabled(botId, threadId) || this.deps.paused?.(botId) || !this.deps.hasNotes(threadId)) return;
    if (closed) return this.deps.skipped?.(botId, threadId);
    await this.wake(entry);
  }

  private wake(entry: Pending) {
    const { botId, threadId } = entry;
    const admission = this.deps.admit ? this.deps.admit(botId, threadId) : { rootId: null, reservation: null };
    if (admission) return this.deps.wake(botId, threadId, admission);
  }
}
