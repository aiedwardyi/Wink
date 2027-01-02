interface Held { start: () => void; claimed: boolean; open: boolean }

/** Starts nobody waits for, each held while the lines that wait for its chat go in. */
export class TurnGaps {
  private readonly held = new Map<string, Held>();

  /** Whether lines go into this chat now, although a turn has claimed it. */
  isOpen(threadId: string): boolean {
    const held = this.held.get(threadId);
    return Boolean(held?.claimed && held.open);
  }

  /** Settles once `letIn` is done or a person acts, and never fails: the turn starts either way. */
  hold(threadId: string, claimed: boolean, order: (work: () => Promise<void>) => Promise<void>, letIn: () => Promise<void>): Promise<void> {
    return new Promise((resolve) => {
      const held: Held = { claimed, open: false, start: () => {
        if (this.held.get(threadId) === held) this.held.delete(threadId);
        resolve();
      } };
      this.end(threadId);
      this.held.set(threadId, held);
      order(async () => {
        if (this.held.get(threadId) !== held) return;
        held.open = true;
        await letIn();
      }).then(held.start, held.start);
    });
  }

  /** A person acts: the turn starts at once, and the work stops at its next step as it does for any turn. */
  end(threadId: string): void {
    this.held.get(threadId)?.start();
  }
}
