import { paneNotesForSteer } from "./context-compaction.ts";
import { isForeignReport } from "./pane-wake.ts";
import { switchHeld } from "./pending-model.ts";
import { turnRegistry } from "./turn-registry.ts";
import { webhookWork } from "./webhook-work.ts";
import type { ModelSelection, ProviderAdapter } from "./contracts.ts";
import type { Message } from "./store.ts";

/** A steer resolving once the model took the text in; undefined when the engine cannot tell. */
export function steerUntilTaken(adapter: Pick<ProviderAdapter, "capabilities" | "steer"> | undefined, threadId: string, text: string, onTaken?: () => void): Promise<boolean> | undefined {
  if (!adapter?.capabilities.queueing || !adapter.capabilities.steerConsumed || !adapter.steer) return undefined;
  const beside = turnRegistry.steerNotes(threadId, text, false);
  let consumed: (taken: boolean) => void = () => {};
  // onTaken runs at the read itself, before the next request's text lands
  const taken = new Promise<boolean>((resolve) => (consumed = (ok) => {
    if (ok) {
      beside.accepted?.();
      onTaken?.();
    }
    resolve(ok);
  }));
  turnRegistry.joins(threadId);
  adapter.steer(threadId, [...beside.notes, text].join("\n\n"), consumed).then((written) => written || consumed(false), () => consumed(false));
  return taken;
}

export interface NoteSteerDeps {
  enabled(botId: string): boolean;
  paused(botId: string): boolean;
  /** A teammate's turn on the thread holds notes for the wake after it. */
  holds?(threadId: string): boolean;
  /** The teacher's turn on this thread, once its dispatch has moved the watermark. */
  liveTurn(botId: string, threadId: string): string | undefined;
  busy(botId: string, threadId: string): boolean;
  selected?(botId: string): ModelSelection | undefined;
  /** True once the model took the text in, false when it never will. Undefined when the engine cannot steer or tell. */
  steer(botId: string, threadId: string, text: string, noteIds: string[]): Promise<boolean> | undefined;
  messages(threadId: string): Message[];
  pendingIds?(botId: string, threadId: string): string[] | undefined;
  deliveredId(botId: string, threadId: string): string | undefined;
  markDelivered(botId: string, threadId: string, noteId: string, ids: string[], turnId: string): void;
  wake(botId: string, threadId: string, paneId?: string): void;
}

/** Steers pane notes into the teacher's live turn, one thread at a time; anything else waits for the wake. */
export class NoteSteerer {
  private readonly chains = new Map<string, Promise<void>>();
  private readonly deps: NoteSteerDeps;

  constructor(deps: NoteSteerDeps) {
    this.deps = deps;
  }

  noteArrived(botId: string, threadId: string, paneId?: string): Promise<void> {
    const key = `${botId}\0${threadId}`;
    const run = (this.chains.get(key) ?? Promise.resolve())
      .then(() => this.deliver(botId, threadId, paneId))
      .catch(() => this.wake(botId, threadId, paneId));
    this.chains.set(key, run);
    void run.finally(() => {
      if (this.chains.get(key) === run) this.chains.delete(key);
    });
    return run;
  }

  private async deliver(botId: string, threadId: string, paneId?: string): Promise<void> {
    // Sharing off or wakes paused: paneWake holds the note for the user's next turn.
    if (!this.deps.enabled(botId) || this.deps.paused(botId) || this.deps.holds?.(threadId)) return this.wake(botId, threadId, paneId);
    const turnId = this.deps.liveTurn(botId, threadId);
    if (!turnId) return this.wake(botId, threadId, paneId);
    const deliveredId = this.deps.deliveredId(botId, threadId);
    const messages = this.deps.messages(threadId);
    const skip = new Set(this.deps.pendingIds?.(botId, threadId));
    for (const row of messages) if (webhookWork(row) || isForeignReport(row)) skip.add(row.id);
    const notes = paneNotesForSteer(messages, skip, deliveredId);
    if (!notes.length) return;
    const modelSelection = this.deps.selected?.(botId);
    const steered = this.deps.steer(botId, threadId, notes.map(note => note.text).join("\n\n"), notes.map(note => note.id));
    if (!steered || !(await steered.catch(() => false))) return this.wake(botId, threadId, paneId);
    // The old turn can finish and apply a switch before its receipt reaches us.
    if (modelSelection && switchHeld({ modelSelection, pendingModelSelection: this.deps.selected?.(botId) })) return this.wake(botId, threadId, paneId);
    // A turn claimed since read these notes for its own prefix, and its dispatch moves the watermark.
    // A live one may be the CLI running them itself after a failed turn.
    if (!this.deps.liveTurn(botId, threadId) && this.deps.busy(botId, threadId)) return this.wake(botId, threadId, paneId);
    if (this.deps.deliveredId(botId, threadId) !== deliveredId) return;
    this.deps.markDelivered(botId, threadId, notes.at(-1)!.id, notes.map(note => note.id), turnId);
  }

  private wake(botId: string, threadId: string, paneId?: string) {
    try {
      this.deps.wake(botId, threadId, paneId);
    } catch (err) {
      console.warn("pane note wake failed:", err instanceof Error ? err.message : String(err));
    }
  }
}
