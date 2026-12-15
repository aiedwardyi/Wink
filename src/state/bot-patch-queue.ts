import type { Bot, BotAnnouncement } from "./store";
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
    | "rank"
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

interface BotPatchQueueEntry {
  botId: string;
  fallback: BotAnnouncement;
  pending: BotUpdatePatch;
  pendingErrors: Array<() => void>;
  inFlight: BotUpdatePatch;
  timer: ReturnType<typeof setTimeout> | null;
  running: boolean;
  controller: AbortController | null;
  cancelled: boolean;
  idleWaiters: Array<() => void>;
}

export interface BotPatchQueueOptions {
  delayMs?: number;
  send: (
    botId: string,
    patch: BotUpdatePatch,
    signal: AbortSignal,
  ) => Promise<BotAnnouncement>;
  reconcile: (botId: string, signal: AbortSignal) => Promise<BotAnnouncement | null>;
  onAuthoritative: (bot: BotAnnouncement, optimisticOverlay: BotUpdatePatch) => void;
  onError: (error: Error) => void;
}

export interface BotPatchQueue {
  /** `onError` runs after the queue's own onError if the request carrying this patch fails. */
  enqueue: (botId: string, patch: BotUpdatePatch, fallback: BotAnnouncement, onError?: () => void) => void;
  flush: (botId: string) => Promise<void>;
  overlayFor: (botId: string) => BotUpdatePatch;
  cancel: (botId: string) => void;
  /** Undo a dispose. Exists for React StrictMode, whose dev-mode mount probe
   * runs the effect cleanup once against the SAME memoized queue — without
   * this, dispose() would permanently disable saving in development. */
  revive: () => void;
  dispose: () => void;
}

const hasFields = (patch: BotUpdatePatch): boolean => Object.keys(patch).length > 0;

/** A drag has no server-normalized profile fields to fold back. */
export const isRankMove = (patch: { rank?: string }): boolean =>
  !!patch.rank && Object.keys(patch).every((field) => field === "rank" || field === "section");

/** What may fold back into renderer bot state: everything except the consent
 * flag, which is wire-only. One strip point covers both overlay paths. */
const stateOverlay = (patch: BotUpdatePatch): BotUpdatePatch => {
  const { acknowledgeLocalAuto: _ack, ...fields } = patch;
  return fields;
};

/** The server's record of one bot, read again after a failed save. It asks for no messages, so it drops the empty page: that would replace the open chat. */
export async function readBot(
  read: (path: string, init: { signal: AbortSignal }) => Promise<{ bots: BotAnnouncement[] }>,
  botId: string,
  signal: AbortSignal,
): Promise<BotAnnouncement | null> {
  const found = (await read("/api/bots?messages=0", { signal })).bots.find((candidate) => candidate.id === botId);
  if (!found) return null;
  const { messages: _messages, hasMore: _hasMore, ...bot } = found;
  return bot;
}

/**
 * A per-bot mutation lane: edits debounce together, requests never overtake
 * one another, and every response/error is folded back from an authoritative
 * server bot while preserving only edits that were made later.
 */
export function createBotPatchQueue(options: BotPatchQueueOptions): BotPatchQueue {
  const entries = new Map<string, BotPatchQueueEntry>();
  const delayMs = options.delayMs ?? 400;
  let disposed = false;

  const settleIfIdle = (entry: BotPatchQueueEntry) => {
    if (entry.running || entry.timer !== null || hasFields(entry.pending)) return;
    entries.delete(entry.botId);
    for (const resolve of entry.idleWaiters.splice(0)) resolve();
  };

  const drain = async (entry: BotPatchQueueEntry): Promise<void> => {
    if (disposed || entry.running || entry.timer !== null || !hasFields(entry.pending)) return;
    entry.running = true;
    const patch = entry.pending;
    const failed = entry.pendingErrors.splice(0);
    entry.pending = {};
    entry.inFlight = patch;
    const controller = new AbortController();
    entry.controller = controller;

    try {
      const bot = await options.send(entry.botId, patch, controller.signal);
      if (disposed || entry.cancelled) return;
      entry.fallback = bot;
      // A drag reply can predate a newer live row.
      if (!isRankMove(patch)) options.onAuthoritative(bot, stateOverlay(entry.pending));
      setDescriptionSaveStatus(entry.botId, patch, "saved", entry.pending);
    } catch (caught) {
      if (!disposed && !entry.cancelled) {
        // A rejected patch is no longer optimistic. Re-read before rolling back
        // because a lost HTTP response may still have committed and broadcast.
        entry.inFlight = {};
        let bot: BotAnnouncement | null = entry.fallback;
        try {
          bot = await options.reconcile(entry.botId, controller.signal);
          if (bot) entry.fallback = bot;
        } catch {
          // The captured pre-edit bot is safer than leaving rejected input in
          // state when the reconciliation request is unavailable too.
        }
        // Deletion may cancel this lane while the re-read is in flight. Folding
        // that result back into state would resurrect the deleted bot.
        if (disposed || entry.cancelled) return;
        if (bot) options.onAuthoritative(bot, stateOverlay(entry.pending));
        options.onError(caught instanceof Error ? caught : new Error(String(caught)));
        for (const onError of failed) onError();
        setDescriptionSaveStatus(entry.botId, patch, "idle", entry.pending);
      }
    } finally {
      entry.controller = null;
      entry.inFlight = {};
      entry.running = false;
      if (!disposed && !entry.cancelled) {
        if (hasFields(entry.pending) && entry.timer === null) void drain(entry);
        settleIfIdle(entry);
      }
    }
  };

  const schedule = (entry: BotPatchQueueEntry) => {
    if (entry.timer !== null) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      void drain(entry);
    }, delayMs);
  };

  return {
    enqueue(botId, patch, fallback, onError) {
      if (disposed || !hasFields(patch)) return;
      const entry = entries.get(botId) ?? {
        botId,
        fallback,
        pending: {},
        pendingErrors: [],
        inFlight: {},
        timer: null,
        running: false,
        controller: null,
        cancelled: false,
        idleWaiters: [],
      };
      entries.set(botId, entry);
      if (patch.section !== undefined && !patch.rank) delete entry.pending.rank;
      entry.pending = { ...entry.pending, ...patch };
      if (onError) entry.pendingErrors.push(onError);
      schedule(entry);
      setDescriptionSaveStatus(botId, patch, "saving");
    },

    flush(botId) {
      const entry = entries.get(botId);
      if (!entry) return Promise.resolve();
      if (entry.timer !== null) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      const idle = new Promise<void>((resolve) => entry.idleWaiters.push(resolve));
      void drain(entry);
      settleIfIdle(entry);
      return idle;
    },

    overlayFor(botId) {
      const entry = entries.get(botId);
      if (!entry) return {};
      // Once sent, live ranks win. Keep any later debounced drop on top.
      return stateOverlay(isRankMove(entry.inFlight) ? entry.pending : { ...entry.inFlight, ...entry.pending });
    },

    cancel(botId) {
      const entry = entries.get(botId);
      if (!entry) return;
      entry.cancelled = true;
      if (entry.timer !== null) clearTimeout(entry.timer);
      entry.controller?.abort();
      entries.delete(botId);
      setDescriptionSaveStatus(botId, { ...entry.inFlight, ...entry.pending }, "idle");
      for (const resolve of entry.idleWaiters.splice(0)) resolve();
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
        setDescriptionSaveStatus(entry.botId, { ...entry.inFlight, ...entry.pending }, "idle");
        for (const resolve of entry.idleWaiters.splice(0)) resolve();
      }
      entries.clear();
    },
  };
}
