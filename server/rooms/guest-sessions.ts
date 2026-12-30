import type { ResumeSeed } from "../turn-context.ts";

// A joined room's chat takes its owner's turns and read-only turns on other people's words alike.
// An owner's turn can read this PC's files into the engine's session, so a guest's turn that
// resumed that session could repeat them. A guest's turn resumes only a session that guests'
// turns alone built; otherwise it starts over from the chat's words, which the room already saw.
// In memory only: after a restart a guest's first turn starts over, the safe side.
export class GuestSessions {
  // the cursor an owner's turn left when guests took over: still the owner's until a guest's session replaces it
  private readonly owned = new Map<string, { instanceId: string; cursor: string }>();
  // the same for a session told that a member's order counts as its owner's
  private readonly told = new Map<string, { instanceId: string; cursor: string }>();

  private readonly shared: (threadId: string) => boolean;

  constructor(shared: (threadId: string) => boolean = () => true) {
    this.shared = shared;
  }

  /** A guest's read-only turn: true when the session it would resume may hold an owner's turn. */
  guestTurn(threadId: string, instanceId: string, cursor: ResumeSeed["cursor"]): boolean {
    return this.startsOver(this.owned, threadId, instanceId, cursor);
  }

  /** True when the turn may not hear that a member's order counts as its owner's and its session may have. After a restart only a shared bot's may. */
  ordersTurn(threadId: string, instanceId: string, cursor: ResumeSeed["cursor"], { orders, unshared }: { orders?: boolean; unshared?: boolean }): boolean {
    if (orders) this.told.set(threadId, { instanceId: "", cursor: "" });
    if (orders ?? !unshared) return false;
    return (this.told.has(threadId) || this.shared(threadId)) && this.startsOver(this.told, threadId, instanceId, cursor);
  }

  private startsOver(held: typeof this.owned, threadId: string, instanceId: string, cursor: ResumeSeed["cursor"]): boolean {
    const key = JSON.stringify(cursor ?? null);
    const before = held.get(threadId);
    if (before?.instanceId === instanceId && before.cursor !== key) return false;
    held.set(threadId, { instanceId, cursor: key });
    return true;
  }

  /** Any other turn: the session may hold this PC's files again. */
  ownerTurn(threadId: string): void {
    this.owned.delete(threadId);
  }
}
