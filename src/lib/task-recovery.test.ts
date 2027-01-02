import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  isRecoveringPacket,
  packetAfterInterruption,
  shutdownStampsForClose,
} from "../../server/task-recovery-flush.ts";
import {
  recordTaskCompletion,
  recordTaskInstruction,
  seedTaskResumePacket,
  stampTaskResumePacket,
} from "../../server/task-state-fold.ts";
import type { TaskResumePacket } from "../../server/task-state.ts";
import {
  hasUnfinishedTaskWork,
  isCompletedTaskRecord,
  isTaskRecoveryVisible,
  roomRecoveryBusy,
  roomRecoveryPacket,
  shouldDismissCompletedReopen,
} from "./task-recovery";

const packet = (flushReason: string, updatedAt = 100) => ({ flushReason, threadId: "t1", updatedAt });

const closed = (saved: TaskResumePacket, busy: boolean) => {
  const [stamp] = shutdownStampsForClose({
    bots: [{ id: "bot-1", busy, threadId: "thread-1" }],
    groups: [],
    packetFor: () => saved,
  });
  return packetAfterInterruption(saved, stamp!.reason, { now: 400, turnsAtWrite: 1 })!;
};
const first = seedTaskResumePacket({ botId: "bot-1", threadId: "thread-1", text: "List the two dates.", messageId: "message-1", now: 100, turnsAtWrite: 0 });
const answered = recordTaskCompletion(first, { ok: true, reply: "hello", now: 200 });
const asked = recordTaskInstruction(answered, { text: "Compare the two dates.", messageId: "message-2", now: 300 });

describe("task recovery banner eligibility", () => {
  it("shows only when a packet exists, the bot is idle, and flushReason is crash or stop", () => {
    expect(isTaskRecoveryVisible(packet("crash"), false)).toBe(true);
    expect(isTaskRecoveryVisible(packet("shutdown"), false)).toBe(false);
    expect(isTaskRecoveryVisible(packet("stop"), false)).toBe(true);
  });

  it("shows Resume for a reply cut off by a restart", () => {
    const cutOff = {
      flushReason: "shutdown",
      instructionId: "message-2",
      settledInstructionId: "message-1",
      goal: "Compare the two dates.",
      nextAction: "Compare the two dates.",
      blockers: [],
      completed: [],
      plan: [{ status: "active" }],
      updatedAt: 400,
    };
    expect(isTaskRecoveryVisible(cutOff, false)).toBe(true);
  });

  it("shows Resume for a cut-off reply saved by a busy close", () => {
    const cut = closed(asked, true);
    expect(cut.flushReason).toBe("shutdown");
    expect(isRecoveringPacket(cut)).toBe(true);
    expect(isTaskRecoveryVisible(cut, false)).toBe(true);
  });

  it("shows Resume for a request cut off after an earlier failed turn", () => {
    const failed = recordTaskCompletion(asked, { ok: false, reply: "", now: 350 });
    const next = recordTaskInstruction(failed, { text: "Try the dates again.", messageId: "message-3", now: 360 });
    expect(isTaskRecoveryVisible(closed(next, true), false)).toBe(true);
  });

  it("keeps settled, failed, busy and dismissed restart records quiet", () => {
    const cut = closed(asked, true);
    expect(isTaskRecoveryVisible(cut, true)).toBe(false);
    expect(isTaskRecoveryVisible(cut, false, { updatedAt: cut.updatedAt, flushReason: "shutdown" })).toBe(false);

    expect(isTaskRecoveryVisible(closed(answered, false), false)).toBe(false);

    const second = recordTaskCompletion(asked, { ok: true, reply: "done", now: 350 });
    const botNext = stampTaskResumePacket(
      { ...second, nextAction: "Run the tests", nextActionInstructionId: second.instructionId, updatedBy: "bot" },
      "shutdown",
      { now: 400 },
    );
    expect(isRecoveringPacket(botNext)).toBe(true);
    expect(isTaskRecoveryVisible(botNext, false)).toBe(false);

    const failed = closed(recordTaskCompletion(asked, { ok: false, reply: "", now: 350 }), false);
    expect(failed.flushReason).toBe("shutdown");
    expect(failed.instructionId).not.toBe(failed.settledInstructionId);
    expect(isTaskRecoveryVisible(failed, false)).toBe(false);
  });

  it("shows the quiet strip after a stop flush once the bot is idle", () => {
    const stopped = packet("stop");
    expect(isTaskRecoveryVisible(stopped, true)).toBe(false);
    expect(isTaskRecoveryVisible(stopped, false)).toBe(true);
  });

  it("hides a crash packet once dismissed for that packet", () => {
    const crashed = packet("crash", 200);
    expect(isTaskRecoveryVisible(crashed, false)).toBe(true);
    expect(isTaskRecoveryVisible(crashed, false, { updatedAt: 200, flushReason: "crash" })).toBe(false);
    expect(isTaskRecoveryVisible(crashed, false, { updatedAt: 199, flushReason: "crash" })).toBe(true);
    expect(isTaskRecoveryVisible(packet("stop", 300), false, { updatedAt: 200, flushReason: "crash" })).toBe(true);
  });

  it("posts the packet version with dismiss so a late request cannot wipe a newer Stop", () => {
    const store = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../state/store.tsx"), "utf8");
    expect(store).toMatch(
      /dismissTaskRecovery[\s\S]*JSON\.stringify\(\{\s*updatedAt:\s*action\.updatedAt,\s*flushReason:\s*action\.flushReason/,
    );
  });

  it("does not widen the live strip to turn-end, progress, engine-switch, or approval", () => {
    for (const reason of ["turn-end", "progress", "approval", "engine-switch", "pre-compaction"]) {
      expect(isTaskRecoveryVisible(packet(reason), false)).toBe(false);
    }
    expect(isTaskRecoveryVisible(undefined, false)).toBe(false);
    expect(isTaskRecoveryVisible(packet("crash"), true)).toBe(false);
    expect(isTaskRecoveryVisible(packet("stop"), true)).toBe(false);
    expect(isTaskRecoveryVisible(packet("shutdown"), true)).toBe(false);
  });

  it("shows a room strip after Stop once the channel is idle, without widening eligibility", () => {
    const stopped = { threadId: "room-1", taskState: packet("stop") };
    const room = {
      threadId: "room-1",
      busyBotId: null as string | null,
      working: false,
      tasks: [stopped, { threadId: "older", taskState: packet("crash") }],
    };
    const visible = roomRecoveryPacket(room);
    expect(visible).toEqual(packet("stop"));
    expect(isTaskRecoveryVisible(visible, roomRecoveryBusy(room, false))).toBe(true);

    expect(isTaskRecoveryVisible(visible, roomRecoveryBusy({ ...room, busyBotId: "speaker" }, false))).toBe(false);
    expect(isTaskRecoveryVisible(visible, roomRecoveryBusy(room, true))).toBe(false);
    expect(isTaskRecoveryVisible(roomRecoveryPacket({
      threadId: "room-1",
      taskState: packet("turn-end"),
      tasks: [{ threadId: "room-1", taskState: packet("turn-end") }],
    }), false)).toBe(false);
    expect(roomRecoveryPacket({ threadId: "dm-1", taskState: packet("crash") })).toEqual(packet("crash"));
    expect(roomRecoveryPacket({
      threadId: "room-2",
      taskState: packet("stop"),
      tasks: [{ threadId: "room-2" }],
    })).toBeUndefined();
  });

  it("offers no Resume in a team room, which the server never continues", () => {
    for (const reason of ["shutdown", "stop", "crash"] as const) {
      const record = { ...packet(reason), instructionId: "i2", settledInstructionId: "i1" };
      expect(roomRecoveryPacket({ threadId: "room-3", hosted: { roomId: "r" }, taskState: record })).toBeUndefined();
      expect(roomRecoveryPacket({
        threadId: "room-3",
        hosted: { roomId: "r" },
        tasks: [{ threadId: "room-3", taskState: record }],
      })).toBeUndefined();
    }
  });

  it("treats a finished conversation as completed, not pending Resume", () => {
    const finished = {
      v: 1 as const,
      flushReason: "shutdown",
      goal: "Publish the brief",
      nextAction: "Publish the brief",
      completed: [
        { note: "Research", at: 1 },
        { note: "Draft", at: 2 },
        { note: "Citations", at: 3 },
        { note: "Published the brief", at: 4 },
      ],
      plan: [
        { status: "done" },
        { status: "done" },
        { status: "done" },
        { status: "done" },
      ],
      blockers: [],
      updatedAt: 200,
    };
    expect(isCompletedTaskRecord(finished)).toBe(true);
    expect(shouldDismissCompletedReopen(finished)).toBe(true);
    expect(isTaskRecoveryVisible(finished, false)).toBe(false);

    const saved = { ...finished, nextAction: "" };
    expect(isCompletedTaskRecord(saved)).toBe(true);
    expect(shouldDismissCompletedReopen(saved)).toBe(false);
    expect(isTaskRecoveryVisible(saved, false)).toBe(false);

    expect(isCompletedTaskRecord(packet("stop"))).toBe(false);
    expect(isCompletedTaskRecord(packet("crash"))).toBe(false);
    expect(shouldDismissCompletedReopen({ ...finished, v: 2 })).toBe(false);
  });

  it("treats a carried-over next action as finished, same as the server", () => {
    const carried = {
      flushReason: "shutdown",
      instructionId: "message-2",
      settledInstructionId: "message-2",
      nextActionInstructionId: "message-1",
      nextAction: "Verify the pending worker reports",
      goal: "Prepare a weekly competitor brief",
      blockers: [],
      completed: [],
      plan: [{ status: "active" }],
    };
    expect(isCompletedTaskRecord(carried)).toBe(true);
    expect(hasUnfinishedTaskWork(carried)).toBe(false);
  });
});
