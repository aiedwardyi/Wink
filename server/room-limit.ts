import type { AskLimit } from "../shared/ask-end.ts";
import type { LimitWaits, ReleaseDetail, WaitScope } from "./limit-wait.ts";
import type { LimitWait } from "./limit-wait-store.ts";
import type { BotRecord } from "./store.ts";

export interface RoomLimitNext {
  row: LimitWait;
  prompt: string;
}

export interface RoomLimitEntry {
  botId: string;
  slot: string;
  roomThreadId: string;
  readOnly: boolean;
  isLive(): boolean;
}

interface ActiveRoomLimit extends RoomLimitEntry {
  pending?: RoomLimitNext;
  waiter?: (next: RoomLimitNext | null) => void;
  exhausted?: AskLimit;
}

interface RoomLimitDeps {
  bot(id: string): BotRecord | null | undefined;
  controlKey(bot: BotRecord, instanceId: string | undefined, independent: boolean, threadId: string, anchor: string): string;
  busy(slot: string): boolean;
  limitWaits(): Pick<LimitWaits, "store" | "holdingRoom" | "dispatchFailed" | "cancel">;
}

/** Coordinates immediate subscription rotation for room asks on top of LimitWaits. */
export function createRoomLimits(deps: RoomLimitDeps) {
  const entries = new Map<string, ActiveRoomLimit>();

  const cancelEntry = (id: string) => {
    const entry = entries.get(id);
    if (!entry) return;
    entry.pending = undefined;
    const waiter = entry.waiter;
    entry.waiter = undefined;
    waiter?.(null);
    const waits = deps.limitWaits();
    for (const row of waits.store.all()) {
      if (row.botId === entry.botId && row.origin.roomLimitId === id) waits.cancel(entry.botId, row.id);
    }
  };

  return {
    prepare(id: string, next: RoomLimitEntry): void {
      const existing = entries.get(id);
      if (existing) {
        Object.assign(existing, next);
        existing.exhausted = undefined;
      } else {
        entries.set(id, { ...next });
      }
    },

    current(botId: string, instanceId?: string, scope?: WaitScope) {
      const id = scope?.origin?.roomLimitId;
      if (!id) return null;
      const entry = entries.get(id);
      const bot = entry && entry.botId === botId && entry.isLive() ? deps.bot(botId) : null;
      if (!entry || !bot) return null;
      return {
        threadId: entry.slot,
        controlKey: deps.controlKey(bot, instanceId, false, entry.roomThreadId, id),
        get requestKey() { return deps.controlKey(bot, instanceId, true, entry.roomThreadId, id); },
        busy: deps.busy(entry.slot),
      };
    },

    isReadOnly(id: string): boolean {
      return entries.get(id)?.readOnly === true;
    },

    holdingId(id: string): boolean {
      const entry = entries.get(id);
      return Boolean(entry && (entry.pending || deps.limitWaits().holdingRoom(id)));
    },

    holdingSlot(slot: string): boolean {
      for (const [id, entry] of entries) {
        if (entry.slot === slot && (entry.pending || deps.limitWaits().holdingRoom(id))) return true;
      }
      return false;
    },

    exhausted(id: string): AskLimit | undefined {
      return entries.get(id)?.exhausted;
    },

    async dispatch(row: LimitWait, prompt: string): Promise<void> {
      const id = row.origin.roomLimitId;
      if (!id) return;
      const entry = entries.get(id);
      if (!entry || entry.botId !== row.botId || !entry.isLive()) {
        deps.limitWaits().dispatchFailed(row.id, row);
        return;
      }
      const next: RoomLimitNext = { row, prompt };
      const waiter = entry.waiter;
      if (waiter) {
        entry.waiter = undefined;
        waiter(next);
      } else {
        entry.pending = next;
      }
    },

    released(row: LimitWait, detail?: ReleaseDetail): void {
      const id = row.origin.roomLimitId;
      if (!id) return;
      const entry = entries.get(id);
      if (!entry) return;
      if (detail?.exhausted) entry.exhausted = { resetsAt: detail.resetsAt ?? null, ...(row.planModel && { planModel: true }) };
      if (entry.pending || deps.limitWaits().holdingRoom(id)) return;
      const waiter = entry.waiter;
      entry.waiter = undefined;
      waiter?.(null);
    },

    waitNext(id: string): Promise<RoomLimitNext | null> {
      const entry = entries.get(id);
      if (!entry) return Promise.resolve(null);
      if (entry.pending) {
        const next = entry.pending;
        entry.pending = undefined;
        return Promise.resolve(next);
      }
      if (!deps.limitWaits().holdingRoom(id)) return Promise.resolve(null);
      return new Promise<RoomLimitNext | null>((resolve) => {
        entry.waiter = resolve;
      });
    },

    cancelSlot(slot: string): void {
      for (const [id, entry] of entries) {
        if (entry.slot === slot) cancelEntry(id);
      }
    },

    cancelThread(roomThreadId: string, keep?: (askId: string) => boolean): void {
      for (const [id, entry] of entries) {
        if (entry.roomThreadId === roomThreadId && !keep?.(id)) cancelEntry(id);
      }
    },

    finish(id: string): void {
      cancelEntry(id);
      entries.delete(id);
    },
  };
}
