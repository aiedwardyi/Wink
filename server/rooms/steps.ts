// When each bot in a team room last did something new, so every PC's working
// line counts from the same moment. Told at once, then at most once a second.
import type { RuntimeEvent } from "../contracts.ts";
import { isTurnStep, writesAnswer, type LiveStep } from "../../shared/turn-step.ts";

const STEP_TELL_MS = 1_000;

type Step = { at: number; told: number; timer?: NodeJS.Timeout };
/** `at` is null once the bot's turn is over. */
type Tell = (roomId: string, id: string, at: number | null) => void;

export class RoomSteps {
  private readonly rooms = new Map<string, Map<string, Step>>();
  private readonly tell: Tell;

  constructor(tell: Tell) {
    this.tell = tell;
  }

  note(roomId: string, id: string, at = Date.now()): void {
    const room = this.rooms.get(roomId) ?? new Map<string, Step>();
    this.rooms.set(roomId, room);
    const step = room.get(id) ?? { at: 0, told: 0 };
    if (at <= step.at) return;
    step.at = at;
    room.set(id, step);
    if (step.timer) return;
    const send = () => {
      step.timer = undefined;
      step.told = Date.now();
      this.tell(roomId, id, step.at);
    };
    const wait = step.told + STEP_TELL_MS - Date.now();
    if (wait <= 0) return send();
    step.timer = setTimeout(send, wait);
    step.timer.unref();
  }

  clear(roomId: string, id: string): void {
    const room = this.rooms.get(roomId);
    const step = room?.get(id);
    if (!room || !step) return;
    clearTimeout(step.timer);
    room.delete(id);
    if (!room.size) this.rooms.delete(roomId);
    this.tell(roomId, id, null);
  }

  at(roomId: string, id: string): number | undefined {
    return this.rooms.get(roomId)?.get(id)?.at;
  }

  /** How long ago each step was: another PC's clock may differ from this one's. */
  ages(roomId: string): Array<{ id: string; ago: number }> {
    return [...(this.rooms.get(roomId) ?? [])].map(([id, { at }]) => ({ id, ago: Math.max(0, Date.now() - at) }));
  }
}

type Seat = { steps: RoomSteps; roomId: string; id: string };
/** Every running turn by thread, with its seat when a team room shows it. */
export type LiveTurns = Map<string, LiveStep & { turnId?: string; seat?: Seat }>;

/** Keeps the latest step of every running turn, and tells team rooms about the ones this PC's own bots take there. */
export function followTurnSteps(deps: { seat(threadId: string): Seat | undefined; stale(threadId: string, turnId: string | undefined): boolean; turns?: LiveTurns }): (event: RuntimeEvent) => void {
  const turns: LiveTurns = deps.turns ?? new Map();
  return (event) => {
    const { threadId, turnId } = event;
    const known = turns.get(threadId);
    const turn = known && turnId && known.turnId && known.turnId !== turnId ? undefined : known;
    if (event.type === "turn.completed") {
      if (!turn) return;
      turns.delete(threadId);
      turn.seat?.steps.clear(turn.seat.roomId, turn.seat.id);
      return;
    }
    if (deps.stale(threadId, turnId)) return;
    const wrote = turn?.writing ?? false;
    const writing = writesAnswer(event, wrote);
    if (event.type === "turn.started" ? turn : !isTurnStep(event, wrote)) {
      if (turn) turn.writing = writing;
      return;
    }
    const at = Date.now();
    const seat = deps.seat(threadId) ?? turn?.seat;
    turns.set(threadId, { turnId: turnId ?? turn?.turnId, at, writing, seat });
    seat?.steps.note(seat.roomId, seat.id, at);
  };
}
