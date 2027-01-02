import { ChildProcess } from "node:child_process";
import { Server } from "node:net";
import { afterEach, expect, it, vi } from "vitest";

import { waitForExit } from "./cleanup.ts";
import * as harness from "./harness-auth.ts";
import { boot } from "./start-recovery.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("starts recovery on a port the system picked", async () => {
  const listen = vi.spyOn(Server.prototype, "listen");
  const address = vi.spyOn(Server.prototype, "address");
  const spawn = vi.spyOn(harness, "spawnHarness").mockImplementation(() => { throw new Error("before launch"); });
  await expect(boot()).rejects.toThrow("before launch");
  expect(listen.mock.calls[0]?.[0]).toBe(0);
  const port = Number(spawn.mock.calls[0][2].env?.OMB_PORT);
  expect(port).toBeGreaterThan(0);
  expect(address).toHaveReturnedWith(expect.objectContaining({ port }));
});

it("keeps the server home until the child leaves, even after the kill deadline", async () => {
  vi.useFakeTimers();
  const child = new ChildProcess();
  vi.spyOn(child, "kill").mockReturnValue(true);
  const order: string[] = [];
  const stopped = waitForExit(child).then(() => order.push("remove"));
  await vi.runAllTimersAsync();
  expect(child.kill).toHaveBeenCalledWith("SIGKILL");
  order.push("exit");
  child.emit("exit", null, "SIGKILL");
  child.emit("close", null, "SIGKILL");
  await stopped;
  expect(order).toEqual(["exit", "remove"]);
});
