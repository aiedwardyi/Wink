/** How long a task record whose read failed is not read again. */
const HOLD_MS = 3_000;

/** A task record read that failed is remembered for a short time: the looks in that time throw the same error again
 * without touching the disk or waiting out a hold, so a record that stays held or denied costs one read per hold, not
 * one per view. Never "no record": a writer still gets the failure. A good read clears it. */
export class FailedTaskReads {
  private failed = new Map<string, { error: unknown; until: number }>();

  read<T>(threadId: string, read: () => T): T {
    const failed = this.failed.get(threadId);
    if (failed && Date.now() < failed.until) throw failed.error;
    try {
      const value = read();
      this.failed.delete(threadId);
      return value;
    } catch (error) {
      if (!failed) console.error(`task state: ${threadId} could not be read; not read again for ${HOLD_MS / 1000} s at a time until it reads`, error);
      this.failed.set(threadId, { error, until: Date.now() + HOLD_MS });
      throw error;
    }
  }

  forget(threadId: string): void {
    this.failed.delete(threadId);
  }
}
