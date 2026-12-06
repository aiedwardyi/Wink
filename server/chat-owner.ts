// One provider instance owns a chat. A move waits for nothing: a previous owner still working this chat
// keeps it for the turn, and an owner the chat left is ended once its background work drains.
import type { ProviderInstance } from "./contracts.ts";

type Live = Pick<ProviderInstance, "adapter"> | null | undefined;

/** Running a turn or background work for this thread: the same answer sign-out reads as busy. */
export function threadBusyOn(instance: Live, threadId: string): boolean {
  return Boolean(instance && (instance.adapter.hasSession(threadId) || instance.adapter.hasBackgroundWork?.(threadId)));
}

export class ChatOwners {
  private owners = new Map<string, string>();
  private held = new Set<string>();
  private deps: {
    instance(id: string): Live;
    /** signed in, not draining, not out of usage */
    canTake(id: string): boolean;
    retire(id: string, threadId: string): void;
  };

  constructor(deps: ChatOwners["deps"]) {
    this.deps = deps;
  }

  /** The previous owner while it still works this chat and can take the turn, else the selected instance. */
  pick(threadId: string, selected: string, previous: string | undefined): string {
    if (!previous || previous === selected) return selected;
    return threadBusyOn(this.deps.instance(previous), threadId) && this.deps.canTake(previous) ? previous : selected;
  }

  claim(threadId: string, instanceId: string, previous?: string): void {
    const was = this.owners.get(threadId) ?? previous;
    this.owners.set(threadId, instanceId);
    if (!was || was === instanceId) return;
    this.held.delete(threadId);
    this.deps.retire(was, threadId);
  }

  /** True the first time a chat is held on its previous owner, so the hold is said once. */
  firstHold(threadId: string): boolean {
    if (this.held.has(threadId)) return false;
    this.held.add(threadId);
    return true;
  }

  /** A chat no turn has claimed since boot has nothing to refuse. */
  owns(threadId: string, instanceId: string | undefined): boolean {
    const owner = this.owners.get(threadId);
    return owner === undefined || instanceId === undefined || owner === instanceId;
  }
}
