import { describe, expect, it } from "vitest";

import * as ring from "./routine-ring";

const run = (patch: Partial<Parameters<typeof ring.routineRinging>[0][number]> = {}) => ({
  runOn: "maus" as const,
  status: "running" as const,
  sourceThreadId: "old-task",
  ...patch,
});

describe("routine rings", () => {
  const wake = {
    id: "wake", routineId: "timer", routineName: "Wake", botId: "bot",
    runOn: "maus", scheduledFor: 2, createdAt: 2, startedAt: 3, status: "completed",
    sourceThreadId: "source", manual: false, wakeChat: true,
  } as const;
  const bot = { id: "bot", threadId: "open", tasks: [{ threadId: "source" }] };

  it("opens the unseen reply from the existing bot row, then resumes normal selection", () => {
    expect(ring.unseenWakeChat([wake], bot)?.id).toBe(wake.id);
    expect(ring.unseenWakeChat([wake], { ...bot, threadId: "source" })?.id).toBe(wake.id);
    expect(ring.unseenWakeChat([{ ...wake, status: "running" }], bot)?.id).toBe(wake.id);
    expect(ring.unseenWakeChat([{ ...wake, seenAt: 4 }], bot)).toBeUndefined();
    expect(ring.unseenWakeChat([{ ...wake, status: "queued" }], bot)).toBeUndefined();
    expect(ring.unseenWakeChat([{ ...wake, wakeChat: undefined }], bot)).toBeUndefined();
    expect(ring.unseenWakeChat([wake], { ...bot, tasks: [] })).toBeUndefined();
  });

  it("finds the wake reply instead of a newer reply or hidden text", () => {
    const completed = { ...wake, finishedAt: 6 };
    const text = (id: string, at: number) => ({ id, at, role: "bot" as const, kind: "text" as const, text: id });
    const messages = [text("old", 2), text("reply", 4), { ...text("hidden", 5), summarized: true }, text("later", 7)];
    expect(ring.wakeReplyId(completed, messages)).toBe("reply");
    expect(ring.wakeReplyId({ ...completed, replyMessageId: "older-page" }, messages)).toBe("older-page");
    expect(ring.wakeReplyId({ ...completed, status: "running" }, messages)).toBeUndefined();
  });

  it("rings a run whose chat is an inactive task of the bot", () => {
    const runs = [run()];
    expect(ring.routineRinging(runs, "active-thread")).toBe(false);
    expect(ring.routineRinging(runs, "active-thread", [{ threadId: "old-task" }])).toBe(true);
    expect(ring.anyRoutineRinging(runs, [{ id: "bot", threadId: "active-thread", tasks: [{ threadId: "old-task" }] }])).toBe(true);
  });

  it("does not ring a detached or already seen task", () => {
    const tasks = [{ threadId: "old-task" }];
    expect(ring.routineRinging([run({ threadId: "exec" })], "active-thread", tasks)).toBe(false);
    expect(ring.routineRinging([run({ seenAt: 5 })], "active-thread", tasks)).toBe(false);
    expect(ring.ringingRuns([run()], "active-thread")).toEqual([]);
  });

  it("rings while a run works or waits, not once it finished", () => {
    const tasks = [{ threadId: "old-task" }];
    expect(ring.routineRinging([run({ status: "running" })], "active-thread", tasks)).toBe(true);
    expect(ring.routineRinging([run({ status: "waiting" })], "active-thread", tasks)).toBe(true);
    expect(ring.routineRinging([run({ status: "completed" })], "active-thread", tasks)).toBe(false);
    expect(ring.ringingRuns([run({ status: "completed", sourceThreadId: "active-thread" })], "active-thread")).toEqual([]);
  });

  it("rings a hidden wake only while its card waits on you", () => {
    expect(ring.routineRinging([run({ wake: true })], "old-task")).toBe(false);
    expect(ring.routineRinging([run({ wake: true, status: "waiting" })], "old-task")).toBe(true);
  });

  it("treats app settings and plugins as covering the chat", () => {
    const onScreen = ring.routineChatOnScreen;
    expect(typeof onScreen).toBe("function");
    const view = { workspaceOpen: false, appSettingsOpen: false, pluginsOpen: false };
    expect(onScreen?.(view)).toBe(true);
    expect(onScreen?.({ ...view, appSettingsOpen: true })).toBe(false);
    expect(onScreen?.({ ...view, pluginsOpen: true })).toBe(false);
    expect(onScreen?.({ ...view, workspaceOpen: true })).toBe(false);
  });
});
