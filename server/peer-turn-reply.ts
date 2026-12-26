// A handoff's reply is its whole turn's text, by ask_bot's rules (turn-reply.ts).
// Collection starts before dispatch, so an ask adopted at its time limit keeps
// what it wrote before; engine summaries are not the bot's words and stay out.
import type { RuntimeEvent } from "./contracts.ts";
import { peerReplyText } from "./peer-user-reply.ts";
import { ownTurnReply } from "./turn-reply.ts";

export interface PeerTurnReply {
  readonly engine?: string;
  /** The turn's text so far; undefined until it wrote some. */
  text(): string | undefined;
  /** Stops collecting; the text stays readable. */
  release(): void;
  /** Collects one more turn onto the same text. */
  next(): void;
}

export function peerTurnReplies(stale: (threadId: string, turnId: string | undefined) => boolean) {
  const live = new Map<string, Set<(event: RuntimeEvent) => void>>();
  return {
    /** Collects the next turn on `threadId`, onto what was `said` before. A competing ask that never starts leaves another collection there intact. */
    start(threadId: string, said?: string): PeerTurnReply {
      const reply = ownTurnReply(stale);
      let text = said;
      let engine: string | undefined;
      let done = false;
      const release = () => {
        const observers = live.get(threadId);
        if (observers?.delete(observe) && !observers.size) live.delete(threadId);
      };
      const observe = (event: RuntimeEvent) => {
        if (done || (event.type === "item.completed" && event.itemType === "assistant_text" && event.summarized)) return;
        const peer = event.type === "item.completed" && event.itemType === "assistant_text" ? peerReplyText(event.text) : undefined;
        if (peer !== undefined && !peer.trim()) return;
        const step = reply.fold(peer === undefined ? event : { ...event, text: peer } as RuntimeEvent);
        if (step === "completed") {
          done = true;
          release();
        } else if (step) {
          text = step.replace || text === undefined ? step.text : `${text}\n${step.text}`;
          engine = event.provider;
        }
      };
      const collect = () => live.set(threadId, (live.get(threadId) ?? new Set()).add(observe));
      collect();
      return { text: () => text, get engine() { return engine; }, release, next: () => {
        done = false;
        reply.next();
        collect();
      } };
    },
    observe(event: RuntimeEvent): void {
      for (const observe of live.get(event.threadId) ?? []) observe(event);
    },
    _live: () => [...live.values()].reduce((count, observers) => count + observers.size, 0),
  };
}
