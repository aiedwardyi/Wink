import { describe, expect, it } from "vitest";

import type { Message } from "@/state/store";
import type { RoutineRunCardData } from "../../shared/routine-run";
import { turnRequest } from "./turn-request";

type Run = Pick<RoutineRunCardData, "status" | "startedAt" | "finishedAt" | "wake">;

const typed = (id: string, at: number): Message => ({ id, at, role: "user", kind: "text", text: id });
const said = (id: string, at: number, turnStart?: Message["turnStart"]): Message => ({ id, at, role: "bot", kind: "text", text: id, turnStart });
const alarm = (at: number, run: Run): Message => ({
  id: "alarm", at, role: "bot", kind: "routine.run", origin: "desk", routineRun: { runId: "run", routineId: "oven", routineName: "Oven", ...run },
});
const spent = (id: string, at: number, ownerDeviceId: string): Message => ({
  id, at, role: "bot", kind: "activity", tool: { name: "error: Plan spent", ok: false, usageLimit: { resetsAt: null, ownerDeviceId } },
});

describe("turnRequest", () => {
  it("finds the typed message behind a row", () => {
    const ask = typed("ask", 1);
    expect(turnRequest([typed("older", 0), ask, said("a", 2), said("b", 3)], "b")).toBe(ask);
  });

  it.each<[string, Run]>([
    ["finished", { status: "completed", startedAt: 3 }],
    ["failed", { status: "failed", startedAt: 3 }],
    ["was stopped", { status: "cancelled", startedAt: 3 }],
    ["is a bot's own wake", { status: "failed", startedAt: 3, wake: true }],
  ])("gives a row of an alarm that %s no older request", (_label, run) => {
    expect(turnRequest([typed("ask", 1), said("done", 2), alarm(3, run), said("own", 4)], "own")).toBeNull();
  });

  it.each<[string, Run]>([
    ["still waits", { status: "queued" }],
    ["was missed", { status: "missed" }],
    ["was cancelled first", { status: "cancelled" }],
    ["could not start", { status: "failed" }],
    ["rang once that turn was over", { status: "failed", startedAt: 5 }],
  ])("keeps the request of a turn whose alarm %s", (_label, run) => {
    const ask = typed("ask", 1);
    expect(turnRequest([ask, alarm(2, run), said("answer", 4)], "answer")).toBe(ask);
  });

  it.each(["typed", undefined] as const)("keeps the request of an answer while an alarm runs on another PC (%s)", (turnStart) => {
    const ask = typed("ask", 1);
    expect(turnRequest([ask, alarm(2, { status: "completed", startedAt: 2 }), said("answer", 3, turnStart)], "answer")).toBe(ask);
  });

  it.each([["typed", "alarm"], ["typed", "note"], [undefined, undefined]] as const)("gives an alarm's row no line typed while it waited (%s, %s)", (first, second) => {
    const ask = typed("ask", 2);
    const rows = [alarm(1, { status: "failed", startedAt: 4 }), ask, said("answer", 3, first), said("own", 5, second)];
    expect(turnRequest(rows, "own")).toBeNull();
    expect(turnRequest(rows, "answer")).toBe(ask);
  });

  it.each<[string, Run, Message]>([
    ["its turn had spoken before", { status: "running", startedAt: 3 }, { ...said("own", 4), replyTurnId: "turn" }],
    ["the alarm was over", { status: "completed", startedAt: 3, finishedAt: 4 }, said("own", 5)],
    ["the plan was spent here, not there", { status: "running", startedAt: 3 }, spent("own", 4, "laptop")],
  ])("keeps the request of an older row beside an alarm on another PC: %s", (_label, run, own) => {
    const ask = typed("ask", 1);
    expect(turnRequest([ask, { ...said("first", 2), replyTurnId: "turn" }, alarm(3, run), own], "own")).toBe(ask);
  });

  it("knows an alarm's older plan limit row by its PC", () => {
    expect(turnRequest([typed("stopped", 1), alarm(2, { status: "waiting", startedAt: 2 }), spent("own", 3, "desk")], "own")).toBeNull();
  });

  it("finds what was typed after an alarm", () => {
    const ask = typed("ask", 4);
    expect(turnRequest([alarm(1, { status: "completed", startedAt: 1 }), said("own", 2), ask, said("answer", 5)], "answer")).toBe(ask);
  });

  it("knows none while no page holds it", () => {
    expect(turnRequest([said("a", 2), said("b", 3)], "b")).toBeUndefined();
    expect(turnRequest([typed("ask", 1)], undefined)).toBeUndefined();
  });
});
