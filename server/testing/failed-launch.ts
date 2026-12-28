import { expect, vi } from "vitest";

import type { ProviderAdapter } from "../contracts.ts";
import * as procs from "../procs.ts";
import type { EventRecorder } from "./events.ts";

export async function expectFailedLaunch(adapter: ProviderAdapter, recorder: EventRecorder) {
  const threadId = "failed-launch";
  const spawn = vi.spyOn(procs, "spawnCli").mockImplementationOnce(() => {
    throw Object.assign(new Error("spawn EINVAL"), { code: "EINVAL" });
  });
  try {
    const { turnId } = await adapter.sendTurn({ threadId, text: "first" });
    expect(adapter.hasSession(threadId)).toBe(false);
    expect(recorder.events.filter((e) => e.type === "runtime.error")).toMatchObject([{ turnId, message: expect.stringContaining("EINVAL") }]);
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toMatchObject([{ turnId, ok: false, stopReason: "spawn_error" }]);
    const next = await adapter.sendTurn({ threadId, text: "second" });
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === next.turnId)).toMatchObject({ ok: true });
  } finally {
    spawn.mockRestore();
  }
}
