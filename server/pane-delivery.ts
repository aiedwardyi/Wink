import { isNoteRow, pathRows } from "../shared/path-rows.ts";
import { estimateContextTokens, fitPaneNotes, nativeReplayBudget, noteShare, paneNotesForTurn } from "./context-compaction.ts";
import type { TurnStartResult } from "./contracts.ts";
import { wakesElsewhere } from "./pane-wake.ts";
import type { Message, Store, TaskRecord } from "./store.ts";

/** Pending output travels with the request, even for providers with native history. `wokenOn`: the PC whose note started the turn. */
export function planPaneDelivery(rows: Message[], skip: ReadonlySet<string>, task: Pick<TaskRecord, "paneNotesDeliveredId" | "paneNotesPendingIds">, window: number, carried = task.paneNotesPendingIds ?? [], wokenOn?: string) {
  const held = new Set(task.paneNotesPendingIds);
  const elsewhere = wokenOn ? pathRows(rows, isNoteRow).filter((row) => !held.has(row.id) && wakesElsewhere(row, wokenOn)).map((row) => row.id) : [];
  const batch = paneNotesForTurn(rows, elsewhere.length ? new Set([...skip, ...elsewhere]) : skip, task.paneNotesDeliveredId ?? undefined, true, true, window, task.paneNotesPendingIds);
  const ids = batch.ids ?? [];
  const pendingIds = batch.pendingIds ?? [];
  const excludeIds = pendingIds.length || ids.length ? new Set([...skip, ...pendingIds, ...ids]) : skip;
  const sent = batch.sent ?? [];
  const tokens = batch.tokens ?? 0;
  // A held batch is current input. Use the gap between history and request
  // budgets before charging it to history again on the draining turn.
  const carriedIds = new Set(carried);
  const draining = carriedIds.size && pendingIds.some((id) => carriedIds.has(id));
  const reserveTokens = Math.min(noteShare(window), draining ? Math.max(0, tokens - (nativeReplayBudget(window) - Math.floor(window / 2))) : tokens);
  return { notes: batch.notes, ids, pendingIds, excludeIds, tokens, reserveTokens, waitIds: batch.waitIds, sent };
}

type PanePlan = ReturnType<typeof planPaneDelivery>;

interface SummaryPath {
  rows: Message[];
  task: Pick<TaskRecord, "paneNotesDeliveredId" | "paneNotesPendingIds">;
  skip: ReadonlySet<string>;
  hold(ids: string[]): void;
  currentPrompt: string;
}

/** Only permission changes can join the planned batch. Keep intervening reports behind the watermark retryable. */
function refreshPermissions(plan: PanePlan, path: SummaryPath, window: number) {
  const latest = planPaneDelivery(path.rows, path.skip, path.task, window);
  const pending = new Set(plan.pendingIds);
  if ((latest.waitIds?.size ?? 0) === (plan.waitIds?.size ?? 0) &&
    [...plan.waitIds ?? []].every(id => latest.waitIds?.has(id)) &&
    !latest.sent.some(note => note.permission && !pending.has(note.id))) return plan;

  path.hold(latest.pendingIds);
  const planned = new Set(plan.ids);
  const sent = latest.sent.filter(note => note.permission || planned.has(note.id));
  return { pendingIds: latest.pendingIds, waitIds: latest.waitIds, sent };
}

/** A late fold or failed resume can shrink the reservation. Narrow both prompts together. */
export function finalPaneDelivery(plan: PanePlan, input: {
  window: number; text: string; fallback?: string; system: string; systemUpdate: string;
  transcript?: { text: string }[]; prompt: string; overhead?: number; spare?: number; woken?: boolean; afterSummary?: SummaryPath;
}) {
  const { prompt, window, afterSummary } = input;
  const batch = afterSummary ? refreshPermissions(plan, afterSummary, window) : plan;
  const render = (sent: PanePlan["sent"]) => {
    const held = batch.pendingIds.length - sent.filter(note => !note.mail).length;
    const notes = sent.map(note => note.text);
    if (held) notes.push(`[+${held} worker note${held === 1 ? "" : "s"} waiting, next turn]`);
    const updated = plan.notes.length
      ? prompt.replace(plan.notes.join("\n\n"), () => notes.join("\n\n"))
      : [...notes, ...(prompt === afterSummary?.currentPrompt ? ["Current message:"] : []), prompt].join("\n\n");
    const replace = (body: string) => {
      const offset = body.lastIndexOf(prompt);
      if (offset < 0) throw new Error("Missing current turn prompt");
      return body.slice(0, offset) + updated + body.slice(offset + prompt.length);
    };
    return { text: replace(input.text), fallback: input.fallback && replace(input.fallback), ids: sent.map(note => note.id) };
  };
  const delivery = batch === plan ? { text: input.text, fallback: input.fallback, ids: plan.ids } : render(batch.sent);
  if (!delivery.ids.length) return delivery;
  const budget = nativeReplayBudget(window) - (input.overhead ?? 0);
  const used = ({ text, fallback }: typeof delivery) => estimateContextTokens([{ text: input.system }]) + Math.max(
    estimateContextTokens([{ text }, { text: input.systemUpdate }, ...input.transcript ?? []]),
    fallback ? estimateContextTokens([{ text: fallback }]) : 0,
  );
  const excess = used(delivery) - budget;
  if (excess <= 0) return delivery;
  // Reprice the refreshed prefix with its waiting notice already in both prompts.
  const room = batch === plan ? plan.tokens - excess - 32 : budget - used(render([]));
  const lone = room + (input.spare ?? 0);
  // a wake has only its note to say, so there none waits for a shorter message
  const message = input.woken ? 0 : estimateContextTokens([{ text: prompt }]) - plan.tokens;
  return render(fitPaneNotes(batch.sent, room, batch.waitIds, lone, lone + message));
}

interface Dispatch {
  botId?: string;
  ids: string[];
  turnId?: string;
  settleMail?: (accepted: boolean) => void;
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
    const entry = this.current.get(threadId);
    this.current.delete(threadId);
    entry?.settleMail?.(false);
  }

  async dispatch(botId: string | undefined, threadId: string, ids: string[], send: () => Promise<TurnStartResult>, fold?: (turnId: string) => (accepted: boolean) => void) {
    this.replace(threadId);
    const entry: Dispatch = { botId, ids, early: new Map() };
    this.current.set(threadId, entry);
    try {
      const started = await send();
      if (this.current.get(threadId) !== entry) return started;
      entry.turnId = started.turnId;
      entry.settleMail = fold?.(started.turnId);
      const accepted = entry.early.get(started.turnId);
      if (accepted !== undefined) this.complete(threadId, started.turnId, accepted);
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
    this.current.delete(threadId);
    entry.settleMail?.(accepted);
    if (accepted && entry.botId) this.store.markPaneNotesDelivered(entry.botId, threadId, entry.ids.at(-1), entry.ids);
  }
}
