import { afterEach, describe, expect, it, vi } from "vitest";

import type { TaskResumePacket } from "./task-state.ts";
import { viewTaskState } from "./task-view.ts";

const record = { threadId: "thread-1", botId: "bot-1" } as TaskResumePacket;
const unreadable = () => {
  throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
};

describe("viewTaskState", () => {
  afterEach(() => vi.restoreAllMocks());

  it("leaves out a record that will not read, logs it once, and shows it again once it reads", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(viewTaskState("thread-1", unreadable)).toBeUndefined();
    expect(viewTaskState("thread-1", unreadable)).toBeUndefined();
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0]?.[0])).toContain("thread-1");
    expect(viewTaskState("thread-1", () => record)).toBe(record);
    expect(viewTaskState("thread-1", () => null)).toBeUndefined();
    expect(viewTaskState("thread-1", unreadable)).toBeUndefined();
    expect(log).toHaveBeenCalledTimes(2);
  });
});
