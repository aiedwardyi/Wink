// Stall-watchdog contract: activity keeps a turn alive indefinitely, human
// approvals pause the clock, silence past the ceiling stalls exactly once.
import { describe, expect, it } from "vitest";

import { TurnWatchdog, type WatchedTurn } from "./turn-watchdog.ts";

const STALL = 10_000;

function rig() {
  let now = 0;
  const stalls: WatchedTurn[] = [];
  const quiet: boolean[] = [];
  const dog = new TurnWatchdog({
    stallMs: STALL,
    checkMs: 60_000,
    onStall: (turn) => stalls.push(turn),
    onQuiet: (turn) => quiet.push(turn.quiet),
    now: () => now,
  });
  return { dog, stalls, quiet, tick: (ms: number) => (now += ms) };
}

describe("TurnWatchdog", () => {
  it("stalls a silent turn once, and only once", () => {
    const { dog, stalls, tick } = rig();
    dog.watch("t1", "bot1");
    tick(STALL - 1);
    dog.sweep();
    expect(stalls).toHaveLength(0);
    tick(2);
    dog.sweep();
    expect(stalls).toEqual([expect.objectContaining({ threadId: "t1", botId: "bot1" })]);
    dog.sweep();
    expect(stalls).toHaveLength(1);
    expect(dog.watching("t1")).toBe(false);
  });

  it("any event on the thread resets the clock", () => {
    const { dog, stalls, tick } = rig();
    dog.watch("t1", "bot1");
    for (let i = 0; i < 10; i++) {
      tick(STALL - 1);
      dog.touch("t1");
    }
    dog.sweep();
    expect(stalls).toHaveLength(0);
  });

  it("never stalls a turn waiting on a human, however long they take", () => {
    const { dog, stalls, tick } = rig();
    dog.watch("t1", "bot1");
    dog.setWaitingOnHuman("t1", true);
    tick(STALL * 100);
    dog.sweep();
    expect(stalls).toHaveLength(0);
    // the answer restarts the clock rather than inheriting the wait
    dog.setWaitingOnHuman("t1", false);
    tick(STALL - 1);
    dog.sweep();
    expect(stalls).toHaveLength(0);
    tick(2);
    dog.sweep();
    expect(stalls).toHaveLength(1);
  });

  it("never stalls a turn with a tool in flight, however long it runs", () => {
    const { dog, stalls, tick } = rig();
    dog.watch("t1", "bot1");
    dog.toolStarted("t1", "call-1");
    tick(STALL * 2);
    dog.sweep();
    expect(stalls).toHaveLength(0);
    tick(2 * 60 * 60_000);
    dog.sweep();
    expect(stalls).toHaveLength(0);
  });

  it("flags a tool silent past the stall window once, and clears it when the turn speaks", () => {
    const { dog, stalls, quiet, tick } = rig();
    dog.watch("t1", "bot1");
    dog.toolStarted("t1", "call-1");
    tick(STALL - 1);
    dog.sweep();
    expect(quiet).toEqual([]);
    tick(2);
    dog.sweep();
    tick(STALL * 100);
    dog.sweep();
    expect(quiet).toEqual([true]);
    expect(stalls).toHaveLength(0);
    expect(dog.watching("t1")).toBe(true);
    dog.touch("t1");
    dog.touch("t1");
    expect(quiet).toEqual([true, false]);
  });

  it("an approval clears a quiet tool", () => {
    const { dog, quiet, tick } = rig();
    dog.watch("t1", "bot1");
    dog.toolStarted("t1", "call-1");
    tick(STALL + 1);
    dog.sweep();
    dog.setWaitingOnHuman("t1", true);
    expect(quiet).toEqual([true, false]);
  });

  it("Stop settling a quiet tool's turn forgets it", () => {
    const { dog, stalls, quiet, tick } = rig();
    dog.watch("t1", "bot1");
    dog.toolStarted("t1", "call-1");
    tick(STALL + 1);
    dog.sweep();
    dog.settle("t1");
    expect(dog.watching("t1")).toBe(false);
    tick(STALL * 2);
    dog.sweep();
    expect(stalls).toHaveLength(0);
    expect(quiet).toEqual([true]);
  });

  it("stalls a silent turn once its tool completes", () => {
    const { dog, stalls, tick } = rig();
    dog.watch("t1", "bot1");
    dog.toolStarted("t1", "call-1");
    tick(STALL * 2);
    dog.sweep();
    expect(stalls).toHaveLength(0);
    dog.toolCompleted("t1", "call-1");
    dog.touch("t1");
    tick(STALL + 1);
    dog.sweep();
    expect(stalls).toHaveLength(1);
  });

  it("a settled turn is forgotten", () => {
    const { dog, stalls, tick } = rig();
    dog.watch("t1", "bot1");
    dog.settle("t1");
    tick(STALL * 2);
    dog.sweep();
    expect(stalls).toHaveLength(0);
  });

  it("re-watching a thread replaces the previous turn", () => {
    const { dog, stalls, tick } = rig();
    const first = dog.watch("t1", "bot1");
    tick(STALL - 1);
    dog.watch("t1", "bot2");
    dog.settle("t1", first);
    tick(2);
    dog.sweep();
    expect(stalls).toHaveLength(0);
    tick(STALL);
    dog.sweep();
    expect(stalls).toEqual([expect.objectContaining({ botId: "bot2" })]);
  });
});
