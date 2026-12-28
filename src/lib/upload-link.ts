let link = new AbortController();
let away = false;
let reportLost: (() => void) | undefined;
const waiting = new Map<() => void, AbortSignal | undefined>();

export const relayError = (status: number) => status === 502 || status === 503 || status === 504;

/** Nothing came back from the PC itself. A refusal is an answer. */
export const noAnswer = (error: Error & { status?: number }): boolean =>
  error?.name === "AbortError" || error?.name === "TimeoutError" || relayError(error?.status ?? 0) || error instanceof TypeError;

export function uploadsOffline(): void {
  if (away) return;
  away = true;
  const old = link;
  link = new AbortController();
  old.abort();
}

export function watchUploadLink(lostLink: () => void) {
  reportLost = lostLink;
  return () => {
    if (reportLost !== lostLink) return;
    reportLost = undefined;
    away = false;
  };
}

export function uploadsOnline(lost: boolean): void {
  if (lost) uploadsOffline();
  away = false;
  for (const resume of waiting.keys()) resume();
}

export function uploadLink(signal?: AbortSignal) {
  const current = link.signal;
  const attempt = new AbortController();
  const disconnect = () => attempt.abort(current.reason);
  const cancel = () => attempt.abort(signal?.reason);
  current.addEventListener("abort", disconnect);
  signal?.addEventListener("abort", cancel);
  return {
    current,
    signal: attempt.signal,
    release() {
      current.removeEventListener("abort", disconnect);
      signal?.removeEventListener("abort", cancel);
    },
  };
}

export const uploadsWaiting = () => away;
export const waitingForLink = (signal: AbortSignal) => [...waiting.values()].includes(signal);

export function whenBack(signal?: AbortSignal): Promise<void> {
  if (!away || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const resume = () => {
      waiting.delete(resume);
      signal?.removeEventListener("abort", resume);
      resolve();
    };
    waiting.set(resume, signal);
    signal?.addEventListener("abort", resume);
  });
}

/** A request can lose the PC before the stream notices. A file refused on its own must leave other chats alone. */
export async function sendOnUploadLink<T>(send: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (;;) {
    signal?.throwIfAborted();
    const { current, signal: attempt, release } = uploadLink(signal);
    try {
      return await send(attempt);
    } catch (error) {
      if (signal?.aborted || !(error instanceof Error) || !noAnswer(error)) throw error;
      if (!away && !current.aborted) {
        if (!reportLost) throw error;
        const reached = await fetch("/api/health", { cache: "no-store", signal: attempt }).then((answer) => answer.status < 500, () => false);
        if (!current.aborted && !signal?.aborted && !reached && reportLost) {
          // A hidden phone keeps the stream's outage notice quiet until it wakes.
          uploadsOffline();
          reportLost();
        }
        if (!current.aborted && !away) throw error;
      }
      await whenBack(signal);
    } finally {
      release();
    }
  }
}
