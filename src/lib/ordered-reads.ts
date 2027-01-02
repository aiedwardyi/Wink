import { fetchResponse, repeatRead, responseBody } from "./api-request";

export type ReadAnswer = { status: number; body: any };

/**
 * Reads of one thing that is asked for again each time it changes. Answers show in the order they were asked for:
 * an older one still shows while a newer one is out, and one that lands cancels every older read. So a slow or hung
 * read never hides, holds up or overwrites another.
 */
export function orderedReads() {
  let asked = 0;
  let shown = 0;
  const out = new Map<number, AbortController>();
  const show = (at: number) => {
    shown = at;
    for (const [each, controller] of out) {
      if (each >= at) continue;
      out.delete(each);
      controller.abort();
    }
  };
  return {
    /** The answer to show now, or null when a newer read has taken over. Throws only when the newest read fails. */
    async read(path: string): Promise<ReadAnswer | null> {
      const at = ++asked;
      const controller = new AbortController();
      out.set(at, controller);
      try {
        const answer = await repeatRead({ signal: controller.signal }, async (init) => {
          const res = await fetchResponse(path, init);
          return { status: res.status, body: await responseBody(res) };
        });
        if (at <= shown) return null;
        show(at);
        return answer;
      } catch (error) {
        if (at < asked || at <= shown) return null;
        throw error;
      } finally {
        out.delete(at);
      }
    },
    /** Nothing asked for so far may show any more. */
    drop() {
      show(asked + 1);
      shown = asked;
    },
  };
}
