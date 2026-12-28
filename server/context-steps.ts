import { setImmediate } from "node:timers/promises";

export const SUMMARY_BATCH_ROWS = 256;

export function summaryBatch() {
  let rows = 0;
  let chars = 0;
  return (text?: string) => {
    chars += Math.min(text?.length ?? 0, 4_096);
    if (++rows < SUMMARY_BATCH_ROWS && chars < 16_384) return false;
    rows = chars = 0;
    return true;
  };
}

/** The same plan for callers that need it now and turns that can let other chats in between pages. */
export function finish<T>(steps: Generator<void, T>): T {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

export async function inPieces<T>(steps: Generator<void, T>, signal?: AbortSignal): Promise<T> {
  for (;;) {
    signal?.throwIfAborted();
    const step = steps.next();
    if (step.done) return step.value;
    await setImmediate();
  }
}
