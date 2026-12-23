import { chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

import { ensureDirs } from "../config.ts";
import { recordEvents } from "../testing/events.ts";
import { ClaudeDriver } from "./claude.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-claude-cli.ts");

setFlagsFromString("--expose-gc");
// SAFETY: with --expose-gc set, a new context gets V8's gc() as a global function.
const gc = runInNewContext("gc") as () => void;
const heapMb = () => {
  gc();
  gc();
  return process.memoryUsage().heapUsed / 2 ** 20;
};

const TURNS = 12;

it("a chat that starts a new process every turn does not keep the earlier ones in memory", async () => {
  ensureDirs();
  chmodSync(FAKE_CLI, 0o755);
  const instance = await ClaudeDriver.create({
    instanceId: "claude-memory",
    displayName: "Claude",
    environment: {},
    enabled: true,
    config: { cli: FAKE_CLI, permissionMode: "acceptEdits" },
  });
  const recorder = recordEvents(instance.adapter);
  // no resume cursor, as in a group: each turn replaces the process of the one before
  const turn = async (n: number) => {
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-memory", text: `${n} ${"word ".repeat(200_000)}` });
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
  };
  try {
    await turn(0);
    const before = heapMb();
    for (let n = 1; n <= TURNS; n++) await turn(n);
    expect(recorder.events.filter((event) => event.type === "session.started")).toHaveLength(TURNS + 1);
    // a replaced process is let go once its few seconds to exit are over; the turns' texts are 11 MB together
    await vi.waitFor(() => expect(heapMb() - before).toBeLessThan(4), { timeout: 15_000, interval: 500 });
  } finally {
    recorder.stop();
    await instance.dispose();
  }
}, 60_000);
