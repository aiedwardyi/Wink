import type { Action, Bot, BotAnnouncement } from "./store";
import { setDescriptionSaveStatus } from "./description-save-status";

/** Every field written through the desktop's broad bot PATCH boundary. */
export type BotUpdatePatch = Partial<
  Pick<
    Bot,
    | "name"
    | "title"
    | "description"
    | "notifications"
    | "computer"
    | "cloudBackend"
    | "autoStartVps"
    | "color"
    | "mascotExpression"
    | "mascotStyle"
    | "avatarUrl"
    | "avatarCrop"
    | "autoApprove"
    | "speakReplies"
    | "voice"
    | "call"
    | "pinned"
    | "hidden"
    | "section"
    | "pinnedMessageId"
    | "chiefOfStaff"
    | "approvePeerComms"
    | "memoryNotes"
    | "composio"
    | "shareTerminalWithChat"
    | "leanStartup"
    | "projectNotes"
    | "modelSelection"
  >
> & {
  /** Rides the PATCH body only: the server's proof that the local-auto
   * warning dialog was shown (see server/index.ts's consent gate). It must
   * reach the wire inside the coalesced body and must never fold into bot
   * state — the queue strips it from every overlay it hands back. */
  acknowledgeLocalAuto?: boolean;
};

/** A room's edit. `removeMemberId` goes to the PC in place of the rest and, like the flag above, never into state. */
export type GroupUpdatePatch = Extract<Action, { type: "patchGroup" }>["patch"] & { removeMemberId?: string };

/** The fields the queue itself reads. */
export type QueuedEdit = Pick<BotUpdatePatch, "description" | "acknowledgeLocalAuto"> & Pick<GroupUpdatePatch, "bulletin" | "removeMemberId">;

export interface LanePlace {
  id: string;
  behind: string[];
  messageId?: string;
  waiting: () => boolean;
  doneElsewhere?: () => boolean;
  ended?: () => void;
}

/** An edit, or with `go` a line or another save that keeps its place between the edits. */
interface LaneStep<Patch> {
  patch: Partial<Patch>;
  fromList?: boolean;
  failed: Array<() => void>;
  ended: Array<() => void>;
  go?: (signal: AbortSignal) => Promise<unknown>;
  line?: string;
  release?: () => void;
  place?: LanePlace;
  dropped?: () => void;
}

interface BotPatchQueueEntry<Row, Patch> {
  botId: string;
  fallback?: Row;
  /** In the order the person made them; a bot's edits that follow one another wait as one. */
  pending: Array<LaneStep<Patch>>;
  inFlight: Partial<Patch>;
  confirmedDescription?: boolean;
  /** The lines on their way. */
  lines: Set<LaneStep<Patch>>;
  timer: ReturnType<typeof setTimeout> | null;
  running: boolean;
  controller: AbortController | null;
  cancelled: boolean;
  idleWaiters: Array<() => void>;
}

export interface BotPatchQueueOptions<Row = BotAnnouncement, Patch = BotUpdatePatch> {
  delayMs?: number;
  /** Every edit goes out by itself: in one body a room's removal would drop the add before it. */
  separate?: boolean;
  send: (
    botId: string,
    patch: Partial<Patch>,
    signal: AbortSignal,
  ) => Promise<Row | undefined>;
  reconcile: (botId: string, signal: AbortSignal) => Promise<Row | null>;
  onAuthoritative: (bot: Row, optimisticOverlay: Partial<Patch>) => void;
  onError: (error: Error, owner?: string) => void;
}

export interface BotPatchQueue<Row = BotAnnouncement, Patch = BotUpdatePatch> {
  enqueue: (botId: string, patch: Patch, fallback: Row, onError?: () => void, place?: LanePlace, fromList?: boolean) => void;
  /** Whether an edit made now leaves together with the one before it. */
  merges: (botId: string) => boolean;
  flush: (botId: string) => Promise<void>;
  /** A save goes alone, lines side by side. A line joining a running turn lets the next save go as soon as it leaves. */
  inTurn: <T>(botId: string, go: (signal: AbortSignal) => Promise<T>, line?: string, place?: LanePlace) => Promise<T | { cancelled: true }>;
  resume: () => void;
  /** A line that has not left yet never does. */
  drop: (botId: string, line: string) => void;
  dropCorrections: (botId?: string, messageId?: string) => void;
  /** The line joined a running turn or Stop was confirmed. Later work can leave before the receipt. */
  release: (botId: string, line: string) => void;
  overlayFor: (botId: string, row?: Pick<QueuedEdit, "description">) => Partial<Patch>;
  /** What is on its way now; aborting it with an Error fails a save like any other and lets what waits behind a line go. */
  requests: () => AbortController[];
  cancel: (botId: string) => void;
  /** Undo a dispose. Exists for React StrictMode, whose dev-mode mount probe
   * runs the effect cleanup once against the SAME memoized queue — without
   * this, dispose() would permanently disable saving in development. */
  revive: () => void;
  dispose: () => void;
}

/** What may fold back into renderer bot state: everything except the consent
 * flag and a room's removal, which are wire-only. One strip point covers both overlay paths. */
const stateOverlay = <Patch extends QueuedEdit>(patch: Patch): Patch => {
  const fields = { ...patch };
  delete fields.acknowledgeLocalAuto;
  delete fields.removeMemberId;
  return fields;
};

/** The answer to one edit speaks for that edit's fields: the rest of the row may be older than the live stream. */
const editedFields = <Row extends { id: string }>(row: Row, patch: object): Row => {
  // SAFETY: an edit's fields are the row's own
  const fields = Object.keys(patch) as (keyof Row)[];
  // SAFETY: both reducers read a field that is not there as unchanged
  return { ...Object.fromEntries(fields.map((key) => [key, row[key]])), id: row.id } as Row;
};

/** Whether the row has every value of the edit, so only the answer to it was lost. */
const holds = (row: object, { acknowledgeLocalAuto: _, ...edit }: QueuedEdit): boolean => {
  const now = new Map(Object.entries(row));
  return Object.entries(edit).every(([key, value]) => JSON.stringify(now.get(key)) === JSON.stringify(value));
};

/**
 * A per-bot mutation lane: edits debounce together, requests never overtake
 * one another, and every response/error is folded back from an authoritative
 * server bot while preserving only edits that were made later.
 */
export function createBotPatchQueue<Row extends { id: string } = BotAnnouncement, Patch extends QueuedEdit = BotUpdatePatch>(
  options: BotPatchQueueOptions<NoInfer<Row>, NoInfer<Patch>>,
): BotPatchQueue<Row, Patch> {
  type Entry = BotPatchQueueEntry<Row, Patch>;
  const entries = new Map<string, Entry>();
  const sending = new Set<AbortController>();
  const delayMs = options.delayMs ?? 400;
  let disposed = false;

  const laterEdits = (entry: Entry): Partial<Patch> => stateOverlay(Object.assign({}, ...entry.pending.map(({ patch, place }) => place?.doneElsewhere?.() ? undefined : patch)));
  const openEdits = (entry: Entry): Partial<Patch> => ({ ...stateOverlay(entry.inFlight), ...laterEdits(entry) });
  const unconfirmed = (entry: Entry) => {
    const edit = stateOverlay(entry.inFlight);
    if (entry.confirmedDescription) delete edit.description;
    return edit;
  };

  const settleIfIdle = (entry: Entry) => {
    if (entry.running || entry.lines.size || entry.timer !== null || entry.pending.length) return;
    entries.delete(entry.botId);
    for (const resolve of entry.idleWaiters.splice(0)) resolve();
  };

  const drain = (entry: Entry): void => {
    const [next] = entry.pending;
    if (entry.cancelled || entry.running || !next || (entry.lines.size && !next.line) || (entry.timer !== null && !next.go && entry.pending.length === 1)) return;
    const done = next.place?.doneElsewhere?.();
    if (!done && next.place?.waiting()) return;
    entry.pending.shift();
    if (done) {
      next.dropped?.();
      for (const end of next.ended) end();
      drain(entry);
      settleIfIdle(entry);
      return;
    }
    if (next.line) entry.lines.add(next);
    else entry.running = true;
    const controller = new AbortController();
    sending.add(controller);
    // a running turn may answer a line only once its engine has read it
    const gone = new Promise<void>((resolve) => {
      if (next.line) next.release = resolve;
      controller.signal.addEventListener("abort", () => resolve());
    });
    void (next.go ? Promise.race([next.go(controller.signal), gone]).catch(() => {}) : save(entry, next, controller)).finally(() => {
      sending.delete(controller);
      if (next.line) entry.lines.delete(next);
      else entry.running = false;
      if (entry.cancelled) return;
      drain(entry);
      settleIfIdle(entry);
    });
    drain(entry);
  };

  const save = async (entry: Entry, { patch, failed, ended, fromList }: LaneStep<Patch>, controller: AbortController): Promise<void> => {
    entry.inFlight = patch;
    entry.controller = controller;

    try {
      const bot = await options.send(entry.botId, patch, controller.signal);
      // an answer cut half way reads as an empty one
      controller.signal.throwIfAborted();
      if (disposed || entry.cancelled) return;
      if (bot) {
        entry.fallback = bot;
        const remaining = unconfirmed(entry);
        if (!entry.confirmedDescription || Object.keys(remaining).length) options.onAuthoritative(editedFields(bot, remaining), laterEdits(entry));
      }
      setDescriptionSaveStatus(entry.botId, patch, "saved", laterEdits(entry));
    } catch (caught) {
      if (!disposed && !entry.cancelled) {
        // A rejected patch is no longer optimistic. Re-read before rolling back
        // because a lost HTTP response may still have committed and broadcast.
        entry.inFlight = {};
        sending.delete(controller);
        entry.controller = new AbortController();
        sending.add(entry.controller);
        let bot: Row | null = entry.fallback ?? null;
        let landed = false;
        try {
          bot = await options.reconcile(entry.botId, entry.controller.signal);
          if (bot) entry.fallback = bot;
          landed = Boolean(bot && holds(bot, patch));
        } catch {
          // The captured pre-edit bot is safer than leaving rejected input in
          // state when the reconciliation request is unavailable too.
        }
        // Deletion may cancel this lane while the re-read is in flight. Folding
        // that result back into state would resurrect the deleted bot.
        if (disposed || entry.cancelled) return;
        if (bot) options.onAuthoritative(editedFields(bot, stateOverlay(patch)), laterEdits(entry));
        if (!landed) {
          options.onError(caught instanceof Error ? caught : new Error(String(caught)), fromList ? undefined : entry.botId);
          for (const onError of failed) onError();
        }
        setDescriptionSaveStatus(entry.botId, patch, landed ? "saved" : "idle", laterEdits(entry));
      }
    } finally {
      if (entry.controller) sending.delete(entry.controller);
      entry.controller = null;
      entry.inFlight = {};
      entry.confirmedDescription = false;
      for (const onEnd of ended) onEnd();
    }
  };

  // A line waiting for a file, the link or another window can reach the lane after the change behind it.
  const insert = (entry: Entry, step: LaneStep<Patch>) => {
    const id = step.line ?? step.place?.id;
    const at = id ? entry.pending.findIndex((later) => later.place?.behind.includes(id)) : -1;
    entry.pending.splice(at < 0 ? entry.pending.length : at, 0, step);
    return step;
  };

  const merges = (entry: Entry | undefined): boolean => {
    const last = entry?.pending.at(-1);
    return Boolean(last && !last.go && !options.separate);
  };

  const sendNow = (entry: Entry) => {
    if (entry.timer !== null) clearTimeout(entry.timer);
    entry.timer = null;
    drain(entry);
  };

  const letGo = (entry: Entry) => {
    for (const step of entry.pending) {
      step.dropped?.();
      if (!disposed) for (const end of step.ended) end();
    }
    for (const resolve of entry.idleWaiters.splice(0)) resolve();
  };

  const schedule = (entry: Entry) => {
    if (entry.timer !== null) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      drain(entry);
    }, delayMs);
  };

  const entryOf = (botId: string): Entry => {
    const entry = entries.get(botId) ?? { botId, pending: [], inFlight: {}, lines: new Set(), timer: null, running: false, controller: null, cancelled: false, idleWaiters: [] };
    entries.set(botId, entry);
    return entry;
  };

  return {
    enqueue(botId, patch, fallback, onError, place, fromList) {
      if (disposed || !Object.keys(patch).length) return;
      const entry = entryOf(botId);
      entry.fallback ??= fallback;
      const previous = entry.pending.at(-1);
      const last = previous && merges(entry) && !previous.place?.doneElsewhere?.() && JSON.stringify(previous.place?.behind) === JSON.stringify(place?.behind)
        ? previous : insert(entry, { patch: {}, failed: [], ended: [], place });
      last.patch = { ...last.patch, ...patch };
      last.fromList ||= fromList;
      if (onError) last.failed.push(onError);
      if (place?.ended) last.ended.push(place.ended);
      schedule(entry);
      setDescriptionSaveStatus(botId, patch, "saving");
    },

    merges: (botId) => merges(entries.get(botId)),

    flush(botId) {
      const entry = entries.get(botId);
      if (!entry) return Promise.resolve();
      const idle = new Promise<void>((resolve) => entry.idleWaiters.push(resolve));
      sendNow(entry);
      settleIfIdle(entry);
      return idle;
    },

    resume() {
      for (const entry of entries.values()) drain(entry);
    },

    inTurn: <T>(botId: string, go: (signal: AbortSignal) => Promise<T>, line?: string, place?: LanePlace) => {
      const entry = entryOf(botId);
      const step: LaneStep<Patch> = { patch: {}, failed: [], ended: [], line, place };
      const answer = new Promise<T | { cancelled: true }>((resolve, reject) => {
        step.go = (signal) => {
          const going = go(signal);
          going.then(resolve, reject);
          return going;
        };
        step.dropped = () => resolve({ cancelled: true });
      });
      insert(entry, step);
      sendNow(entry);
      return answer;
    },

    drop(botId, line) {
      const entry = entries.get(botId);
      const at = entry?.pending.findIndex((step) => step.line === line) ?? -1;
      if (at >= 0) entry!.pending.splice(at, 1)[0]!.dropped!();
    },

    dropCorrections(botId, messageId) {
      for (const entry of entries.values()) {
        if (botId && entry.botId !== botId) continue;
        entry.pending = entry.pending.filter((step) => {
          if (!step.place?.messageId || (messageId && step.place.messageId !== messageId)) return true;
          step.dropped?.();
          return false;
        });
        drain(entry);
        settleIfIdle(entry);
      }
    },

    release(botId, line) {
      for (const step of entries.get(botId)?.lines ?? []) if (step.line === line) step.release?.();
    },

    overlayFor(botId, row) {
      const entry = entries.get(botId);
      if (!entry) return {};
      if (row?.description !== undefined && row.description === entry.inFlight.description) entry.confirmedDescription = true;
      return { ...unconfirmed(entry), ...laterEdits(entry) };
    },

    requests: () => [...sending],

    cancel(botId) {
      const entry = entries.get(botId);
      if (!entry) return;
      entry.cancelled = true;
      if (entry.timer !== null) clearTimeout(entry.timer);
      entry.controller?.abort();
      entries.delete(botId);
      setDescriptionSaveStatus(botId, openEdits(entry), "idle");
      letGo(entry);
    },

    revive() {
      disposed = false;
    },

    dispose() {
      disposed = true;
      for (const entry of entries.values()) {
        entry.cancelled = true;
        if (entry.timer !== null) clearTimeout(entry.timer);
        entry.controller?.abort();
        setDescriptionSaveStatus(entry.botId, openEdits(entry), "idle");
        letGo(entry);
      }
      entries.clear();
    },
  };
}
