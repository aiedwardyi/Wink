import type { TaskResumePacket } from "./task-state.ts";

interface StampInput {
  now: number;
  lastEventId?: string;
  turnsAtWrite?: number;
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0]!.trim();
}

function recoveryReason(packet: TaskResumePacket): TaskResumePacket["flushReason"] | null {
  return ["crash", "stop", "shutdown"].includes(packet.flushReason) ? packet.flushReason : null;
}

function stamped(
  packet: TaskResumePacket,
  reason: TaskResumePacket["flushReason"],
  input: StampInput,
): TaskResumePacket {
  const next = structuredClone(packet);
  next.updatedAt = input.now;
  next.updatedBy = "harness";
  next.flushReason = reason;
  if (input.lastEventId) next.lastEventId = input.lastEventId;
  if (input.turnsAtWrite !== undefined) next.turnsAtWrite = input.turnsAtWrite;
  return next;
}

export function seedTaskResumePacket(input: {
  botId: string;
  threadId: string;
  text: string;
  messageId: string;
  now: number;
  turnsAtWrite: number;
}): TaskResumePacket {
  const goal = input.text.trim();
  const nextAction = firstLine(goal);
  return {
    v: 1,
    threadId: input.threadId,
    botId: input.botId,
    goal,
    instructionId: input.messageId,
    plan: [{ step: nextAction, status: "active" }],
    completed: [],
    evidence: [{ kind: "message", ref: input.messageId, note: "Task instruction" }],
    artifacts: [],
    blockers: [],
    nextAction,
    instructionAction: nextAction,
    instructionGoal: goal,
    instructionStep: nextAction,
    updatedAt: input.now,
    updatedBy: "harness",
    flushReason: "progress",
    turnsAtWrite: input.turnsAtWrite,
  };
}

export function recordTaskInstruction(
  packet: TaskResumePacket,
  input: { text: string; messageId: string } & StampInput,
): TaskResumePacket {
  const next = stamped(packet, "progress", input);
  next.instructionId = input.messageId;
  // The engine blocker marks the failed instruction; kept, it hides Resume for this one. A new message answers an input blocker.
  next.blockers = next.blockers.filter((item) => item.kind !== "engine" && (item.kind !== "input" || item.cardId));
  const action = firstLine(input.text);
  // An empty instruction keeps the prior anchor on purpose: clearing it falls through to the always-blank path.
  if (action && (!next.nextAction || (next.instructionAction && next.nextAction === next.instructionAction))) {
    next.nextAction = action;
    next.instructionAction = action;
  }
  // Only the harness's own seed follows the newest instruction. A missing anchor
  // means the bot claimed the field (or the record predates the anchor), so it
  // stays put: re-seeding is the direction that destroys work.
  const goal = input.text.trim();
  if (goal && next.instructionGoal && next.goal === next.instructionGoal) {
    next.goal = goal;
    next.instructionGoal = goal;
  }
  // The seeded step is the harness's placeholder for the goal, not progress, so
  // it mirrors whatever the goal now reads: re-seeded above, or the bot's own.
  // Anything the bot added, rewrote or worked is progress and survives untouched.
  // Every step generated here carries its anchor, or the next one cannot replace it.
  const seedStep = Boolean(next.instructionStep)
    && next.plan.length === 1
    && next.plan[0]!.status === "active"
    && next.plan[0]!.step === next.instructionStep;
  if (action && (seedStep || !next.plan.length)) {
    const step = firstLine(next.goal);
    next.plan = [{ step, status: "active" }];
    next.instructionStep = step;
  }
  if (!next.evidence.some((item) => item.kind === "message" && item.ref === input.messageId)) {
    next.evidence.push({ kind: "message", ref: input.messageId, note: "Task instruction" });
  }
  return next;
}

export function recordTaskEvidence(
  packet: TaskResumePacket,
  input: {
    kind: TaskResumePacket["evidence"][number]["kind"];
    ref: string;
    note?: string;
  } & StampInput,
): TaskResumePacket {
  const next = stamped(packet, recoveryReason(packet) ?? "progress", input);
  if (!next.evidence.some((item) => item.kind === input.kind && item.ref === input.ref)) {
    const evidence: TaskResumePacket["evidence"][number] = { kind: input.kind, ref: input.ref };
    if (input.note?.trim()) evidence.note = input.note.trim();
    next.evidence.push(evidence);
  }
  return next;
}

export function recordTaskBlocker(
  packet: TaskResumePacket,
  input: {
    kind: TaskResumePacket["blockers"][number]["kind"];
    note: string;
    request?: true;
    cardId?: string;
  } & StampInput,
): TaskResumePacket {
  const next = stamped(packet, recoveryReason(packet) ?? "approval", input);
  const note = input.note.trim();
  if (note && !next.blockers.some((item) => item.kind === input.kind && item.note === note && item.cardId === input.cardId)) {
    const blocker: TaskResumePacket["blockers"][number] = { kind: input.kind, note };
    if (input.request) blocker.request = true;
    if (input.cardId) blocker.cardId = input.cardId;
    next.blockers.push(blocker);
  }
  return next;
}

export function clearTaskBlockers(
  packet: TaskResumePacket,
  input: { kind: TaskResumePacket["blockers"][number]["kind"]; request?: true; cardId?: string } & StampInput,
): TaskResumePacket {
  const next = stamped(packet, recoveryReason(packet) ?? "approval", input);
  next.blockers = next.blockers.filter((item) =>
    item.kind !== input.kind || item.cardId !== input.cardId || (input.request && !item.request),
  );
  return next;
}

export function recordTaskCompletion(
  packet: TaskResumePacket,
  input: {
    ok: boolean;
    reply: string;
    messageId?: string;
    /** User Stop (or an equivalent interrupt) — keep crash/stop/shutdown even
     * when the adapter reports the torn-down turn as ok. A later Resume turn
     * must omit this so a real completion can settle as turn-end. */
    interrupted?: boolean;
  } & StampInput,
): TaskResumePacket {
  const recovery = recoveryReason(packet);
  const keepRecovery = input.interrupted ? recovery ?? "stop" : !input.ok ? recovery : null;
  const next = stamped(packet, keepRecovery ?? "turn-end", input);
  if (input.ok && !input.interrupted) {
    next.settledInstructionId = next.instructionId;
    // Blank only the instruction's own line (or an unstamped record from before the
    // field existed); a next action the bot set stays until the bot changes it.
    // foldCompletedNextAction can still advance the action.
    const anchorless = !next.instructionAction && !next.nextActionInstructionId;
    if (anchorless || next.nextAction === next.instructionAction) next.nextAction = "";
  }
  if (input.messageId && !next.evidence.some((item) => item.ref === input.messageId)) {
    next.evidence.push({ kind: "message", ref: input.messageId, note: "Settled reply" });
  }
  next.blockers = next.blockers.filter(
    (item) => !item.request && item.kind !== "approval" && item.kind !== "engine",
  );
  if (!input.ok && !keepRecovery) {
    next.blockers.push({ kind: "engine", note: "The last turn ended before completing." });
  }
  if (input.ok && !input.interrupted) foldCompletedNextAction(next);
  return next;
}

/** After verified completion, do not leave that same work as the next action. */
export function foldCompletedNextAction(packet: TaskResumePacket): TaskResumePacket {
  const action = firstLine(packet.nextAction);
  const done = packet.plan.filter((item) => item.status === "done").map((item) => firstLine(item.step));
  const completed = packet.completed.map((item) => firstLine(item.note));
  if (!action || (!done.includes(action) && !completed.includes(action))) return packet;
  const finished = new Set([...done, ...completed]);
  const pending = packet.plan.find(
    (item) => item.status === "pending" && !finished.has(firstLine(item.step)),
  );
  const active = packet.plan.find(
    (item) =>
      item.status === "active" &&
      firstLine(item.step) !== action &&
      !finished.has(firstLine(item.step)),
  );
  packet.nextAction = firstLine(pending?.step ?? active?.step ?? "Continue from the conversation");
  return packet;
}

export function stampTaskResumePacket(
  packet: TaskResumePacket,
  reason: TaskResumePacket["flushReason"],
  input: StampInput,
): TaskResumePacket {
  return stamped(packet, reason, input);
}
