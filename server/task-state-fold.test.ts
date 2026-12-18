import { describe, expect, it } from "vitest";

import {
  hasUnfinishedTaskWork,
  isCompletedTaskRecord,
  isPlanFinished,
  shouldDismissCompletedReopen,
} from "../shared/task-resume.ts";

import {
  clearTaskBlockers,
  recordTaskBlocker,
  foldCompletedNextAction,
  recordTaskCompletion,
  recordTaskEvidence,
  recordTaskInstruction,
  seedTaskResumePacket,
  stampTaskResumePacket,
} from "./task-state-fold.ts";
import { isRecoveringPacket } from "./task-recovery-flush.ts";
import type { TaskResumePacket } from "./task-state.ts";

const seed = () => seedTaskResumePacket({
  botId: "bot-1",
  threadId: "thread-1",
  text: "Prepare a weekly competitor brief\nInclude primary sources.",
  messageId: "message-1",
  now: 100,
  turnsAtWrite: 0,
});

// Mirrors the update_task_state route's stamp.
const botSets = (packet: TaskResumePacket, nextAction: string): TaskResumePacket => ({
  ...packet,
  nextAction,
  nextActionInstructionId: packet.instructionId,
  updatedBy: "bot",
});

describe("task state folding", () => {
  it("seeds a task from the first persisted user instruction", () => {
    expect(seed()).toMatchObject({
      goal: "Prepare a weekly competitor brief\nInclude primary sources.",
      plan: [{ step: "Prepare a weekly competitor brief", status: "active" }],
      nextAction: "Prepare a weekly competitor brief",
      evidence: [{ kind: "message", ref: "message-1" }],
      flushReason: "progress",
    });
  });

  it("re-seeds a harness-seeded goal from the newest instruction", () => {
    const updated = recordTaskInstruction(seed(), {
      text: "Add a pricing comparison",
      messageId: "message-2",
      now: 200,
    });

    expect(updated.goal).toBe("Add a pricing comparison");
    expect(updated.nextAction).toBe("Add a pricing comparison");
    expect(updated.instructionAction).toBe("Add a pricing comparison");
    expect(updated.evidence.at(-1)?.ref).toBe("message-2");
  });

  it("keeps a goal the bot set across a later instruction", () => {
    const curated = { ...seed(), goal: "Ship the Q3 competitor programme", updatedBy: "bot" as const };
    const updated = recordTaskInstruction(curated, {
      text: "Add a pricing comparison",
      messageId: "message-2",
      now: 200,
    });

    expect(updated.goal).toBe("Ship the Q3 competitor programme");
    expect(updated.instructionGoal).toBe(seed().goal);
    expect(updated.nextAction).toBe("Add a pricing comparison");
    expect(updated.instructionAction).toBe("Add a pricing comparison");
  });

  it("leaves a record written before the goal anchor existed alone", () => {
    const legacy = seed();
    delete legacy.instructionGoal;
    delete legacy.instructionStep;
    const updated = recordTaskInstruction(legacy, {
      text: "Add a pricing comparison",
      messageId: "message-2",
      now: 200,
    });

    expect(updated.goal).toContain("weekly competitor brief");
    expect(updated.instructionGoal).toBeUndefined();
    expect(updated.plan).toEqual(seed().plan);
    expect(updated.instructionStep).toBeUndefined();
    expect(updated.instructionAction).toBe("Add a pricing comparison");
  });

  it("keeps the instruction anchor set when a blank instruction cannot re-seed the goal", () => {
    const updated = recordTaskInstruction(seed(), { text: "   ", messageId: "message-2", now: 200 });

    expect(updated.goal).toBe(seed().goal);
    expect(updated.instructionGoal).toBe(seed().goal);
    expect(updated.plan).toEqual(seed().plan);
    expect(updated.instructionAction).toBe("Prepare a weekly competitor brief");
  });

  it("re-seeds the harness plan with the goal it was derived from", () => {
    const updated = recordTaskInstruction(seed(), {
      text: "Add a pricing comparison",
      messageId: "message-2",
      now: 200,
    });

    expect(updated.plan).toEqual([{ step: "Add a pricing comparison", status: "active" }]);
    expect(updated.instructionStep).toBe("Add a pricing comparison");
  });

  it("keeps a plan the bot curated across a later instruction", () => {
    const curated = seed();
    curated.plan = [
      { step: "Collect launch notes", status: "done" },
      { step: "Draft the brief", status: "active" },
    ];
    // The route drops the anchor when the bot sends a plan of its own.
    delete curated.instructionStep;
    const updated = recordTaskInstruction(curated, {
      text: "Add a pricing comparison",
      messageId: "message-2",
      now: 200,
    });

    expect(updated.plan).toEqual(curated.plan);
    expect(updated.instructionStep).toBeUndefined();
  });

  it("mirrors the seeded step on a goal the harness cannot re-seed", () => {
    const curated = { ...seed(), goal: "Ship the Q3 competitor programme" };
    delete curated.instructionGoal;
    const updated = recordTaskInstruction(curated, {
      text: "What is the status?",
      messageId: "message-2",
      now: 200,
    });

    expect(updated.goal).toBe("Ship the Q3 competitor programme");
    expect(updated.plan).toEqual([{ step: "Ship the Q3 competitor programme", status: "active" }]);
    expect(updated.instructionStep).toBe("Ship the Q3 competitor programme");
  });

  it("anchors a plan it regenerates from empty", () => {
    const cleared = { ...seed(), plan: [] };
    delete cleared.instructionStep;
    const updated = recordTaskInstruction(cleared, {
      text: "Add a pricing comparison",
      messageId: "message-2",
      now: 200,
    });

    expect(updated.plan).toEqual([{ step: "Add a pricing comparison", status: "active" }]);
    expect(updated.instructionStep).toBe("Add a pricing comparison");
  });

  it("keeps a seed step that has already been worked", () => {
    const worked = { ...seed(), plan: [{ step: "Prepare a weekly competitor brief", status: "done" as const }] };
    const updated = recordTaskInstruction(worked, {
      text: "Add a pricing comparison",
      messageId: "message-2",
      now: 200,
    });

    expect(updated.plan).toEqual([{ step: "Prepare a weekly competitor brief", status: "done" }]);
  });

  it("deduplicates evidence by kind and durable reference", () => {
    const once = recordTaskEvidence(seed(), {
      kind: "tool",
      ref: "tool-message-1",
      note: "read_file",
      now: 200,
      lastEventId: "event-1",
    });
    const twice = recordTaskEvidence(once, {
      kind: "tool",
      ref: "tool-message-1",
      note: "read_file",
      now: 300,
      lastEventId: "event-2",
    });

    expect(twice.evidence.filter((item) => item.ref === "tool-message-1")).toHaveLength(1);
    expect(twice.lastEventId).toBe("event-2");
  });

  it("adds and clears typed blockers", () => {
    const blocked = recordTaskBlocker(seed(), {
      kind: "approval",
      note: "Publish the reply",
      now: 200,
      lastEventId: "event-1",
    });
    const cleared = clearTaskBlockers(blocked, {
      kind: "approval",
      now: 300,
      lastEventId: "event-2",
    });

    expect(blocked.blockers).toEqual([{ kind: "approval", note: "Publish the reply" }]);
    expect(cleared.blockers).toEqual([]);
  });

  it("records settled instructions and failed turns without copying replies", () => {
    const waiting = recordTaskBlocker(seed(), {
      kind: "approval",
      note: "Publish the report",
      now: 200,
    });
    const completed = recordTaskCompletion(waiting, {
      ok: true,
      reply: "Draft complete with five cited sources.",
      messageId: "message-3",
      now: 300,
      lastEventId: "event-3",
      turnsAtWrite: 1,
    });
    const failed = recordTaskCompletion(completed, {
      ok: false,
      reply: "",
      now: 400,
      lastEventId: "event-4",
      turnsAtWrite: 2,
    });

    expect(completed.completed).toEqual([]);
    expect(completed.evidence.at(-1)?.ref).toBe("message-3");
    expect(completed.blockers).toEqual([]);
    expect(completed.nextAction).toBe("");
    expect(failed.completed).toEqual([]);
    expect(failed.nextAction).toBe("");
    expect(failed.blockers).toContainEqual({ kind: "engine", note: expect.any(String) });

    const failedAlone = recordTaskCompletion(seed(), {
      ok: false,
      reply: "",
      now: 250,
    });
    expect(failedAlone.nextAction).toBe("Prepare a weekly competitor brief");
    expect(failedAlone.completed).toEqual([]);
  });

  it("drops a failed turn's engine blocker when the next instruction starts", () => {
    const failed = recordTaskBlocker(
      recordTaskCompletion(seed(), { ok: false, reply: "", now: 200 }),
      { kind: "login", note: "Sign in to the engine", now: 210 },
    );
    const next = recordTaskInstruction(failed, { text: "Try again", messageId: "message-2", now: 300 });

    expect(failed.blockers.map((item) => item.kind)).toEqual(["engine", "login"]);
    expect(next.blockers).toEqual([{ kind: "login", note: "Sign in to the engine" }]);
  });

  it("settles an ok turn that replied with nothing", () => {
    const settled = recordTaskCompletion(seed(), { ok: true, reply: "   ", now: 300 });

    expect(settled.nextAction).toBe("");
    expect(settled.completed).toEqual([]);
    expect(isCompletedTaskRecord(settled)).toBe(true);
  });

  it("clears nextAction when a turn completes so reopen cannot redo finished work", () => {
    const donePlan = {
      ...seed(),
      plan: [
        { step: "Research launches", status: "done" as const },
        { step: "Write the report", status: "done" as const },
        { step: "Verify citations", status: "done" as const },
        { step: "Publish the brief", status: "done" as const },
      ],
      nextAction: "Prepare a weekly competitor brief",
    };
    const completed = recordTaskCompletion(donePlan, {
      ok: true,
      reply: "Published the brief with four cited sources.",
      now: 400,
      turnsAtWrite: 4,
    });

    expect(completed.flushReason).toBe("turn-end");
    expect(completed.nextAction).toBe("");
    expect(completed.completed).toEqual([]);
  });

  it("does not keep completed work as nextAction after a successful turn", () => {
    const withDoneStep = {
      ...seed(),
      plan: [
        { step: "Prepare a weekly competitor brief", status: "done" as const },
        { step: "Add a pricing comparison", status: "pending" as const },
      ],
      nextAction: "Prepare a weekly competitor brief",
    };
    const advanced = recordTaskCompletion(withDoneStep, {
      ok: true,
      reply: "Draft complete with five cited sources.",
      now: 300,
    });
    // Successful settle clears nextAction (quiet strip); fold runs after and is a no-op.
    expect(advanced.nextAction).toBe("");
    expect(advanced.completed).toEqual([]);

    const echoed = recordTaskCompletion(seed(), {
      ok: true,
      reply: "Prepare a weekly competitor brief",
      now: 300,
    });
    expect(echoed.nextAction).toBe("");
    expect(echoed.completed).toEqual([]);
  });

  it("foldCompletedNextAction skips plan steps already finished", () => {
    const packet = {
      ...seed(),
      plan: [
        { step: "A", status: "done" as const },
        { step: "B", status: "pending" as const },
        { step: "C", status: "pending" as const },
      ],
      completed: [{ note: "B", at: 100 }],
      nextAction: "A",
    };
    const folded = foldCompletedNextAction(packet);
    expect(folded.nextAction).toBe("C");
  });

  it("does not let an earlier completion settle a repeat of the same request", () => {
    const first = recordTaskCompletion(seed(), {
      ok: true,
      reply: "Prepared the brief with five cited sources.",
      messageId: "message-2",
      now: 200,
    });
    expect(isCompletedTaskRecord(first)).toBe(true);

    const again = recordTaskInstruction(first, {
      text: "Prepare a weekly competitor brief",
      messageId: "message-3",
      now: 300,
    });
    const closed = stampTaskResumePacket(again, "shutdown", { now: 400 });

    expect(closed.goal).toBe("Prepare a weekly competitor brief");
    expect(closed.instructionGoal).toBe("Prepare a weekly competitor brief");
    expect(isCompletedTaskRecord(closed)).toBe(false);
    expect(hasUnfinishedTaskWork(closed)).toBe(true);
    expect(shouldDismissCompletedReopen(closed)).toBe(false);
  });

  it("does not let a retained all-done plan settle work requested after it", () => {
    const finished = recordTaskCompletion({
      ...seed(),
      plan: [{ step: "Prepare a weekly competitor brief", status: "done" as const }],
    }, { ok: true, reply: "Published the brief.", now: 200 });
    const again = recordTaskInstruction(finished, {
      text: "Add a pricing comparison",
      messageId: "message-3",
      now: 300,
    });
    const closed = stampTaskResumePacket(again, "shutdown", { now: 400 });

    expect(isPlanFinished(closed)).toBe(true);
    expect(isCompletedTaskRecord(closed)).toBe(false);
    expect(hasUnfinishedTaskWork(closed)).toBe(true);
  });

  it("settles again once the newest instruction completes", () => {
    const again = recordTaskInstruction(
      recordTaskCompletion(seed(), { ok: true, reply: "Prepared the brief.", now: 200 }),
      { text: "Prepare a weekly competitor brief", messageId: "message-3", now: 300 },
    );
    const settled = recordTaskCompletion(again, { ok: true, reply: "Prepared it again.", now: 400 });

    expect(isCompletedTaskRecord(settled)).toBe(true);
    expect(hasUnfinishedTaskWork(settled)).toBe(false);
  });

  it("keeps a next action the bot set during the turn when that turn completes", () => {
    const pending = { ...seed(), nextAction: "Add a pricing comparison" };
    const settled = recordTaskCompletion(pending, {
      ok: true,
      reply: "Drafted the brief; pricing is next.",
      messageId: "message-2",
      now: 300,
    });

    expect(settled.nextAction).toBe("Add a pricing comparison");
    expect(isCompletedTaskRecord(settled)).toBe(false);
    expect(hasUnfinishedTaskWork(settled)).toBe(true);
  });

  it("settles quiet when a turn completes with no next action set", () => {
    const settled = recordTaskCompletion(seed(), {
      ok: true,
      reply: "Drafted the brief.",
      messageId: "message-2",
      now: 300,
    });

    expect(settled.nextAction).toBe("");
    expect(isCompletedTaskRecord(settled)).toBe(true);
    expect(hasUnfinishedTaskWork(settled)).toBe(false);
  });

  it("keeps a bot-set next action across a later instruction", () => {
    const kept = recordTaskCompletion({ ...seed(), nextAction: "Add a pricing comparison" }, {
      ok: true,
      reply: "Drafted the brief; pricing is next.",
      now: 300,
    });
    const later = recordTaskInstruction(kept, {
      text: "Draft the intro",
      messageId: "message-3",
      now: 400,
    });
    const settled = recordTaskCompletion(later, { ok: true, reply: "Drafted the intro.", now: 500 });

    expect(settled.nextAction).toBe("Add a pricing comparison");
    expect(isCompletedTaskRecord(settled)).toBe(false);
    expect(hasUnfinishedTaskWork(settled)).toBe(true);
  });

  it("preserves a bot next action when a new instruction arrives", () => {
    const botProgress = { ...seed(), nextAction: "Verify the pricing table", updatedBy: "bot" as const };
    const updated = recordTaskInstruction(botProgress, {
      text: "Draft the introduction",
      messageId: "message-2",
      now: 200,
    });

    expect(updated.nextAction).toBe("Verify the pricing table");
    expect(updated.instructionAction).toBe(seed().instructionAction);
  });

  it("keeps a bot next action from an earlier instruction when a redirect settles", () => {
    const set = botSets(seed(), "Run the full export");
    const redirected = recordTaskInstruction(set, {
      text: "Skip the export, just send the draft",
      messageId: "message-2",
      now: 200,
    });
    const settled = recordTaskCompletion(redirected, { ok: true, reply: "Sent the draft.", now: 300 });

    expect(redirected.nextAction).toBe("Run the full export");
    expect(settled.nextAction).toBe("Run the full export");
    expect(isCompletedTaskRecord(settled)).toBe(true);
    expect(recordTaskInstruction(settled, { text: "Now archive it", messageId: "message-3", now: 400 }).nextAction)
      .toBe("Run the full export");
  });

  it("keeps a bot next action when a document follows a settled side question", () => {
    const set = botSets(seed(), "Verify the pending worker reports");
    const asked = recordTaskInstruction(set, {
      text: "Can I show you another bot's memory?",
      messageId: "message-2",
      now: 200,
    });
    const settled = recordTaskCompletion(asked, { ok: true, reply: "Yes, send it.", now: 300 });
    const pasted = recordTaskInstruction(settled, {
      text: `여러 법률 사건과 사업 업무를\n${"Document body\n".repeat(600)}`,
      messageId: "message-3",
      now: 400,
    });

    expect(pasted.nextAction).toBe("Verify the pending worker reports");
  });

  it("treats a carried-over bot next action as finished after a side question settles", () => {
    const set = botSets(seed(), "Verify the pending worker reports");
    const asked = recordTaskInstruction(set, {
      text: "Can I show you another bot's memory?",
      messageId: "message-2",
      now: 200,
    });
    const settled = recordTaskCompletion(asked, { ok: true, reply: "Yes, send it.", now: 300 });
    const closed = stampTaskResumePacket(settled, "shutdown", { now: 400 });

    expect(settled.nextAction).toBe("Verify the pending worker reports");
    expect(isCompletedTaskRecord(settled)).toBe(true);
    expect(hasUnfinishedTaskWork(settled)).toBe(false);
    expect(isCompletedTaskRecord(closed)).toBe(true);
    expect(hasUnfinishedTaskWork(closed)).toBe(false);
    expect(isRecoveringPacket(closed)).toBe(false);
  });

  it("keeps an action set during the current instruction unfinished after that turn settles", () => {
    const settled = recordTaskCompletion(botSets(seed(), "Add a pricing comparison"), {
      ok: true,
      reply: "Drafted the brief; pricing is next.",
      now: 300,
    });

    expect(settled.nextAction).toBe("Add a pricing comparison");
    expect(settled.nextActionInstructionId).toBe(settled.instructionId);
    expect(isCompletedTaskRecord(settled)).toBe(false);
    expect(hasUnfinishedTaskWork(settled)).toBe(true);
  });

  it("blanks only an unstamped next action on a record without an anchor", () => {
    const legacy = { ...seed(), nextAction: "Run legacy smoke tests" };
    delete legacy.instructionAction;
    const settle = (packet: TaskResumePacket) => recordTaskCompletion(packet, { ok: true, reply: "Done.", now: 300 });

    expect(settle(legacy).nextAction).toBe("");
    expect(settle(botSets(legacy, "Sign the installers")).nextAction).toBe("Sign the installers");
  });

  it("keeps a bot next action re-set during the redirect", () => {
    const redirected = recordTaskInstruction(botSets(seed(), "Run the full export"), {
      text: "Skip the export, just send the draft",
      messageId: "message-2",
      now: 200,
    });
    const settled = recordTaskCompletion(botSets(redirected, "Confirm the draft arrived"), {
      ok: true,
      reply: "Sent the draft.",
      now: 300,
    });

    expect(settled.nextAction).toBe("Confirm the draft arrived");
  });

  it("keeps a bot next action when its own instruction settles", () => {
    const settled = recordTaskCompletion(botSets(seed(), "Run the full export"), {
      ok: true,
      reply: "Drafted it; export is next.",
      now: 300,
    });

    expect(settled.nextAction).toBe("Run the full export");
  });

  it("keeps an unstamped bot next action across a settled redirect", () => {
    const redirected = recordTaskInstruction({ ...seed(), nextAction: "Run the full export" }, {
      text: "Skip the export, just send the draft",
      messageId: "message-2",
      now: 200,
    });
    const settled = recordTaskCompletion(redirected, { ok: true, reply: "Sent the draft.", now: 300 });

    expect(settled.nextAction).toBe("Run the full export");
  });

  it("keeps an earlier bot next action when the redirect is stopped or fails", () => {
    const redirected = recordTaskInstruction(botSets(seed(), "Run the full export"), {
      text: "Skip the export, just send the draft",
      messageId: "message-2",
      now: 200,
    });
    const stopped = recordTaskCompletion(redirected, { ok: true, reply: "", now: 300, interrupted: true });
    const failed = recordTaskCompletion(redirected, { ok: false, reply: "", now: 300 });

    expect(stopped.nextAction).toBe("Run the full export");
    expect(failed.nextAction).toBe("Run the full export");
  });

  it("stamps engine switches and stops without changing task content", () => {
    const packet = seed();
    const switched = stampTaskResumePacket(packet, "engine-switch", { now: 200 });
    const stopped = stampTaskResumePacket(switched, "stop", { now: 300 });
    const lateEvidence = recordTaskEvidence(stopped, {
      kind: "tool",
      ref: "tool-message-2",
      now: 350,
    });
    const lateBlocker = recordTaskBlocker(lateEvidence, {
      kind: "approval",
      note: "Late approval",
      now: 360,
    });
    const cleared = clearTaskBlockers(lateBlocker, { kind: "approval", now: 370 });
    const settled = recordTaskCompletion(cleared, { ok: false, reply: "", now: 400 });

    expect(switched).toMatchObject({ goal: packet.goal, flushReason: "engine-switch", updatedAt: 200 });
    expect(stopped).toMatchObject({ goal: packet.goal, flushReason: "stop", updatedAt: 300 });
    expect(lateEvidence.flushReason).toBe("stop");
    expect(lateBlocker.flushReason).toBe("stop");
    expect(cleared.flushReason).toBe("stop");
    expect(settled).toMatchObject({ flushReason: "stop", blockers: [] });
  });

  it("keeps a user-stop recovery reason when the adapter settles the stopped turn as ok", () => {
    const stopped = stampTaskResumePacket(seed(), "stop", { now: 300 });
    const settled = recordTaskCompletion(stopped, {
      ok: true,
      reply: "partial draft before stop",
      now: 400,
      interrupted: true,
    });

    expect(settled.flushReason).toBe("stop");
    expect(settled.completed).toEqual([]);
    expect(settled.nextAction).toBe("Prepare a weekly competitor brief");
    expect(settled.blockers).toEqual([]);
  });
});
