const KEPT = 20;
/** Time for the last words of a page that is awake. */
const GOODBYE_MS = 5_000;

type Call = { callId: string; hangUp?: () => void };
const frame = (callId: string) => ({ kind: "voice.taken", callId });

/** A person talks in one call at a time: the one placed last goes on, once it has opened. */
export class OneCall {
  private readonly broadcast: (frame: { kind: string; callId: string }) => void;
  private readonly movedOn?: (from: string, to: string) => void;
  private placed = 0;
  private newest = 0;
  private current?: Call;
  private readonly over = new Map<string, number>();

  constructor(broadcast: OneCall["broadcast"], movedOn?: OneCall["movedOn"]) {
    this.broadcast = broadcast;
    this.movedOn = movedOn;
  }

  /** The answer is asked once the call has opened: false when one placed after it already goes on. */
  place() {
    const order = ++this.placed;
    return (callId: string, hangUp?: () => void) => {
      const call = { callId, hangUp };
      const last = this.current;
      // Also behind a newer call that has ended since.
      const late = this.newest > order;
      if (!late) {
        this.current = call;
        this.newest = order;
      }
      const [over, on] = late ? [call, last] : [last, call];
      if (over && on) this.movedOn?.(over.callId, on.callId);
      if (over) this.end(over);
      return !late;
    };
  }

  /** The person hung up, so the next call takes nothing over. */
  ended(callId: string) {
    if (this.current?.callId === callId) this.current = undefined;
  }

  /** When the person went on in another call. */
  taken(callId: string) { return this.over.get(callId); }

  /** For a window that could not resume its stream. */
  replay() { return [...this.over.keys()].map(frame); }

  private end({ callId, hangUp }: Call) {
    this.over.set(callId, Date.now());
    if (this.over.size > KEPT) this.over.delete(this.over.keys().next().value!);
    this.broadcast(frame(callId));
    // A device that sleeps says no goodbye itself.
    if (hangUp) setTimeout(hangUp, GOODBYE_MS).unref();
  }
}
