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

/** An edit, or with `go` a line or another save that keeps its place between the edits. */
interface LaneStep<Patch> {
  patch: Partial<Patch>;
  failed: Array<() => void>;
  ended: Array<() => void>;
  go?: (signal: AbortSignal) => Promise<unknown>;
  line?: string;
  joins?: boolean;
  rewrites?: boolean;
  /** The PC's answer, or that it never leaves. */
  answered?: Promise<unknown>;
  /** The answers it waits for before it leaves. */
  first?: Promise<unknown>;
  dropped?: () => void;
}

interface BotPatchQueueEntry<Row, Patch> {
  botId: string;
  fallback?: Row;
  /** In the order the person made them; a bot's edits that follow one another wait as one. */
  pending: Array<LaneStep<Patch>>;
  inFlight: Partial<Patch>;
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
  onError: (error: Error) => void;
}

export interface BotPatchQueue<Row = BotAnnouncement, Patch = BotUpdatePatch> {
  /** `onError` runs after the queue's own onError if the request carrying this patch fails, `onEnd` once the PC has taken or refused it. */
  enqueue: (botId: string, patch: Patch, fallback: Row, onError?: () => void, onEnd?: () => void) => void;
  /** Whether an edit made now leaves together with the one before it. */
  merges: (botId: string) => boolean;
  flush: (botId: string) => Promise<void>;
  /** Runs `go` once everything made before it has ended; what is made after it waits for its end, or only for its leaving when it `joins` a running turn. A save goes alone, lines (named by their id) side by side. One that `rewrites` the chat takes lines out of it, so it waits for the answer of each line before it that starts a turn, and a line typed while it waits goes after its answer. */
  inTurn: <T>(botId: string, go: (signal: AbortSignal) => Promise<T>, line?: string, joins?: boolean, rewrites?: boolean) => Promise<T | { cancelled: true }>;
  /** A line that has not left yet never does. */
  drop: (botId: string, line: string) => void;
  overlayFor: (botId: string) => Partial<Patch>;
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

  const laterEdits = (entry: Entry): Partial<Patch> => stateOverlay(Object.assign({}, ...entry.pending.map(({ patch }) => patch)));
  const openEdits = (entry: Entry): Partial<Patch> => ({ ...stateOverlay(entry.inFlight), ...laterEdits(entry) });

  const settleIfIdle = (entry: Entry) => {
    if (entry.running || entry.lines.size || entry.timer !== null || entry.pending.length) return;
    entries.delete(entry.botId);
    for (const resolve of entry.idleWaiters.splice(0)) resolve();
  };

  const drain = (entry: Entry): void => {
    const [next] = entry.pending;
    if (entry.cancelled || entry.running || !next || (entry.lines.size && !next.line) || (entry.timer !== null && !next.go && entry.pending.length === 1)) return;
    entry.pending.shift();
    if (next.line) entry.lines.add(next);
    else entry.running = true;
    const controller = new AbortController();
    sending.add(controller);
    // a running turn may answer a line only once its engine has read it
    const gone = next.joins ? Promise.resolve(next.first) : new Promise<void>((resolve) => controller.signal.addEventListener("abort", () => resolve()));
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

  const save = async (entry: Entry, { patch, failed, ended }: LaneStep<Patch>, controller: AbortController): Promise<void> => {
    entry.inFlight = patch;
    entry.controller = controller;

    try {
      const bot = await options.send(entry.botId, patch, controller.signal);
      // an answer cut half way reads as an empty one
      controller.signal.throwIfAborted();
      if (disposed || entry.cancelled) return;
      if (bot) {
        entry.fallback = bot;
        options.onAuthoritative(editedFields(bot, stateOverlay(patch)), laterEdits(entry));
      }
      setDescriptionSaveStatus(entry.botId, patch, "saved", laterEdits(entry));
    } catch (caught) {
      if (!disposed && !entry.cancelled) {
        // A rejected patch is no longer optimistic. Re-read before rolling back
        // because a lost HTTP response may still have committed and broadcast.
        entry.inFlight = {};
        entry.controller = new AbortController();
        let bot: Row | null = entry.fallback ?? null;
        try {
          bot = await options.reconcile(entry.botId, entry.controller.signal);
          if (bot) entry.fallback = bot;
        } catch {
          // The captured pre-edit bot is safer than leaving rejected input in
          // state when the reconciliation request is unavailable too.
        }
        // Deletion may cancel this lane while the re-read is in flight. Folding
        // that result back into state would resurrect the deleted bot.
        if (disposed || entry.cancelled) return;
        if (bot) options.onAuthoritative(editedFields(bot, stateOverlay(patch)), laterEdits(entry));
        options.onError(caught instanceof Error ? caught : new Error(String(caught)));
        for (const onError of failed) onError();
        setDescriptionSaveStatus(entry.botId, patch, "idle", laterEdits(entry));
      }
    } finally {
      entry.controller = null;
      entry.inFlight = {};
      for (const onEnd of ended) onEnd();
    }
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
    for (const step of entry.pending) step.dropped?.();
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
    enqueue(botId, patch, fallback, onError, onEnd) {
      if (disposed || !Object.keys(patch).length) return;
      const entry = entryOf(botId);
      entry.fallback ??= fallback;
      if (!merges(entry)) entry.pending.push({ patch: {}, failed: [], ended: [] });
      const last = entry.pending.at(-1)!;
      last.patch = { ...last.patch, ...patch };
      if (onError) last.failed.push(onError);
      if (onEnd) last.ended.push(onEnd);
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

    inTurn: <T>(botId: string, go: (signal: AbortSignal) => Promise<T>, line?: string, joins?: boolean, rewrites?: boolean) => {
      const entry = entryOf(botId);
      const beside = [...entry.lines, ...entry.pending].filter((step) => step.rewrites || (rewrites && step.line && !step.joins)).map(({ answered }) => answered);
      const step: LaneStep<Patch> = { patch: {}, failed: [], ended: [], line, joins, rewrites, first: beside.length ? Promise.all(beside) : undefined };
      const answer = new Promise<T | { cancelled: true }>((resolve, reject) => {
        step.go = (signal) => {
          const later = async (): Promise<T | { cancelled: true }> => (entry.cancelled ? { cancelled: true } : go(signal));
          const going = step.first ? step.first.then(later) : go(signal);
          going.then(resolve, reject);
          return going;
        };
        step.dropped = () => resolve({ cancelled: true });
      });
      step.answered = answer.catch(() => {});
      entry.pending.push(step);
      sendNow(entry);
      return answer;
    },

    drop(botId, line) {
      const entry = entries.get(botId);
      const at = entry?.pending.findIndex((step) => step.line === line) ?? -1;
      if (at >= 0) entry!.pending.splice(at, 1)[0]!.dropped!();
    },

    overlayFor(botId) {
      const entry = entries.get(botId);
      return entry ? openEdits(entry) : {};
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
