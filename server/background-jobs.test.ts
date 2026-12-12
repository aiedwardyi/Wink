import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import type { JobLaunch, JobRecord } from "../electron/background-runner.mjs";
import { createBackgroundJobs } from "./background-jobs.ts";
import { ensureDirs } from "./config.ts";
import { warmPool } from "./drivers/warm-pool.ts";
import { createMailboxReceipts } from "./mailbox-receipts.ts";
import { finishNativeJob, nativeJob, NATIVE_TTL, parkNative } from "./native-jobs.ts";
import { Store } from "./store.ts";

const bridgeModule = "../electron/terminal-bridge.mjs";
const { createTerminalBridge } = await import(bridgeModule);
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  vi.restoreAllMocks();
});

const spawn = { op: "terminal_spawn", label: "build", background: true, command: "echo build" };

async function fixture() {
  ensureDirs();
  const store = new Store(() => ({ instanceId: "muse", model: "model" }));
  const bot = store.createBot();
  const scope = { botId: bot.id, threadId: bot.threadId };
  const message = store.appendMessage(scope.threadId, { role: "user", kind: "text", text: "run tests" });
  const wake = vi.fn();
  const job = vi.fn(async (_op: string, _input: JobLaunch): Promise<unknown> => null);
  const bridge = createTerminalBridge({ host: { readBot() {}, sendBot() {} }, workerHost: { job } });
  const access = await bridge.start();
  const jobs = createBackgroundJobs({
    store, receipts: createMailboxReceipts(Promise.resolve([])), bridge: () => access,
    wake, folder: tmpdir, artifact() {}, origin: () => "here",
  });
  cleanup.push(async () => { await jobs.shutdown(); await bridge.close(); store.flushSaves(); });
  const turn = { ...scope, engine: "museAgent", message, grant: "grant", permits: () => true };
  jobs.begin(turn);
  return { jobs, wake, store, scope, turn, job, launch: () => jobs.tool(scope, spawn, turn.grant) };
}

it("keeps the same ID after a lost host acknowledgement and records one exit on the original task", async () => {
  const { jobs, job, scope, wake, store, launch } = await fixture();
  let accepted!: JobRecord;
  job.mockImplementation(async (op, input) => {
    if (op === "jobStart") {
      accepted = { ...input, exit: null, stopped: false };
      throw new Error("lost after acceptance");
    }
    expect(op).toBe("jobRead");
    return { ...accepted, tail: Buffer.from("still here").toString("base64") };
  });
  await expect(launch()).rejects.toThrow("uncertain");
  expect(await launch()).toContain(accepted.id);
  expect(job).toHaveBeenCalledTimes(1);
  expect(await jobs.tool(scope, { op: "terminal_read", sessionId: accepted.id }, "grant")).toContain("still here");
  expect(jobs.context(scope.threadId, true).lines[0]).toContain("running");
  const other = store.createTask(scope.botId)!;
  const done = { ...accepted, exit: 7 };
  await Promise.all([jobs.receive(done), jobs.receive(done)]);
  await jobs.receive(accepted);
  expect(store.messagesFor(scope.threadId).filter(row => row.kind === "note" && row.text?.includes(accepted.id))).toHaveLength(1);
  expect(store.messagesFor(other.threadId)).toHaveLength(0);
  expect(wake).not.toHaveBeenCalled();
  expect(jobs.context(scope.threadId, true).lines).toEqual([]);
});

it("hands an in-flight launch to the next engine without starting a duplicate", async () => {
  const { jobs, scope, turn, job, launch } = await fixture();
  let accept!: (record: JobRecord) => void;
  job.mockReturnValue(new Promise<JobRecord>(resolve => { accept = resolve; }));
  const first = launch();
  await vi.waitFor(() => expect(job).toHaveBeenCalledOnce());
  const input = job.mock.calls[0][1];
  jobs.end(scope.threadId);
  jobs.begin({ ...turn, engine: "codex", grant: "replacement" });
  expect(jobs.context(scope.threadId, true).lines[0]).toContain(input.id);
  const second = jobs.tool(scope, spawn, "replacement");
  accept({ ...input, exit: null, stopped: false });
  expect(await first).toContain(input.id);
  expect(await second).toContain(input.id);
  expect(job).toHaveBeenCalledOnce();
});

it("revokes access on turn end, checks the caller on every operation and rejects read-only execution", async () => {
  const { jobs, job, scope, turn, launch, store } = await fixture();
  job.mockImplementation(async (_, input) => ({ ...input, exit: null, stopped: false }));
  await launch();
  const sessionId = job.mock.calls[0][1].id;
  const other = store.createBot();
  for (const op of ["terminal_read", "terminal_close"]) {
    const request = { op, sessionId };
    await expect(jobs.tool(scope, request, "old")).rejects.toThrow("expired");
    await expect(jobs.tool({ ...scope, botId: other.id }, request, "grant")).rejects.toThrow("expired");
    const wrong = { ...turn, botId: other.id, threadId: other.threadId };
    jobs.begin(wrong);
    await expect(jobs.tool(wrong, request, "grant")).rejects.toThrow("Unknown job");
  }
  jobs.begin({ ...turn, permits: () => false });
  await expect(launch()).rejects.toThrow("not permitted");
  jobs.end(scope.threadId);
  await expect(launch()).rejects.toThrow("expired");
  expect(job).toHaveBeenCalledTimes(1);
});

it("cancels a pending launch on deletion before a local fallback can start", async () => {
  const { jobs, job, scope, launch } = await fixture();
  let decline!: () => void;
  job.mockReturnValue(new Promise(resolve => { decline = () => resolve(null); }));
  const result = launch();
  await vi.waitFor(() => expect(job).toHaveBeenCalledOnce());
  jobs.stopThread(scope.threadId, true);
  decline();
  await expect(result).rejects.toThrow("cancelled");
  expect(job).toHaveBeenCalledOnce();
  expect(jobs.context(scope.threadId, true).lines).toEqual([]);
});

it("distinguishes a failed spawn from a lost response and never bypasses the RAM floor", async () => {
  const { jobs, job, scope, launch } = await fixture();
  job.mockResolvedValue({ refused: "Not enough free memory" });
  await expect(launch()).rejects.toThrow(/^Not enough free memory/);
  expect(jobs.context(scope.threadId, true).lines).toEqual([]);
});

it("bounds parked owners and delivers a stopped command only on the next successful turn", async () => {
  const { jobs, scope, job } = await fixture();
  const { threadId } = scope;
  const free = vi.spyOn(warmPool, "hasFreeMemory").mockReturnValue(false);
  const task = nativeJob(threadId, "npm test", tmpdir());
  const end = (lost: boolean) => { if (lost) finishNativeJob(task); };
  expect(parkNative(threadId, task.at, end)).toBeNull();
  free.mockReturnValue(true);
  expect(parkNative(threadId, task.at - NATIVE_TTL, end)).toBeNull();
  const one = parkNative(threadId, task.at, end)!;
  const two = parkNative(threadId, task.at, end)!;
  expect(parkNative(threadId, task.at, end)).toBeNull();
  one(true);
  two(false);
  const context = jobs.context(threadId, true);
  expect(context.lines).toHaveLength(1);
  expect(context.lines[0]).toContain(JSON.stringify(tmpdir()));
  expect(context.lines[0]).toContain("npm test");
  expect(jobs.context(threadId, false).lines).toEqual(context.lines);
  context.delivered();
  expect(jobs.context(threadId, false).lines).toEqual([]);
  expect(job).not.toHaveBeenCalled();
});
