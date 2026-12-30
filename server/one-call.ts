const KEPT = 20;
/** Time for the last words of a page that is awake. */
const GOODBYE_MS = 5_000;

type Call = { callId: string; hangUp?: () => void };
const frame = (callId: string) => ({ kind: "voice.taken", callId });

/** A person talks in one call at a time: the one placed last goes on, once it has opened. */
export class OneCall {
  private readonly broadcast: (frame: { kind: string; callId: string }) => void;
  private readonly movedOn?: (from: string, to?: string) => void;
  private placed = 0;
  private newest = 0;
  private current?: Call;
  /** The call whose page went away, not by a tap on End: the next one goes on from it. */
  private left?: string;
  /** Each call that ended here, with the one the person went on in; null when they had hung up before. */
  private readonly over = new Map<string, string | null>();

  constructor(broadcast: OneCall["broadcast"], movedOn?: OneCall["movedOn"]) {
    this.broadcast = broadcast;
    this.movedOn = movedOn;
  }

  /** `ended`: the call the page ended before. The answer is asked once the call has opened: false when one placed after it already goes on. */
  place(ended?: string) {
    if (ended) {
      this.ended(ended, true);
      this.close(ended, null);
    }
    const order = ++this.placed;
    return (callId: string, hangUp?: () => void) => {
      // Hung up while it opened: it only brings its last words.
      if (this.over.get(callId) === null) return true;
      const call = { callId, hangUp };
      const last = this.current;
      // Also behind a newer call that has ended since.
      const late = this.newest > order;
      const [over, on] = late ? [call, last] : [last, call];
      const from = over?.callId ?? this.left;
      if (from && on) this.movedOn?.(from, on.callId);
      if (!late) {
        this.current = call;
        this.newest = order;
        this.left = undefined;
      }
      if (over) this.end(over, on?.callId);
      return !late;
    };
  }

  /** Once the person hung up, the next call takes nothing over, also when it opened before this is known. */
  ended(callId: string, hungUp?: boolean) {
    if (this.current?.callId === callId) {
      this.current = undefined;
      if (hungUp === false) this.left = callId;
    } else if (hungUp) {
      if (this.left === callId) this.left = undefined;
      if (!this.over.has(callId)) this.close(callId, null);
      this.movedOn?.(callId);
    }
  }

  /** The call the person went on in, if they did. A call from before a restart is not known here, so the one that is on took it over. */
  taken(callId: string) {
    const next = this.over.get(callId);
    if (next !== undefined) return next ?? undefined;
    return this.current?.callId === callId ? undefined : this.current?.callId;
  }

  /** For a window that could not resume its stream. */
  replay() { return [...this.over].flatMap(([callId, next]) => next === null ? [] : frame(callId)); }

  private close(callId: string, next: string | null) {
    this.over.set(callId, next);
    if (this.over.size > KEPT) this.over.delete(this.over.keys().next().value!);
  }

  private end({ callId, hangUp }: Call, next = "") {
    this.close(callId, next);
    this.broadcast(frame(callId));
    // A device that sleeps says no goodbye itself.
    if (hangUp) setTimeout(hangUp, GOODBYE_MS).unref();
  }
}
