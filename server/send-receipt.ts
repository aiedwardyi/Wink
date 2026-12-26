import type { Message } from "./store.ts";

/** Result of startTurn / startClaimedTurn. A prepare failure still persists
 * the user line, but must not look like a successful dispatch. */
export type StartedTurn = {
  message?: Message;
  dispatchFailed?: boolean;
  cancelled?: boolean;
  error?: string;
};

export function startedTurn(
  message?: Message,
  extra?: { dispatchFailed?: boolean; cancelled?: boolean; error?: string },
): StartedTurn {
  return {
    ...(message ? { message } : {}),
    ...(extra?.dispatchFailed ? { dispatchFailed: true as const, error: extra.error } : {}),
    ...(extra?.cancelled ? { cancelled: true as const } : {}),
  };
}

/** A start's receipt: ready once its line is stored, or the start's own end when that comes first. */
export function onceStored(start: (onStored: (message: Message) => void) => Promise<StartedTurn>): Promise<StartedTurn> {
  return new Promise((resolve, reject) => {
    start((message) => resolve(startedTurn(message))).then(resolve, reject);
  });
}

export function sendPostReceipt(started: StartedTurn, threadId: string) {
  return {
    ok: true as const,
    threadId,
    ...(started.message ? { message: started.message } : {}),
    ...(started.dispatchFailed ? { dispatchFailed: true as const, error: started.error } : {}),
    ...(started.cancelled ? { cancelled: true as const } : {}),
  };
}
