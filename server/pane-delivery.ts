import { estimateContextTokens, fitPaneNotes, nativeReplayBudget, paneNotesForTurn } from "./context-compaction.ts";
import type { TurnStartResult } from "./contracts.ts";
import type { Message, Store, TaskRecord } from "./store.ts";

/** Pending output travels with the request, even for providers with native history. */
export function planPaneDelivery(rows: Message[], skip: ReadonlySet<string>, task: Pick<TaskRecord, "paneNotesDeliveredId" | "paneNotesPendingIds">, window: number, carried = task.paneNotesPendingIds ?? []) {
  const batch = paneNotesForTurn(rows, skip, task.paneNotesDeliveredId ?? undefined, true, true, window, task.paneNotesPendingIds);
  const ids = batch.ids ?? [];
  const pendingIds = batch.pendingIds ?? [];
  const excludeIds = pendingIds.length || ids.length ? new Set([...skip, ...pendingIds, ...ids]) : skip;
  const tokens = batch.tokens ?? 0;
  // A held batch is current input. Use the gap between history and request
  // budgets before charging it to history again on the draining turn.
  const draining = carried.length && pendingIds.some((id) => carried.includes(id));
  const reserveTokens = draining ? Math.max(0, tokens - (nativeReplayBudget(window) - Math.floor(window / 2))) : tokens;
  return { notes: batch.notes, ids, pendingIds, excludeIds, tokens, reserveTokens };
}

/** A late fold, system update or failed resume can leave less than the
 * reservation. Narrow the same prefix in both prompts before dispatch. */
export function finalPaneDelivery(plan: ReturnType<typeof planPaneDelivery>, input: {
  window: number; text: string; fallback?: string; system: string; systemUpdate: string;
  transcript?: { text: string }[]; prompt: string; overhead?: number;
}) {
  const { text, fallback, prompt, window } = input;
  const unchanged = { text, fallback, ids: plan.ids };
  if (!plan.pendingIds.length || !plan.ids.length) return unchanged;
  const used = estimateContextTokens([{ text: input.system }]) + Math.max(
    estimateContextTokens([{ text }, { text: input.systemUpdate }, ...input.transcript ?? []]),
    fallback ? estimateContextTokens([{ text: fallback }]) : 0,
  );
  const excess = used + (input.overhead ?? 0) - nativeReplayBudget(window);
  if (excess <= 0) return unchanged;
  const pending = new Set(plan.pendingIds);
  const sent = fitPaneNotes(plan.ids.map((id, i) => ({ id, text: plan.notes[i]!, mail: !pending.has(id) })), plan.tokens - excess - 32);
  const held = pending.size - sent.filter((note) => pending.has(note.id)).length;
  const notes = sent.map((note) => note.text);
  if (held) notes.push(`[+${held} worker note${held === 1 ? "" : "s"} waiting, next turn]`);
  const updated = prompt.replace(plan.notes.join("\n\n"), () => notes.join("\n\n"));
  const narrow = (body: string) => {
    const offset = body.lastIndexOf(prompt);
    if (offset < 0) throw new Error("Missing current turn prompt");
    return body.slice(0, offset) + updated + body.slice(offset + prompt.length);
  };
  return { text: narrow(text), fallback: fallback && narrow(fallback), ids: sent.map((note) => note.id) };
}

interface Dispatch {
  botId: string;
  ids: string[];
  turnId?: string;
  early: Map<string, boolean>;
}

/** The adapter can finish before returning its handle. Only its matching
 * completion can acknowledge these rows, while this dispatch owns the chat. */
export class PaneDeliveries {
  private readonly current = new Map<string, Dispatch>();
  private readonly store: Pick<Store, "markPaneNotesDelivered">;

  constructor(store: Pick<Store, "markPaneNotesDelivered">) {
    this.store = store;
  }

  replace(threadId: string) {
    this.current.delete(threadId);
  }

  async dispatch(botId: string, threadId: string, ids: string[], send: () => Promise<TurnStartResult>) {
    const entry: Dispatch = { botId, ids, early: new Map() };
    this.current.set(threadId, entry);
    try {
      const started = await send();
      entry.turnId = started.turnId;
      const accepted = entry.early.get(started.turnId);
      if (accepted !== undefined && this.current.get(threadId) === entry) this.complete(threadId, started.turnId, accepted);
      return started;
    } catch (error) {
      if (this.current.get(threadId) === entry) this.replace(threadId);
      throw error;
    }
  }

  complete(threadId: string, turnId: string | undefined, accepted: boolean) {
    const entry = this.current.get(threadId);
    if (!entry || !turnId) return;
    if (!entry.turnId) {
      entry.early.set(turnId, accepted);
      return;
    }
    if (entry.turnId !== turnId) return;
    this.replace(threadId);
    if (accepted) this.store.markPaneNotesDelivered(entry.botId, threadId, entry.ids.at(-1), entry.ids);
  }
}
