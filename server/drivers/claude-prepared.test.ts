import { once } from "node:events";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureDirs } from "../config.ts";
import * as procs from "../procs.ts";
import { recordEvents } from "../testing/events.ts";
import { ClaudeDriver } from "./claude.ts";
import { warmPool } from "./warm-pool.ts";

vi.mock("./warm-pool.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./warm-pool.ts")>();
  return {
    ...actual,
    warmPool: actual.createWarmPool({ totalmem: () => 4 * 1024 ** 3, freemem: () => 3 * 1024 ** 3, cpus: () => 4 }),
  };
});

const FAKE_CLI = fileURLToPath(new URL("../testing/fake-claude-cli.ts", import.meta.url));
const focus = { threadId: "t-prepared-a", approval: "ask" as const };

describe("Claude prepared children", () => {
  let instance: Awaited<ReturnType<typeof ClaudeDriver.create>>;
  let recorder: ReturnType<typeof recordEvents>;
  let children: ReturnType<typeof procs.spawnCli>[];

  beforeEach(async () => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    vi.stubEnv("OMB_CLAUDE_SESSION_IDLE_MS", "60000");
    instance = await ClaudeDriver.create({
      instanceId: "claude-prepared", displayName: "Claude", enabled: true,
      environment: {}, config: { cli: FAKE_CLI, permissionMode: "acceptEdits" },
    });
    recorder = recordEvents(instance.adapter);
    children = [];
    const spawn = procs.spawnCli;
    vi.spyOn(procs, "spawnCli").mockImplementation((...args) => {
      const child = spawn(...args);
      children.push(child);
      return child;
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    recorder?.stop();
    const closed = children.filter((child) => child.exitCode === null && child.signalCode === null).map((child) => once(child, "close"));
    await instance?.dispose();
    await Promise.all(closed);
    await warmPool.closeAll("test");
  });

  const closeTurn = async (threadId: string) => {
    const { turnId } = await instance.adapter.sendTurn({ threadId, text: "one", approval: "ask" });
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    const child = children.at(-1)!;
    const closed = once(child, "close");
    child.stdin.end();
    await closed;
  };

  it("counts a retiring prepared child until exit before admitting another", async () => {
    await closeTurn(focus.threadId);
    await closeTurn("t-prepared-b");
    await instance.prepare!(undefined, focus);
    const prepared = children.at(-1)!;
    const end = vi.spyOn(prepared.stdin, "end").mockReturnValue(prepared.stdin);
    const kill = procs.killCliTree;
    const killing = vi.spyOn(procs, "killCliTree").mockImplementation((child, stopped) => {
      if (child !== prepared) kill(child, stopped);
    });
    try {
      await instance.prepare!(undefined, { ...focus, threadId: "t-prepared-b" });
      expect(prepared.exitCode).toBeNull();
      expect(prepared.signalCode).toBeNull();
      expect(children).toHaveLength(3);
      expect(warmPool.stats()).toMatchObject({ reserved: 1, closing: 1, idle: 0 });
    } finally {
      end.mockRestore();
      killing.mockRestore();
      const closed = once(prepared, "close");
      prepared.stdin.end();
      await closed;
    }
    await vi.waitFor(() => expect(warmPool.stats().reserved).toBe(0));
    await instance.prepare!(undefined, { ...focus, threadId: "t-prepared-b" });
    expect(children).toHaveLength(4);
    expect(warmPool.stats()).toMatchObject({ reserved: 1, idle: 1 });
  });

  it.each(["bot deletion", "focus without a plan"])("retires a prepared child on %s", async (reason) => {
    await closeTurn(focus.threadId);
    await instance.prepare!(undefined, focus);
    const prepared = children.at(-1)!;
    const end = vi.spyOn(prepared.stdin, "end");
    if (reason === "bot deletion") await instance.adapter.interruptTurn(focus.threadId);
    else await instance.prepare!(undefined, { ...focus, threadId: "t-never-used" });
    expect(end).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(prepared.exitCode !== null || prepared.signalCode !== null).toBe(true));
    await vi.waitFor(() => expect(warmPool.stats().reserved).toBe(0));
    expect(children).toHaveLength(2);
  });

  describe("a thread's first turn", () => {
    const sentSystem = (log: string) => readFileSync(log, "utf8").trim().split("\n").map((line): { pid: number; argv: string[]; systemPrompt?: string } => JSON.parse(line));
    const firstTurn = async (fresh: { cwd: string }, sendCwd: string) => {
      const log = join(mkdtempSync(join(tmpdir(), "claude-first-")), "prompts.ndjson");
      vi.stubEnv("FAKE_CLAUDE_PROMPT_LOG", log);
      await instance.prepare!(undefined, { threadId: "t-first", approval: "ask", fresh });
      const spawnedAhead = children.length;
      const { turnId } = await instance.adapter.sendTurn({ threadId: "t-first", text: "hi", approval: "ask", cwd: sendCwd, system: "You are Wink." });
      await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      return { spawnedAhead, sent: sentSystem(log) };
    };

    it("starts its session before Send and hands the system text over at Send", async () => {
      const { spawnedAhead, sent } = await firstTurn({ cwd: tmpdir() }, tmpdir());
      expect(spawnedAhead).toBe(1);
      expect(children).toHaveLength(1);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.systemPrompt).toBe("You are Wink.");
      expect(sent[0]!.argv.some((arg) => arg.startsWith("--append-system-prompt"))).toBe(false);
    });

    it("fails the turn instead of sending without its system text when the CLI refuses it", async () => {
      vi.stubEnv("FAKE_CLAUDE_INIT_REPLY", "error");
      const log = join(mkdtempSync(join(tmpdir(), "claude-first-")), "prompts.ndjson");
      vi.stubEnv("FAKE_CLAUDE_PROMPT_LOG", log);
      await instance.prepare!(undefined, { threadId: "t-first", approval: "ask", fresh: { cwd: tmpdir() } });
      await expect(instance.adapter.sendTurn({ threadId: "t-first", text: "hi", approval: "ask", cwd: tmpdir(), system: "You are Wink." })).rejects.toThrow("did not accept its system prompt");
      expect(existsSync(log)).toBe(false);
    });

    it("sends a prompt with no system text without waiting on the owner hook's initialize", async () => {
      const dir = mkdtempSync(join(tmpdir(), "claude-first-"));
      const log = join(dir, "prompts.ndjson");
      const gate = join(dir, "initialize");
      vi.stubEnv("FAKE_CLAUDE_PROMPT_LOG", log);
      vi.stubEnv("FAKE_CLAUDE_INIT_GATE", gate);
      await instance.prepare!(undefined, { threadId: "t-first", approval: "ask", fresh: { cwd: tmpdir() } });
      const pending = instance.adapter.sendTurn({ threadId: "t-first", text: "hi", approval: "ask", cwd: tmpdir() });
      await vi.waitFor(() => expect(existsSync(gate + ".seen")).toBe(true));
      try {
        await vi.waitFor(() => expect(existsSync(log), "the prompt reaches the CLI while its initialize is unanswered").toBe(true));
      } finally {
        writeFileSync(gate, "");
      }
      const { turnId } = await pending;
      await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      expect(children).toHaveLength(1);
      expect(sentSystem(log)).toHaveLength(1);
    });

    it("cold-starts when the turn's shape differs from the prepared one", async () => {
      const { spawnedAhead, sent } = await firstTurn({ cwd: tmpdir() }, process.cwd());
      expect(spawnedAhead).toBe(1);
      expect(children).toHaveLength(2);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.pid).toBe(children[1]!.pid);
      expect(sent[0]!.systemPrompt).toBe("You are Wink.");
    });
  });

  describe("after a restart", () => {
    const cursor = "sess-before-restart";
    const restarted = { ...focus, resume: { resumeCursor: cursor, cwd: tmpdir() } };
    const lines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : []);
    const logs = () => {
      const dir = mkdtempSync(join(tmpdir(), "claude-restart-"));
      const prompts = join(dir, "prompts.ndjson");
      const stdin = join(dir, "stdin.log");
      vi.stubEnv("FAKE_CLAUDE_PROMPT_LOG", prompts);
      vi.stubEnv("FAKE_CLAUDE_STDIN_LOG", stdin);
      return { sent: () => lines(prompts).map((line): { pid: number; systemPrompt?: string; text: string } => JSON.parse(line)), stdin: () => lines(stdin) };
    };
    const turn = async (input: Parameters<typeof instance.adapter.sendTurn>[0]) => {
      const { turnId } = await instance.adapter.sendTurn(input);
      await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    };

    it("re-opens the stored session with nothing on the wire, and the turn's newest system text rides the take", async () => {
      const log = logs();
      await instance.prepare!(undefined, restarted);
      expect(children).toHaveLength(1);
      expect(children[0]!.spawnargs).toEqual(expect.arrayContaining(["--resume", cursor]));
      expect(children[0]!.spawnargs.some((arg) => arg.startsWith("--append-system-prompt"))).toBe(false);
      await turn({ ...focus, text: "two", resumeCursor: cursor, cwd: tmpdir(), system: "You are Wink. Notes: saved after the prewarm." });
      expect(children).toHaveLength(1);
      expect(log.sent()).toEqual([expect.objectContaining({ pid: children[0]!.pid, systemPrompt: "You are Wink. Notes: saved after the prewarm.", text: "two" })]);
      expect(log.stdin()).toEqual(["initialize", "user"]);
    });

    it("never hands a re-opened session to a turn that starts a new one", async () => {
      const log = logs();
      await instance.prepare!(undefined, restarted);
      await turn({ ...focus, text: "fresh", cwd: tmpdir(), system: "You are Wink." });
      expect(children).toHaveLength(2);
      expect(children[1]!.spawnargs).not.toContain("--resume");
      expect(log.sent()).toEqual([expect.objectContaining({ pid: children[1]!.pid, text: "fresh" })]);
    });
  });
});
