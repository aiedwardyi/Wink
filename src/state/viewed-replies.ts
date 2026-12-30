import { routineChatOnScreen } from "@/lib/routine-ring";
import { isReply, readBoundary } from "@/lib/shown-message";
import { shouldClearSelectedUnread } from "./store-transforms";
import type { AppState, Message } from "./store-types";

type ReadRecord = { threadId?: string; unread?: boolean; readAt?: number };

export function createViewedReplies() {
  const pending = new Map<string, { at: number; cleared?: boolean }>();
  return {
    note(state: AppState, threadId: string, message: Message, windowActive: boolean) {
      if (!windowActive || !routineChatOnScreen(state) || message.role !== "bot" || !isReply(message) || message.at === undefined) return;
      const owner = [...state.bots, ...state.groups].find((record) => record.threadId === threadId);
      if (!owner || owner.id !== state.selectedId) return;
      const at = Math.max(owner.readAt ?? -Infinity, message.at);
      if (at > (pending.get(threadId)?.at ?? -Infinity)) pending.set(threadId, { at });
    },
    patch(record: ReadRecord, clearUnread: boolean) {
      const read = pending.get(record.threadId ?? "");
      const patch: { unread?: false; readAt?: number } = clearUnread ? { unread: false } : {};
      if (read) {
        if ((record.readAt ?? -Infinity) >= read.at) pending.delete(record.threadId!);
        else patch.readAt = read.at;
        if (clearUnread) read.cleared = true;
      }
      // Keep the boundary until a record frame acknowledges it.
      Object.assign(record, patch);
      return patch.unread === false || patch.readAt !== undefined ? patch : null;
    },
    coveredPatch(state: AppState, frames: readonly { threadId?: string; bot?: { id: string }; group?: { id: string } }[], windowActive: boolean) {
      const bot = state.bots.find((record) => record.id === state.selectedId);
      const record = bot ?? state.groups.find((record) => record.id === state.selectedId);
      if (!record?.unread) return null;
      const last = record.messages.findLast((row) => !readBoundary(row));
      // Marked unread by hand, it stays so until another line comes.
      if (last && last.id === bot?.unreadFromId) return null;
      if (!frames.some((frame) => frame.threadId === record.threadId || (frame.bot ?? frame.group)?.id === record.id)) {
        // The list can bring the badge before or after the read mark went out.
        const read = pending.get(record.threadId);
        if (!read || read.at < (last?.at ?? Infinity)) return null;
        // A routine's card can ring again in its place.
        const rang = (record.readAt ?? -Infinity) >= read.at || record.messages.some((row) => (row.routineRun?.finishedAt ?? 0) > read.at);
        if (read.cleared && !rang) return { path: null, threadId: record.threadId, patch: { unread: false } };
      }
      const patch = this.patch({ ...record }, shouldClearSelectedUnread(state, record, windowActive));
      return patch ? { path: `/api/${bot ? "bots" : "groups"}/${record.id}`, threadId: record.threadId, patch } : null;
    },
    /** A mark that never reached the PC goes out again with the next list. */
    lost(threadId: string) {
      const read = pending.get(threadId);
      if (read) read.cleared = false;
    },
    forget(threadId: string) {
      pending.delete(threadId);
    },
  };
}
