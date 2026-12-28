// Claude driver contract tests, run against the scripted fake CLI in
// server/testing/fake-claude-cli.ts — the driver must normalize the
// stream-json protocol into canonical events, keep argv hygiene (prompt
// over stdin, secrets stripped), and broker permission asks.
//
// These used to be POSIX-only: the fake CLI is a shebang script Windows
// cannot exec, and the broker is a unix socket. Both now go through
// resolveCliSpawn / permissionSocketPath, so they run everywhere.
import * as cp from "node:child_process";
import { spawn as spawnChild, type ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import * as fs from "node:fs";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import os, { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { composeMessage, fileAttachment } from "../../src/lib/composer-attachments.ts";
import { saveImage } from "../attachments.ts";
import ts from "typescript";

import * as autoApprove from "../auto-approve.ts";
import { autoVerdict } from "../auto-approve.ts";
import { DATA_DIR, ensureDirs, PROVIDER_CREDENTIAL_ENV, saveConfig, WORKSPACE_CREDENTIAL_ENV } from "../config.ts";
import { joinRunningTurn } from "../continuation-turn.ts";

import type { ProviderInstance, RuntimeEvent, SendTurnInput } from "../contracts.ts";
import { resetPathCacheForTests } from "../env-path.ts";
import * as procs from "../procs.ts";
import { pickResultBytes } from "../testing/agents-tools.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { expectFailedLaunch } from "../testing/failed-launch.ts";
import { ClaudeDriver, claudeToolSummary, claudeUserContent, permissionSocketPath, type ClaudeConfig } from "./claude.ts";
import { warmPool } from "./warm-pool.ts";
import { wakeClock } from "../pc-wake.ts";
import { createQuietEnd } from "../quiet-end.ts";
import { inputDigest } from "../repeat-detector.ts";
import type { Message } from "../store.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { spawnTestNode } from "../testing/harness-auth.ts";
import { removeTestData } from "../testing/test-home.ts";
import { CHAT_PARTS } from "../tidy-note.ts";
import { REPLY_MARKER } from "../turn-context.ts";

vi.mock("node:fs", async (original) => ({ ...await original<typeof import("node:fs")>() }));
vi.mock("node:child_process", async (original) => ({ ...await original<typeof import("node:child_process")>() }));
vi.mock("./warm-pool.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./warm-pool.ts")>();
  return { ...actual, warmPool: actual.createWarmPool({ totalmem: () => 32 * 1024 ** 3, freemem: () => 16 * 1024 ** 3, cpus: () => 16 }) };
});

const SLOW_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "slow-version-cli.ts");
const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-claude-cli.ts");

/** Every credential this process could be holding, plus two nobody has heard
 * of yet — the allowlist has to exclude those for the same reason, under
 * whichever name their provider ships them. */
const FOREIGN_CREDENTIALS = [
  ...PROVIDER_CREDENTIAL_ENV,
  ...WORKSPACE_CREDENTIAL_ENV,
  "ACME_API_KEY",
  "NEWPROVIDER_TOKEN",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
];

/** Thread ids for the four ask-id-collision tests. Each must truncate to a
 * unique 8-char tag so no two tests share a broker socket/pipe name. */
const COLLISION_THREAD_IDS = ["t-dup-1", "t-dup-2", "t-dup-3", "t-dup-4"];

/** Connect to a broker socket and resolve once the connection is live. */
function connectSocket(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    let retriesLeft = 20;
    const tryConnect = () => {
      const conn = connect(path);
      const onConnect = () => {
        conn.removeListener("error", onError);
        resolve(conn);
      };
      const onError = (error: NodeJS.ErrnoException) => {
        conn.removeListener("connect", onConnect);
        conn.destroy();
        // A Windows named pipe can briefly disappear while the server creates
        // its next pipe instance for another simultaneous client.
        if (process.platform === "win32" && error.code === "ENOENT" && retriesLeft-- > 0) {
          setTimeout(tryConnect, 25);
          return;
        }
        reject(error);
      };
      conn.once("connect", onConnect);
      conn.once("error", onError);
    };
    tryConnect();
  });
}

/** Returns a function that resolves, in order, with each `\n`-delimited JSON
 * message the broker writes back on `conn` — one call per expected answer. */
function answerQueue(conn: ReturnType<typeof connect>) {
  const waiters: Array<(msg: any) => void> = [];
  let buf = "";
  conn.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      waiters.shift()?.(JSON.parse(line));
    }
  });
  return () => new Promise<any>((resolve) => waiters.push(resolve));
}

describe("claudeToolSummary", () => {
  const cwd = join(tmpdir(), "bot");

  it("names a Read by its path relative to the bot folder, else its basename", () => {
    expect(claudeToolSummary("Read", { file_path: join(cwd, "src", "app.ts") }, cwd)).toBe("src/app.ts");
    expect(claudeToolSummary("Read", { file_path: join(tmpdir(), "elsewhere", "notes.md") }, cwd)).toBe("notes.md");
  });

  it("counts an Edit's added and removed lines without carrying the text", () => {
    const summary = claudeToolSummary(
      "Edit",
      { file_path: join(cwd, "package.json"), old_string: "a\nb\n", new_string: "a\nb\nc\nd" },
      cwd,
    );
    expect(summary).toBe("package.json +4 -2");
  });

  it("clips a Bash command to 60 chars and adds a nonzero exit", () => {
    const command = `echo ${"x".repeat(80)}`;
    expect(claudeToolSummary("Bash", { command }, cwd)).toBe(command.slice(0, 60));
    expect(claudeToolSummary("Bash", { command: "pnpm  lint\n--fix" }, cwd, "Exit code 2\nlint failed")).toBe(
      "pnpm lint --fix · exit 2",
    );
  });

  it("masks a secret in a Bash command", () => {
    expect(claudeToolSummary("Bash", { command: "curl -H 'x-api-key: sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789'" }, cwd)).not.toContain(
      "abcdefghijklmnopqrstuvwxyz",
    );
  });

  it("names a Grep by its pattern, plus the path when given", () => {
    expect(claudeToolSummary("Grep", { pattern: "xterm" }, cwd)).toBe("xterm");
    expect(claudeToolSummary("Grep", { pattern: "xterm", path: cwd }, cwd)).toBe("xterm");
    expect(claudeToolSummary("Grep", { pattern: "xterm", path: join(cwd, "src") }, cwd)).toBe("xterm in src");
  });

  it("caps an unknown tool's first string field at 120 chars", () => {
    const summary = claudeToolSummary("Agent", { description: "y".repeat(200), count: 3 }, cwd);
    expect(summary).toHaveLength(120);
  });
});

describe("claudeUserContent", () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 4, 5]);
  let store: string;
  let outside: string;
  const tag = (path: string) => `<attached-image path="${path}" />`;
  const put = (dir: string, name: string, bytes: Buffer) => {
    const path = join(dir, name);
    writeFileSync(path, bytes);
    return path;
  };

  beforeEach(() => {
    store = mkdtempSync(join(tmpdir(), "omb-claude-store-"));
    outside = mkdtempSync(join(tmpdir(), "omb-claude-outside-"));
  });
  afterEach(() => {
    rmSync(store, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it("adds one native block per store image, in tag order, after the untouched text", () => {
    const jpg = put(store, "b.jpg", JPEG);
    const png = put(store, "a.png", PNG);
    const text = `look\n\n${tag(jpg)}\n\n${tag(png)}`;
    expect(claudeUserContent(text, store)).toEqual([
      { type: "text", text },
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: JPEG.toString("base64") } },
      { type: "image", source: { type: "base64", media_type: "image/png", data: PNG.toString("base64") } },
    ]);
  });

  it("keeps a turn with no image tags byte-identical to the plain string message", () => {
    const text = 'hi <attached-file path="x.png" /> "quoted" é';
    const msg = (content: ReturnType<typeof claudeUserContent>) => JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n";
    expect(claudeUserContent(text, store)).toBe(text);
    expect(msg(claudeUserContent(text, store))).toBe(msg(text));
  });

  it("ignores a real image outside the store", () => {
    const text = tag(put(outside, "a.png", PNG));
    expect(claudeUserContent(text, store)).toBe(text);
  });

  it("ignores a text file named .png", () => {
    const text = tag(put(store, "fake.png", Buffer.from("not an image")));
    expect(claudeUserContent(text, store)).toBe(text);
  });

  it("ignores an image over 5 MiB and a missing file", () => {
    const big = Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)]);
    const text = `${tag(put(store, "big.png", big))}\n${tag(join(store, "gone.png"))}`;
    expect(claudeUserContent(text, store)).toBe(text);
  });

  it("sends the 20 newest native images, dropping the oldest", () => {
    const paths = Array.from({ length: 21 }, (_, i) => put(store, `${i}.png`, Buffer.concat([PNG, Buffer.from([i])])));
    const content = claudeUserContent(paths.map(tag).join("\n"), store);
    if (!Array.isArray(content)) throw new Error("expected blocks");
    expect(content.slice(1).map((b) => (b.type === "image" ? b.source.data : ""))).toEqual(
      paths.slice(1).map((_, i) => Buffer.concat([PNG, Buffer.from([i + 1])]).toString("base64")),
    );
  });

  it("counts a duplicate path once, so it does not push out another image", () => {
    const paths = Array.from({ length: 20 }, (_, i) => put(store, `${i}.png`, Buffer.concat([PNG, Buffer.from([i])])));
    const text = [...paths, paths[19]].map(tag).join("\n");
    const content = claudeUserContent(text, store);
    if (!Array.isArray(content)) throw new Error("expected blocks");
    expect(content.slice(1).map((b) => (b.type === "image" ? b.source.data : ""))).toEqual(
      paths.map((_, i) => Buffer.concat([PNG, Buffer.from([i])]).toString("base64")),
    );
  });

  it("caps total native bytes at 20 MiB, dropping the oldest first", () => {
    const size = 5 * 1024 * 1024;
    const chunk = (marker: number) => Buffer.concat([PNG, Buffer.alloc(size - PNG.length, marker)]);
    const paths = Array.from({ length: 5 }, (_, i) => put(store, `${i}.png`, chunk(i)));
    const content = claudeUserContent(paths.map(tag).join("\n"), store);
    if (!Array.isArray(content)) throw new Error("expected blocks");
    expect(content.slice(1).map((b) => (b.type === "image" ? b.source.data : ""))).toEqual(
      paths.slice(1).map((_, i) => chunk(i + 1).toString("base64")),
    );
  });

  it("unescapes the tag's path attribute", () => {
    const path = put(store, "a&b.png", PNG);
    const content = claudeUserContent(tag(path.replaceAll("&", "&amp;")), store);
    expect(Array.isArray(content) && content.length).toBe(2);
  });

  it("after a replay marker, attaches only the tag past it, not old tags before it", () => {
    const oldPng = put(store, "old.png", PNG);
    const newJpg = put(store, "new.jpg", JPEG);
    const text = `User: look\n${tag(oldPng)}\n\n${REPLY_MARKER}\n\n${tag(newJpg)}`;
    expect(claudeUserContent(text, store)).toEqual([
      { type: "text", text },
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: JPEG.toString("base64") } },
    ]);
  });

  it("after a replay marker with no new tag, stays the plain string even though old tags exist", () => {
    const oldPng = put(store, "old.png", PNG);
    const text = `User: look\n${tag(oldPng)}\n\n${REPLY_MARKER}\n\nno images here`;
    expect(claudeUserContent(text, store)).toBe(text);
  });

  it("with no replay marker, attaches every tag as before", () => {
    const png = put(store, "a.png", PNG);
    const text = tag(png);
    const content = claudeUserContent(text, store);
    expect(Array.isArray(content) && content.length).toBe(2);
  });
});

describe("ClaudeDriver.decodeConfig", () => {
  it("defaults to the claude binary with acceptEdits", () => {
    expect(ClaudeDriver.decodeConfig({})).toEqual({ cli: "claude", permissionMode: "acceptEdits" });
    expect(ClaudeDriver.decodeConfig(undefined)).toEqual({ cli: "claude", permissionMode: "acceptEdits" });
  });

  it("publishes the native installers, which need no Node", () => {
    expect(ClaudeDriver.install).toMatchObject({
      command: {
        darwin: "curl -fsSL https://claude.ai/install.sh | bash",
        linux: "curl -fsSL https://claude.ai/install.sh | bash",
        win32: "irm https://claude.ai/install.ps1 | iex",
      },
      docsUrl: "https://claude.com/claude-code",
      signInCommand: "claude auth login",
    });
  });

  it("accepts the three known permission modes", () => {
    for (const permissionMode of ["acceptEdits", "auto", "bypassPermissions"] as const) {
      expect(ClaudeDriver.decodeConfig({ permissionMode }).permissionMode).toBe(permissionMode);
    }
  });

  it("throws on an invalid permissionMode (registry downgrades this to a shadow)", () => {
    expect(() => ClaudeDriver.decodeConfig({ permissionMode: "yolo" })).toThrow(/permissionMode/);
  });

  it("normalizes and deduplicates built-in tool lists", () => {
    expect(
      ClaudeDriver.decodeConfig({
        tools: [" Read ", "WebFetch", "Read"],
        disallowedTools: [" Bash(git *) ", "Bash(git *)"],
      }),
    ).toMatchObject({
      tools: ["Read", "WebFetch"],
      disallowedTools: ["Bash(git *)"],
    });
    expect(ClaudeDriver.decodeConfig({ tools: [] }).tools).toEqual([]);
  });

  it("decodes a positive integer skill description cap", () => {
    expect(ClaudeDriver.decodeConfig({ skillListingMaxDescChars: 256 }).skillListingMaxDescChars).toBe(256);
    for (const invalid of [0, -1, 1.5, "128", Infinity, null]) {
      expect(() => ClaudeDriver.decodeConfig({ skillListingMaxDescChars: invalid })).toThrow(/skillListingMaxDescChars/);
    }
  });

  it.each([
    ["tools", "Read"],
    ["tools", ["Read", " "]],
    ["disallowedTools", [42]],
  ])("rejects invalid %s configuration", (field, value) => {
    expect(() => ClaudeDriver.decodeConfig({ [field]: value })).toThrow(new RegExp(field));
  });

  it.skipIf(process.platform !== "win32")("names permission pipes per harness process", () => {
    expect(permissionSocketPath("thread-abc")).toMatch(
      new RegExp(`^\\\\\\\\\\.\\\\pipe\\\\openmausbot-perm-${process.pid}-thre[0-9a-f]{4}$`),
    );
  });

  it("keeps threads whose ids share a prefix on distinct sockets", () => {
    // the truncated prefix agrees; only the digest separates them — without
    // it, Windows pipes for these two threads would collide and race
    expect(permissionSocketPath("t-perm-dup-1")).not.toBe(permissionSocketPath("t-perm-dup-2"));
  });

  it("does not advertise or accept local CUA in bypassPermissions mode", async () => {
    const bypass = await ClaudeDriver.create({
      instanceId: "claude-bypass",
      displayName: "Claude Bypass",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, permissionMode: "bypassPermissions" },
    });
    expect(bypass.adapter.capabilities.localComputerMcp).toBe(false);
    await expect(
      bypass.adapter.sendTurn({
        threadId: "t-bypass-local",
        text: "click",
        integrations: {
          localComputer: {
            command: "/cua-driver",
            args: ["mcp"],
            env: {},
            platform: "linux",
            scope: "local-computer",
          },
        },
      }),
    ).rejects.toThrow(/interactive approval broker/);
    await bypass.dispose();
  });

  it("offers the approval chip unless bypassPermissions means nothing ever asks", async () => {
    const make = (permissionMode: "acceptEdits" | "bypassPermissions") =>
      ClaudeDriver.create({
        instanceId: `claude-chip-${permissionMode}`,
        displayName: "Claude",
        environment: {},
        enabled: true,
        config: { cli: FAKE_CLI, permissionMode },
      });
    const [edits, bypass] = await Promise.all([make("acceptEdits"), make("bypassPermissions")]);
    expect(edits.adapter.capabilities.askApproval).toBe(true);
    expect(bypass.adapter.capabilities.askApproval).toBe(false);
    await Promise.all([edits.dispose(), bypass.dispose()]);
  });

  it("gives each collision test a distinct broker pipe path", () => {
    const paths = COLLISION_THREAD_IDS.map(permissionSocketPath);
    expect(new Set(paths).size).toBe(COLLISION_THREAD_IDS.length);
  });
});

describe("ClaudeDriver turns (fake CLI)", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;
  let scratch: string;

  const create = async (
    mode?: string,
    environment: Record<string, string> = {},
    config: Partial<ClaudeConfig> = {},
  ) => {
    if (mode) process.env.FAKE_CLAUDE_MODE = mode;
    instance = await ClaudeDriver.create({
      instanceId: "claude-test",
      displayName: "Claude Test",
      environment,
      enabled: true,
      config: {
        ...config,
        cli: config.cli ?? FAKE_CLI,
        permissionMode: config.permissionMode ?? "acceptEdits",
      },
    });
    recorder = recordEvents(instance.adapter);
  };

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "omb-claude-test-"));
    delete process.env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT;
  });

  afterEach(async () => {
    if (process.env.FAKE_CLAUDE_TOOL_FIXTURE) saveConfig({ features: { toolDetailCapture: false } });
    delete process.env.FAKE_CLAUDE_TOOL_FIXTURE;
    delete process.env.FAKE_CLAUDE_MODE;
    delete process.env.FAKE_CLAUDE_DUMP;
    delete process.env.FAKE_CLAUDE_TRANSIENTS;
    delete process.env.FAKE_CLAUDE_TRANSIENT_AFTER;
    delete process.env.FAKE_CLAUDE_PARTIAL_FAILS;
    delete process.env.FAKE_CLAUDE_BLIP_TEXT;
    delete process.env.FAKE_CLAUDE_STATE;
    delete process.env.FAKE_CLAUDE_RETRY_SCALE;
    delete process.env.FAKE_CLAUDE_RATE_LIMITS;
    delete process.env.FAKE_CLAUDE_USER_ALLOW;
    delete process.env.FAKE_CLAUDE_TOOL;
    delete process.env.FAKE_CLAUDE_TASK_GATE;
    delete process.env.FAKE_CLAUDE_WAKE_DELAY_MS;
    delete process.env.FAKE_CLAUDE_NOTIFY_REPEAT_MS;
    delete process.env.FAKE_CLAUDE_AUTH_GATE;
    delete process.env.FAKE_CLAUDE_REPLY_FIXTURE;
    delete process.env.FAKE_CLAUDE_STEER_LOG;
    delete process.env.FAKE_CLAUDE_NARRATION_TEXT;
    delete process.env.FAKE_CLAUDE_PROMPT_LOG;
    delete process.env.FAKE_CLAUDE_REJECT_FLAG;
    delete process.env.OMB_CLAUDE_REVIEW_TIMEOUT_MS;
    delete process.env.OMB_CLAUDE_SUMMARY_TIMEOUT_MS;
    delete process.env.OMB_CLAUDE_MERGE_GUARD_MS;
    delete process.env.OMB_CLAUDE_EFFORT_REPLY_MS;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.CLAUDE_CODE_SILENT_TURN_REMINDER;
    delete process.env.CLAUDE_CODE_TERMINAL_MCP_TOOLS;
    delete process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY;
    delete process.env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE;
    delete process.env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT;
    delete process.env.XAI_API_KEY;
    delete process.env.COMPOSIO_API_KEY;
    delete process.env.BOX_TOKEN;
    delete process.env.META_API_KEY;
    delete process.env.OMB_TTS_KEY;
    delete process.env.OMB_CLAUDE_SESSION_IDLE_MS;
    delete process.env.OMB_CLAUDE_SESSION_IDLE_MIN_MS;
    for (const name of FOREIGN_CREDENTIALS) delete process.env[name];
    recorder?.stop();
    await instance?.dispose();
    await removeTempDir(scratch);
  });

  it("keeps prompt bytes identical with tracing on and off", async () => {
    const previous = process.env.ORBIT_TURN_TIMING;
    const requests: string[] = [];
    try {
      for (const flag of ["0", "1"]) {
        process.env.ORBIT_TURN_TIMING = flag;
        const log = join(scratch, `timing-${flag}.jsonl`);
        await create("bench-quiet", { FAKE_CLAUDE_PROMPT_LOG: log });
        await instance.adapter.sendTurn({ threadId: "t-timing", text: "current", system: "memory and task", resumeCursor: "remembered", resumeFallback: { text: "history and current" } });
        await recorder.until((event) => event.type === "turn.completed");
        const rows = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
        requests.push(JSON.stringify(rows.map((row) => ({ text: row.text, system: row.systemPrompt }))));
        recorder.stop();
        await instance.dispose();
      }
      expect(requests[1]).toBe(requests[0]);
    } finally {
      if (previous === undefined) delete process.env.ORBIT_TURN_TIMING;
      else process.env.ORBIT_TURN_TIMING = previous;
    }
  });

  it("traces Claude stdin, top-level response start and stdout text in order", async () => {
    const fixture = join(scratch, "first-text.json");
    const partial = (event: object, parent_tool_use_id?: string) => ({ type: "stream_event", event, parent_tool_use_id });
    writeFileSync(fixture, JSON.stringify([
      partial({ type: "content_block_delta", delta: { type: "text_delta", text: "nested" } }, "tool"),
      partial({ type: "message_start" }),
      partial({ type: "content_block_delta", delta: { type: "text_delta", text: "" } }),
      partial({ type: "content_block_delta", delta: { type: "text_delta", text: "First text." } }),
      { type: "result", subtype: "success", is_error: false },
    ]));
    const previous = process.env.ORBIT_TURN_TIMING;
    process.env.ORBIT_TURN_TIMING = "1";
    try {
      await create(undefined, { FAKE_CLAUDE_REPLY_FIXTURE: fixture });
      const { turnId } = await instance.adapter.sendTurn({ threadId: "t-first-text", text: "hi" });
      await recorder.until((e) => e.type === "turn.completed");
      const trace = readFileSync(join(DATA_DIR, "turn-traces.jsonl"), "utf8").trim().split("\n")
        .map((line) => JSON.parse(line)).find((row) => row.turnId === turnId);
      expect(trace.hrtimeStartMs).toBeGreaterThan(0);
      const { claude_stdin_write, claude_message_start, claude_stdout_text, first_visible_text } = trace.marks;
      expect([claude_stdin_write, claude_message_start, claude_stdout_text].every(Number.isFinite)).toBe(true);
      expect(claude_stdin_write).toBeLessThanOrEqual(claude_message_start);
      expect(claude_message_start).toBeLessThanOrEqual(claude_stdout_text);
      expect(claude_stdout_text).toBeLessThanOrEqual(first_visible_text);
    } finally {
      if (previous === undefined) delete process.env.ORBIT_TURN_TIMING;
      else process.env.ORBIT_TURN_TIMING = previous;
    }
  });

  it("normalizes a full turn into the canonical event sequence", async () => {
    await create();
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-happy", text: "hi", model: "claude-sonnet-5" });
    await recorder.until((e) => e.type === "turn.completed");

    const types = recorder.events.map((e) => e.type);
    expect(types).toEqual([
      "turn.started",
      "session.started",
      "content.delta",
      "item.completed", // assistant_text
      "item.started", // tool tu-1
      "thread.token-usage.updated",
      "item.completed", // tool tu-1 result
      "turn.completed",
    ]);
    expect(recorder.events.every((e) => e.turnId === turnId && e.provider === "claudeAgent")).toBe(true);

    const usage = recorder.events.find((e) => e.type === "thread.token-usage.updated")!;
    expect(usage).toMatchObject({ input: 12, output: 5, cachedInput: 2 }); // input + cache_read, cache_read named
    const done = recorder.events.at(-1)!;
    // usage on the settle is the turn total from the result message, so
    // the harness has one figure to bank per turn
    expect(done).toMatchObject({ type: "turn.completed", ok: true, cost: 0.01, usage: { input: 12, output: 5, cachedInput: 2 } });
    expect(instance.adapter.hasSession("t-happy")).toBe(false);
  });

  it.each(["stop", "swap"])("guards the Claude prompt at stdin after a %s during setup", async change => {
    const log = join(scratch, "prompts");
    await create("happy", { FAKE_CLAUDE_PROMPT_LOG: log });
    await instance.adapter.sendTurn({ threadId: "quota", text: "resume",
      expectedIdentity: change === "swap" ? "other" : undefined, canContinue: () => change !== "stop" });
    expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: false });
    expect(existsSync(log)).toBe(false);
  });

  it("keeps the Opus week on the account without delaying a Sonnet reply", async () => {
    const reset = Math.floor(Date.now() / 1000) + 3600;
    await create("usage-limit", { FAKE_CLAUDE_RESET_AT: String(reset) });
    await instance.adapter.sendTurn({ threadId: "t-sonnet", text: "hello", model: "claude-sonnet-5-6" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.find((e) => e.type === "account.rate-limits.updated")).toMatchObject({
      windows: expect.arrayContaining([expect.objectContaining({ id: "seven_day_opus", resetsAt: (reset + 172800) * 1000 })]),
    });
    expect(recorder.events.find((e) => e.type === "runtime.error")).toMatchObject({ usageLimit: { resetsAt: (reset + 86400) * 1000 } });
  });

  it.each(["usage-limit", "usage-limit-result", "usage-limit-null", "usage-limit-after-text", "usage-limit-close"])("marks subscription exhaustion once before failure: %s", async (mode) => {
    const reset = Math.floor(Date.now() / 1000) + 3600;
    await create(mode, { FAKE_CLAUDE_RESET_AT: String(reset) });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-limit", text: "continue work", model: "claude-opus-5" });
    await recorder.until((e) => e.type === "turn.completed");
    const errors = recorder.events.filter((e) => e.type === "runtime.error");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ turnId, usageLimit: { resetsAt: mode === "usage-limit-null" ? null : (reset + 172800) * 1000 } });
    expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", turnId, ok: false, stopReason: "usage_limit" });
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    expect(recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
    if (mode === "usage-limit-after-text") expect(recorder.events.some((e) => e.type === "content.delta" && e.delta === "Work saved so far.")).toBe(true);
  });

  it.each([
    ["usage-warning", "You've hit your limit in an example."],
    ["usage-limit-result", "429 Too Many Requests"],
    ["usage-limit-result", "Overloaded: capacity unavailable"],
    ["usage-limit-result", "Invalid API key: usage limit reached"],
    ["usage-limit-result", "Not logged in. Usage limit reached"],
    ["usage-limit", "API Error: Server is temporarily limiting requests (not your usage limit) · Error"],
    ["usage-limit-close", "API Error: Server is temporarily limiting requests (not your usage limit) · Error"],
  ])("does not mark %s: %s", async (mode, message) => {
    await create(mode, { FAKE_CLAUDE_RESET_AT: String(Math.floor(Date.now() / 1000) + 3600), FAKE_CLAUDE_FAILURE_TEXT: message });
    await instance.adapter.sendTurn({ threadId: "t-limit-negative", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.filter((e) => e.type === "runtime.error" && e.usageLimit)).toHaveLength(0);
    if (mode === "usage-warning") expect(recorder.events.at(-1)).toMatchObject({ ok: true });
  });

  it("does not mark a user cancel after a Claude assistant error", async () => {
    await create("usage-limit-hold");
    await instance.adapter.sendTurn({ threadId: "t-limit-stop", text: "hi" });
    await recorder.until((e) => e.type === "item.updated" && e.itemType === "reasoning");
    await instance.adapter.interruptTurn("t-limit-stop");
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.filter((e) => e.type === "runtime.error" && e.usageLimit)).toHaveLength(0);
  });

  it("does not mark injected Claude billing as a subscription limit", async () => {
    await create("usage-limit-null");
    await instance.adapter.sendTurn({ threadId: "t-limit-inject", text: "hi", model: "ollama::qwen" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.filter((e) => e.type === "runtime.error" && e.usageLimit)).toHaveLength(0);
  });

  const capture = async (name: string, input: unknown, content: unknown, is_error = false, detail = true) => {
    saveConfig({ features: { toolDetailCapture: detail } });
    const path = join(scratch, "tool-detail.json");
    writeFileSync(path, JSON.stringify([{ name, input, content, is_error }]));
    process.env.FAKE_CLAUDE_TOOL_FIXTURE = path;
    await create();
    await instance.adapter.sendTurn({ threadId: "t-detail", text: "inspect" });
    await recorder.until((e) => e.type === "turn.completed");
    const event = recorder.events.find((e) => e.type === "item.completed" && e.itemType === "tool");
    if (event?.type !== "item.completed" || event.itemType !== "tool") throw new Error("missing tool completion");
    return event;
  };

  it.each(["Write", "Edit", "MultiEdit", "NotebookEdit"])("emits raw %s writes with tool detail off", async name => {
    const path = `src/${"long-".repeat(60)}page.html`;
    const event = await capture(name, name === "NotebookEdit" ? { notebook_path: path } : { file_path: path }, "ok", false, false);
    expect(event.writes).toEqual([path]);
    expect(event.detail).toBeUndefined();
  });

  it.each(["Read", "Bash"])("does not report %s as a native write", async name => {
    expect((await capture(name, { file_path: "page.html" }, "ok", false, false)).writes).toBeUndefined();
  });

  it("does not report a failed native write", async () => {
    expect((await capture("Write", { file_path: "page.html" }, "failed", true, false)).writes).toBeUndefined();
  });

  it("tool detail captures Bash input and three capped lines with more", async () => {
    const command = `echo ${"build ".repeat(12).trim()}`;
    const event = await capture("Bash", { command }, Array.from({ length: 8 }, (_, i) => `${i} ${"x".repeat(100)}`).join("\n"));
    expect(event.detail?.input).toBe(command);
    expect(event.detail?.output).toHaveLength(3);
    expect(event.detail?.output?.map((line) => line[0])).toEqual(["0", "1", "2"]);
    expect(event.detail?.more).toBe(5);
    expect(Buffer.byteLength(JSON.stringify(event.detail), "utf8")).toBeLessThanOrEqual(256);
  });

  it("tool detail captures only changed Edit lines", async () => {
    const event = await capture("Edit", { file_path: "src/app.ts", old_string: "head\nold\ntail\n", new_string: "head\nnew\ntail\n" }, "updated");
    expect(event.detail).toEqual({ input: "src/app.ts", diff: ["-old", "+new"] });
  });

  it("tool detail excludes unchanged lines between Edit changes", async () => {
    const event = await capture("Edit", { file_path: "src/app.ts", old_string: "old1\nkeep\nold2", new_string: "new1\nkeep\nnew2" }, "updated");
    expect(event.detail).toEqual({ input: "src/app.ts", diff: ["-old1", "+new1", "-old2"], more: 1 });
  });

  it("tool detail combines MultiEdit changes under the same cap", async () => {
    const event = await capture("MultiEdit", { file_path: "src/app.ts", edits: [{ old_string: "one", new_string: "two" }, { old_string: "three", new_string: "four" }] }, "updated");
    expect(event.detail).toEqual({ input: "src/app.ts", diff: ["-one", "+two", "-three"], more: 1 });
  });

  it("tool detail captures Write results from text blocks", async () => {
    const event = await capture("Write", { file_path: "notes.md", content: "one\ntwo\nthree\nfour" }, [{ type: "text", text: "Wrote four lines\none\n" }, { type: "text", text: "two\nthree\n" }, { type: "image", data: "ignored" }]);
    expect(event.detail).toEqual({ input: "notes.md", output: ["Wrote four lines", "one", "two"], more: 1 });
  });

  it.each(["Read", "Write", "Edit", "MultiEdit"])("tool detail safety hides sensitive %s content and keeps the path", async (name) => {
    const secret = "PartialPrivateBody987654321";
    const input = { file_path: "cert.pem", content: secret, old_string: "OldBody987654321", new_string: secret, edits: [{ old_string: "OldBody987654321", new_string: secret }] };
    const event = await capture(name, input, secret);
    expect(event.detail).toEqual({ input: "cert.pem", outputHidden: true });
    const started = recorder.events.find((event) => event.type === "item.started");
    if (name === "Edit") expect(started).toMatchObject({ summary: "cert.pem +1 -1" });
    if (name === "Write") expect(started).toMatchObject({ summary: "cert.pem +1" });
  });

  it("tool detail safety hides a sensitive Read error", async () => {
    const event = await capture("Read", { file_path: "C:\\work\\.ssh\\config" }, "PartialPrivateBody987654321\nfailed", true);
    expect(event.detail).toEqual({ input: "C:\\work\\.ssh\\config", outputHidden: true });
  });

  it.each(["Read", "Grep", "Glob"])("tool detail keeps %s output grouped", async (name) => {
    const input = name === "Read" ? { file_path: "notes.md" } : { pattern: "hello", path: "src" };
    const event = await capture(name, input, "large grouped result\nsecond line");
    expect(event.detail?.input).toBeTruthy();
    expect(event.detail?.output).toBeUndefined();
    expect(event.detail?.diff).toBeUndefined();
    expect(event.detail?.more).toBeUndefined();
  });

  it.each([
    [{ command: "pnpm test" }, "Exit code 2\nfailed", true, { command: "pnpm test", key: expect.any(String), exitCode: 2 }],
    [{ command: "pnpm  test\n" }, "ok", false, { command: "pnpm test", key: expect.any(String), exitCode: 0 }],
    [{ command: "pnpm dev", run_in_background: true }, "Command running in background with ID: b1", false, undefined],
    [{ command: "pnpm test" }, "Permission to use Bash has been denied.", true, undefined],
    [{ command: "pnpm test" }, "Command exceeded 120000ms timeout and was moved to the background (ID: b2).", false, undefined],
    [{ command: "pnpm test" }, "Command is now running in the background (ID: b3) so a new message can be delivered.", false, undefined],
    [{ command: "pnpm test" }, "Command was manually backgrounded by user with ID: b4. Output is being written to: b4.output.", false, undefined],
    [{ command: 'rg -n "TODO" src' }, "Exit code 1", true, undefined],
  ])("reports a Bash exit code only when the CLI gives one for a run it saw end: %j %j", async (input, content, isError, shell) => {
    expect((await capture("Bash", input, content, isError, false)).shell).toEqual(shell);
  });

  it("tool detail keeps an error's first line", async () => {
    const event = await capture("Bash", { command: "node missing.js" }, "Exit code 1\nmissing file\nstack\n", true);
    expect(event).toMatchObject({ ok: false, detail: { input: "node missing.js", output: ["Exit code 1"], more: 2 } });
  });

  it.each(["env", "printenv", "set", "gh auth token", "cat .env.local", "type C:\\project\\.env", "Get-Content -LiteralPath '.env.production'", "echo token", "echo secret", "echo password", "echo credential", "echo api_key"])("tool detail hides secret-command output for %s", async (command) => {
    const key = "planted-opaque-sensitive-value";
    const event = await capture("Bash", { command }, key);
    expect(event.detail).toEqual({ input: command, outputHidden: true });
    expect(JSON.stringify(event.detail)).not.toContain(key);
  });

  it("tool detail redacts edit secrets before removing unchanged context", async () => {
    const body = "PrivateMaterial0123456789+/".repeat(4);
    const event = await capture("Edit", { file_path: "notes.txt", old_string: `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----`, new_string: `-----BEGIN PRIVATE KEY-----\n${body}Extra\n-----END PRIVATE KEY-----` }, "updated");
    expect(event.detail?.diff).toBeDefined();
    expect(JSON.stringify(event.detail)).not.toContain("PrivateMaterial");
  });

  it("tool detail captures after a later opt-in on a retained process and emits no detail while off", async () => {
    const path = join(scratch, "tool-detail.json");
    writeFileSync(path, JSON.stringify([{ name: "Bash", input: { command: "echo hi" }, content: "hi" }]));
    process.env.FAKE_CLAUDE_TOOL_FIXTURE = path;
    saveConfig({ features: { toolDetailCapture: false } });
    await create();
    process.env.FAKE_CLAUDE_DUMP = join(scratch, "tool-detail-process.json");
    await instance.adapter.sendTurn({ threadId: "t-detail-off", text: "inspect" });
    await recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-detail-off");
    expect(recorder.events.every((e) => !("detail" in e))).toBe(true);
    const dump = readFileSync(process.env.FAKE_CLAUDE_DUMP, "utf8");
    const started = recorder.events.find((e) => e.type === "session.started");
    if (started?.type !== "session.started") throw new Error("missing session");
    saveConfig({ features: { toolDetailCapture: true } });
    const second = await instance.adapter.sendTurn({ threadId: "t-detail-off", text: "inspect", resumeCursor: started.sessionId });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(recorder.events.find((e) => e.type === "item.completed" && e.itemType === "tool" && e.turnId === second.turnId)).toMatchObject({ detail: { input: "echo hi", output: ["hi"] } });
    expect(readFileSync(process.env.FAKE_CLAUDE_DUMP, "utf8")).toBe(dump);
  });

  it("reports each main call's own prompt, cache writes included, never a sum", async () => {
    await create("usage-calls");
    await instance.adapter.sendTurn({ threadId: "t-prompt", text: "hi", model: "claude-opus-5-5" });
    const done = await recorder.until((e) => e.type === "turn.completed");
    // 3 + 40k read + 5k written, then 2 + 45k + 1.2k. The subagent's 900k is
    // its own context, and the result's 91k is both calls summed.
    expect(done).toMatchObject({ ok: true, prompt: { first: 45_003, last: 46_202 }, contextWindow: 1_000_000 });
    expect(recorder.events.find((e) => e.type === "thread.token-usage.updated")).toMatchObject({ input: 45_003 });
  });

  it("does not vouch for the CLI's window on a local-host model", async () => {
    await create("usage-calls", { UNSLOTH_STUDIO_AUTH_TOKEN: "unsloth-secret" });
    await instance.adapter.sendTurn({ threadId: "t-local-prompt", text: "hi", model: "unsloth::local-model" });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true, prompt: { first: 45_003, last: 46_202 }, contextWindow: undefined });
  });

  it("forwards the CLI's subscription windows as account.rate-limits.updated", async () => {
    process.env.FAKE_CLAUDE_RATE_LIMITS = "1";
    await create();
    await instance.adapter.sendTurn({ threadId: "t-limits", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    expect(instance.adapter.capabilities.rateLimits).toBe(true);
    // one report per CLI event; the wire's epoch seconds become milliseconds
    expect(recorder.events.filter((e) => e.type === "account.rate-limits.updated")).toMatchObject([
      {
        windows: [
          { id: "five_hour", usedPercent: 12, resetsAt: 1_790_000_000_000, windowMinutes: 300 },
          { id: "seven_day", usedPercent: 76, resetsAt: 1_790_172_800_000, windowMinutes: 10_080 },
        ],
      },
    ]);
  });

  it("streams partial-message text deltas without re-emitting the whole message", async () => {
    await create("stream");
    await instance.adapter.sendTurn({ threadId: "t-stream", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    const deltas = recorder.events.filter((e) => e.type === "content.delta");
    const text = deltas.filter((d: any) => d.streamKind === "assistant_text");
    // two streamed chunks, and NO third full-text fallback delta after them
    expect(text.map((d: any) => d.delta)).toEqual(["hello from ", "fake claude"]);
    // subagent narration (parent_tool_use_id) never surfaces
    expect(text.some((d: any) => d.delta.includes("SUBAGENT"))).toBe(false);
    // reasoning streams on its own kind
    expect(deltas.some((d: any) => d.streamKind === "reasoning_text" && d.delta === "hmm")).toBe(true);
    // the settled message still lands exactly once
    const settled = recorder.events.filter((e: any) => e.type === "item.completed" && e.itemType === "assistant_text");
    expect(settled).toHaveLength(1);
    expect((settled[0] as any).text).toBe("hello from fake claude");
  });

  it("opens a reasoning stream when a redacted thinking block starts", async () => {
    await create("redacted-think");
    await instance.adapter.sendTurn({ threadId: "t-redacted", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    const reasoning = recorder.events.filter((e: any) => e.type === "content.delta" && e.streamKind === "reasoning_text");
    expect(reasoning.map((d: any) => d.delta)).toEqual([""]);
  });

  it("settles flagged narration as a summarized reply, never an unlabeled stream", async () => {
    await create("narration");
    await instance.adapter.sendTurn({ threadId: "t-narration", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    const replies = recorder.events.filter((e: any) => e.type === "item.completed" && e.itemType === "assistant_text");
    expect(replies.map((e: any) => ({ text: e.text, summarized: e.summarized }))).toEqual([
      { text: "Checking the logs now.", summarized: true },
      { text: "plain beside summary", summarized: undefined },
      { text: "the summary line", summarized: true },
      { text: "hello from fake claude", summarized: undefined },
    ]);
    const text = recorder.events.filter((e: any) => e.type === "content.delta" && e.streamKind === "assistant_text");
    expect(text.map((d: any) => d.delta)).toEqual(["plain beside summary", "hello from fake claude"]);
    expect(JSON.stringify(recorder.events)).not.toContain("private reasoning");
    expect(JSON.stringify(recorder.events)).not.toContain("SUBAGENT NARRATION");
  });

  const narrationPart1 = `https://example.com/a/${"a".repeat(478)}`;
  const narrationPart2 = "b".repeat(200);
  const narrationNotice = (summary: string) =>
    `[Wink note, not from the user] Your last message between tool calls was long, so the user sees only this short version of it: "${summary}". If it left out anything they need (an answer, links, numbers, commands, steps), send just that now in one short line, or put it in your final reply. Otherwise ignore this note and don't mention it.`;
  const armSteerLog = () => {
    process.env.FAKE_CLAUDE_STEER_LOG = join(scratch, "steers.json");
  };
  const readSteers = () => {
    const parsed = JSON.parse(readFileSync(join(scratch, "steers.json"), "utf8"));
    return Array.isArray(parsed.beforeRequest) ? parsed.beforeRequest : [];
  };

  it("sends one narration notice before the next request when a tool call follows", async () => {
    armSteerLog();
    await create("narration-notice");
    await instance.adapter.sendTurn({ threadId: "t-narration-notice", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    const quoted = `${narrationPart1} / ${narrationPart2}`.slice(0, 600);
    expect(readSteers().join("\n")).toContain("If it left out anything they need (an answer, links,");
    expect(readSteers()).toEqual([narrationNotice(quoted)]);
    expect(quoted).toContain("https://example.com/a/");
    expect(quoted.endsWith("b".repeat(97))).toBe(true);
    expect(recorder.events.filter((e) => e.type === "turn.started")).toHaveLength(1);
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    expect(recorder.events).toContainEqual(expect.objectContaining({ type: "item.completed", itemType: "assistant_text", text: "next request done" }));
    expect(instance.adapter.hasSession("t-narration-notice")).toBe(false);
  });

  it("writes no narration notice when summarized narration has no tool call", async () => {
    armSteerLog();
    await create("narration-only");
    await instance.adapter.sendTurn({ threadId: "t-narration-only", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    expect(readSteers()).toEqual([]);
    expect(recorder.events.filter((e) => e.type === "turn.started")).toHaveLength(1);
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    expect(JSON.stringify(recorder.events)).not.toContain("Wink note");
    expect(instance.adapter.hasSession("t-narration-only")).toBe(false);
  });

  it("writes no narration notice when the tool call comes in a later response", async () => {
    armSteerLog();
    await create("narration-next-response");
    await instance.adapter.sendTurn({ threadId: "t-narration-next", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    expect(readSteers()).toEqual([]);
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
  });

  it("writes no narration notice without narration", async () => {
    armSteerLog();
    await create("narration-plain");
    await instance.adapter.sendTurn({ threadId: "t-narration-plain", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    expect(readSteers()).toEqual([]);
    expect(recorder.events.filter((e) => e.type === "turn.started")).toHaveLength(1);
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    expect(JSON.stringify(recorder.events)).not.toContain("Wink note");
  });

  it("writes no narration notice for subagent narration", async () => {
    armSteerLog();
    await create("narration-subagent");
    await instance.adapter.sendTurn({ threadId: "t-narration-sub", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    expect(readSteers()).toEqual([]);
    expect(recorder.events.filter((e) => e.type === "turn.started")).toHaveLength(1);
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    expect(JSON.stringify(recorder.events)).not.toContain("SUBAGENT NARRATION");
    expect(JSON.stringify(recorder.events)).not.toContain("Wink note");
  });

  it("keeps a narration notice out of emitted events", async () => {
    armSteerLog();
    await create("narration-notice");
    await instance.adapter.sendTurn({ threadId: "t-narration-hidden", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    expect(readSteers()[0]).toContain("Wink note");
    expect(JSON.stringify(recorder.events)).not.toContain("Wink note");
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
  });

  it("sends one narration notice per user message", async () => {
    armSteerLog();
    await create("narration-repeat");
    await instance.adapter.sendTurn({ threadId: "t-narration-once", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    expect(readSteers()).toEqual([narrationNotice("first summary")]);
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
  });

  it("re-arms the narration notice after a mid-turn message", async () => {
    armSteerLog();
    await create("narration-repeat");
    await instance.adapter.sendTurn({ threadId: "t-narration-rearm", text: "hi" });
    await recorder.until((e) => e.type === "item.completed" && "summarized" in e && e.summarized === true);
    await expect(instance.adapter.steer!("t-narration-rearm", "and the links?")).resolves.toBe(true);
    await recorder.until((e) => e.type === "turn.completed");

    expect(readSteers()).toEqual([narrationNotice("first summary"), "and the links?", narrationNotice("second summary")]);
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
  });

  it("sends a narration notice as plain text even when it quotes an image tag", async () => {
    armSteerLog();
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]);
    const summary = `see <attached-image path="${saveImage(png, "image/png").path}" />`;
    process.env.FAKE_CLAUDE_NARRATION_TEXT = summary;
    await create("narration-tag");
    await instance.adapter.sendTurn({ threadId: "t-narration-tag", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    expect(readSteers()).toEqual([narrationNotice(summary)]);
  });

  it("never settles a subagent's final report as a reply", async () => {
    await create("stream");
    await instance.adapter.sendTurn({ threadId: "t-subagent-final", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    expect(JSON.stringify(recorder.events)).not.toContain("SUBAGENT FINAL");
    const replies = recorder.events.filter((e: any) => e.type === "item.completed" && e.itemType === "assistant_text");
    expect(replies.map((e: any) => e.text)).toEqual(["hello from fake claude"]);
  });

  it("opens one continuation for a parent wake, not for a subagent's final", async () => {
    await create("subagent-wake");
    const first = await instance.adapter.sendTurn({ threadId: "t-subagent-wake", text: "one" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);

    const started = await recorder.until((e) => e.type === "turn.started" && e.turnId !== first.turnId);
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === started.turnId);
    expect(recorder.events.filter((e) => e.type === "turn.started")).toHaveLength(2);
    const replies = recorder.events.filter((e: any) => e.type === "item.completed" && e.itemType === "assistant_text");
    expect(replies).toEqual([
      expect.objectContaining({ text: "hello from fake claude", turnId: first.turnId }),
      expect.objectContaining({ text: "research done", turnId: started.turnId }),
    ]);
  });

  it("keeps the App maker turn out of the session log", async () => {
    const dump = join(scratch, "app-maker.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await create();
    await instance.adapter.sendTurn({ threadId: "t-maker", text: "Three ideas", ephemeral: true });
    await recorder.until((e) => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).toContain("--no-session-persistence");
  });

  it("sends the prompt over stdin, never argv, and strips identity env vars", async () => {
    await create();
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    process.env.ANTHROPIC_API_KEY = "sk-should-not-leak";
    // workspace credentials the harness may hold (env-injected at boot by
    // the desktop shell) must never ride into the CLI child
    process.env.XAI_API_KEY = "xai-should-not-leak";
    process.env.BOX_TOKEN = "box-should-not-leak";
    process.env.OMB_TTS_KEY = "tts-should-not-leak";

    await instance.adapter.sendTurn({ threadId: "t-hygiene", text: "the secret prompt", system: "You are Testy." });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(JSON.stringify(seen.argv)).not.toContain("the secret prompt");
    expect(seen.prompt).toMatchObject({ type: "user", message: { role: "user", content: "the secret prompt" } });
    expect(seen.argv).toContain("--append-system-prompt-file");
    expect(seen.systemPrompt).toBe("You are Testy.");
    expect(seen.argv).toContain("--session-id");
    expect(seen.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(seen.env.CLAUDECODE).toBeUndefined();
    expect(seen.env.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
    expect(seen.env.XAI_API_KEY).toBeUndefined();
    expect(seen.env.BOX_TOKEN).toBeUndefined();
    expect(seen.env.OMB_TTS_KEY).toBeUndefined();
  });

  it("turns the CLI silent-turn reminder off by default", async () => {
    await create();
    const dump = join(scratch, "reminder-default.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({ threadId: "t-reminder-default", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    expect(JSON.parse(readFileSync(dump, "utf8")).env.CLAUDE_CODE_SILENT_TURN_REMINDER).toBe("0");
  });

  it("keeps an explicit silent-turn reminder value from the environment", async () => {
    await create();
    const dump = join(scratch, "reminder-explicit.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    process.env.CLAUDE_CODE_SILENT_TURN_REMINDER = "1";

    await instance.adapter.sendTurn({ threadId: "t-reminder-explicit", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    expect(JSON.parse(readFileSync(dump, "utf8")).env.CLAUDE_CODE_SILENT_TURN_REMINDER).toBe("1");
  });

  it("lists only no_reply_needed as a terminal tool when agents is mounted", async () => {
    await create();
    const dump = join(scratch, "terminal-tools.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    process.env.CLAUDE_CODE_TERMINAL_MCP_TOOLS = "Bash";
    await instance.adapter.sendTurn({
      threadId: "t-terminal-tools", text: "hi",
      integrations: { agents: { command: process.execPath, args: ["/fake/agents-proxy.js"], env: {} } },
    });
    await recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).env.CLAUDE_CODE_TERMINAL_MCP_TOOLS).toBe("mcp__agents__no_reply_needed");
  });

  it("clears inherited terminal tools when agents is not mounted", async () => {
    await create();
    const dump = join(scratch, "terminal-tools.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    process.env.CLAUDE_CODE_TERMINAL_MCP_TOOLS = "Bash";
    await instance.adapter.sendTurn({ threadId: "t-terminal-tools", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).env).not.toHaveProperty("CLAUDE_CODE_TERMINAL_MCP_TOOLS");
  });

  it("turns Claude Code auto memory off on every turn", async () => {
    await create();
    const dump = join(scratch, "auto-memory.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "0";

    await instance.adapter.sendTurn({ threadId: "t-auto-memory", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    expect(JSON.parse(readFileSync(dump, "utf8")).env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
  });

  it("keeps Code Mode off headless turns and helpers", async () => {
    await create();
    const dump = join(scratch, "code-mode.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const seen = () => JSON.parse(readFileSync(dump, "utf8")).env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE;

    await instance.adapter.sendTurn({ threadId: "t-code-mode", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(seen()).toBeUndefined();
    for (const opts of [{}, { lean: true, ephemeral: true }]) {
      await instance.generateText?.("summarize", opts);
      expect(seen()).toBeUndefined();
    }
  });

  it.each(["claude-sonnet-5-5", "unsloth::local-model"])("defaults MCP tool idle timeout for %s", async (model) => {
    await create();
    const dump = join(scratch, "mcp-idle.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({ threadId: "t-mcp-idle", text: "hi", model });
    await recorder.until((e) => e.type === "turn.completed");

    expect(JSON.parse(readFileSync(dump, "utf8")).env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT).toBe("300000");
    expect(process.env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT).toBeUndefined();
  });

  it.each(["0", "900000"])("keeps the user's MCP tool idle timeout %s", async (timeout) => {
    process.env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT = timeout;
    await create();
    const dump = join(scratch, "mcp-idle-user.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({ threadId: "t-mcp-idle-user", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    expect(JSON.parse(readFileSync(dump, "utf8")).env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT).toBe(timeout);
  });

  it("keeps the instance's MCP tool idle timeout", async () => {
    process.env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT = "900000";
    await create(undefined, { CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "600000" });
    const dump = join(scratch, "mcp-idle-instance.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({ threadId: "t-mcp-idle-instance", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    expect(JSON.parse(readFileSync(dump, "utf8")).env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT).toBe("600000");
  });

  it.each(["opus", "sonnet"])("launches a saved %s 5.5 turn with 5.6 and the same effort", async (family) => {
    await create();
    const dump = join(scratch, "replaced-model.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-replaced", text: "hi", model: `claude-${family}-5-5`, effort: "xhigh" });
    await recorder.until((e) => e.type === "turn.completed");
    const { argv } = JSON.parse(readFileSync(dump, "utf8"));
    expect(argv[argv.indexOf("--model") + 1]).toBe(`claude-${family}-5-6`);
    expect(argv[argv.indexOf("--effort") + 1]).toBe("xhigh");
  });

  it("loads an oversized system prompt without putting it on argv", async () => {
    await create(undefined, {}, { permissionMode: "bypassPermissions" });
    const dump = join(scratch, "large-system.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const system = "Wink rules\n".repeat(4_000) + '한글 "quotes" C:\\Users\\Edward\\memory\n';

    await instance.adapter.sendTurn({ threadId: "t-large-system", text: "hi", system, model: "claude-opus-5-5", effort: "max" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.systemPrompt).toBe(system);
    expect(seen.argv).not.toContain(system);
    expect(seen.argv).not.toContain("--append-system-prompt");
    expect(seen.argv).not.toContain("--mcp-config");
    expect(seen.argv[seen.argv.indexOf("--effort") + 1]).toBe("max");
    const promptPath = seen.argv[seen.argv.indexOf("--append-system-prompt-file") + 1];
    expect(existsSync(dirname(promptPath))).toBe(false);
  });

  it("keeps the warm process when only the system text changes", async () => {
    await create();
    const prompts = join(scratch, "system-reuse.ndjson");
    process.env.FAKE_CLAUDE_PROMPT_LOG = prompts;
    await instance.adapter.sendTurn({ threadId: "t-system-reuse", text: "one", system: "Keep Wink's rules." });
    await recorder.until((e) => e.type === "turn.completed");
    const cursor = (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;

    const second = await instance.adapter.sendTurn({ threadId: "t-system-reuse", text: "two", system: "Updated Wink rules.", resumeCursor: cursor });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    const seen = readFileSync(prompts, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(seen.map((prompt) => prompt.text)).toEqual(["one", "two"]);
    expect(seen[1].pid).toBe(seen[0].pid);
    expect(seen[0].argv).toContain("--append-system-prompt-file");
    expect(seen[0].systemPrompt).toBe("Keep Wink's rules.");
    expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([]);
    expect(existsSync(dirname(seen[0].argv[seen[0].argv.indexOf("--append-system-prompt-file") + 1]))).toBe(false);
  });

  it("sends an attached store image as a native block over stdin", async () => {
    await create();
    const dump = join(scratch, "dump-image.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]);
    const text = `what is this\n\n<attached-image path="${saveImage(png, "image/png").path}" />`;

    await instance.adapter.sendTurn({ threadId: "t-image", text });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.prompt.message.content).toEqual([
      { type: "text", text },
      { type: "image", source: { type: "base64", media_type: "image/png", data: png.toString("base64") } },
    ]);
  });

  it("sends a big picture's smaller copy as a native block and its original as a path", async () => {
    await create();
    const dump = join(scratch, "dump-big-picture.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9]);
    const original = fileAttachment("image (3).png", "C:\\Users\\me\\Downloads\\Wink\\image (3).png", 13958958, "image/png");
    original.preview = saveImage(png, "image/png").path;
    const text = composeMessage("look", [original]);

    await instance.adapter.sendTurn({ threadId: "t-big-picture", text });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.prompt.message.content).toEqual([
      { type: "text", text },
      { type: "image", source: { type: "base64", media_type: "image/png", data: png.toString("base64") } },
    ]);
    expect(text).toContain('<attached-file path="C:\\Users\\me\\Downloads\\Wink\\image (3).png"');
  });

  it("hands the turn child no credential it was not granted, known or not", async () => {
    await create();
    const dump = join(scratch, "dump-allowlist.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    for (const name of FOREIGN_CREDENTIALS) process.env[name] = `${name}-must-not-leak`;

    await instance.adapter.sendTurn({ threadId: "t-cred-allowlist", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(Object.keys(seen.env).filter((name) => FOREIGN_CREDENTIALS.includes(name))).toEqual([]);
  });

  it("uses instance credentials when launching an injected local model", async () => {
    await create(undefined, { UNSLOTH_STUDIO_AUTH_TOKEN: "unsloth-secret" });
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({
      threadId: "t-local-model",
      text: "hi",
      model: "unsloth::local-model",
    });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv[seen.argv.indexOf("--model") + 1]).toBe("local-model");
    expect(seen.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:8888");
    expect(seen.env.ANTHROPIC_AUTH_TOKEN).toBe("unsloth-secret");
  });

  it("injects a leftover API id when a local host is serving that model", async () => {
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL) => {
      if (String(url).includes(":8888")) {
        return new Response(JSON.stringify({ data: [{ id: "orcarouter/Qwen3.8-27B-Uncensored-GGUF" }] }), { status: 200 });
      }
      return new Response("nope", { status: 500 });
    }) as typeof fetch;
    try {
      await create(undefined, { UNSLOTH_STUDIO_AUTH_TOKEN: "unsloth-secret" });
      const dump = join(scratch, "dump-leftover.json");
      process.env.FAKE_CLAUDE_DUMP = dump;

      await instance.adapter.sendTurn({
        threadId: "t-leftover-local",
        text: "hi",
        model: "orcarouter/Qwen3.8-27B-Uncensored-GGUF",
      });
      await recorder.until((e) => e.type === "turn.completed");

      const seen = JSON.parse(readFileSync(dump, "utf8"));
      expect(seen.argv[seen.argv.indexOf("--model") + 1]).toBe("orcarouter/Qwen3.8-27B-Uncensored-GGUF");
      expect(seen.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:8888");
      expect(seen.env.ANTHROPIC_AUTH_TOKEN).toBe("unsloth-secret");
      expect(seen.env.ANTHROPIC_API_KEY).toBe("unsloth-secret");
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  it("preserves Wink MCP tool limits and reuses their warm process", async () => {
    await create();
    const dump = join(scratch, "mcp-limits.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const proxy = { command: process.execPath, args: ["/fake/proxy.js"], env: {} };
    const integrations = {
      agents: proxy,
      phone: proxy,
      browser: proxy,
      terminal: proxy,
      dweb: { url: "http://127.0.0.1:49737" },
      computer: { boxId: "box-1", token: "tok" },
      composio: proxy,
    };

    await instance.adapter.sendTurn({ threadId: "t-mcp-limits", text: "one", integrations });
    await recorder.until((e) => e.type === "turn.completed");

    const before = readFileSync(dump, "utf8");
    const seen = JSON.parse(before);
    for (const name of ["agents", "phone", "browser", "terminal", "dweb", "ogb", "computer"]) {
      expect(seen.mcpConfig.mcpServers[name].timeout).toBe(1800000);
    }
    expect(seen.mcpConfig.mcpServers.composio.timeout).toBeUndefined();
    const cursor = (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
    const second = await instance.adapter.sendTurn({ threadId: "t-mcp-limits", text: "two", integrations, resumeCursor: cursor });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);

    expect(readFileSync(dump, "utf8")).toBe(before);
  });

  it.each(["0", "1"])("mounts the agents proxy with catalog flag %s and preserves permissions", async (flag) => {
    vi.stubEnv("ORBIT_WINK_TOOL_CATALOG", flag);
    await create();
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({
      threadId: "t-agents",
      text: "hi",
      integrations: {
        agents: {
          command: process.execPath,
          args: ["/fake/agents-proxy.js"],
          env: { OMB_HARNESS_URL: "http://127.0.0.1:1", OMB_BOT_ID: "b1", OMB_COMMS_TOKEN: "tok", OMB_TURN_DEPTH: "0" },
        },
      },
    });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.mcpConfig.mcpServers.agents).toMatchObject({
      args: ["/fake/agents-proxy.js"],
      env: { OMB_BOT_ID: "b1", OMB_COMMS_TOKEN: "tok" },
      alwaysLoad: true,
    });
    // the config goes in a private file, never on argv, where `ps` would
    // show the comms token to every other user on the machine
    expect(JSON.stringify(seen.argv)).not.toContain("tok");
    const allowed = seen.argv[seen.argv.indexOf("--allowedTools") + 1];
    expect(allowed).toContain("mcp__agents");
    expect(seen.mcpConfig.mcpServers.agents.env.OMB_WINK_TOOL_CATALOG).toBe(flag === "1" ? "1" : undefined);
    vi.unstubAllEnvs();
  });

  it("keeps the Wink tool schemas Claude loads every call inside the budget", async () => {
    await create();
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const proxy = join(dirname(fileURLToPath(import.meta.url)), "agents-proxy.ts");
    await instance.adapter.sendTurn({
      threadId: "t-agents-budget",
      text: "hi",
      integrations: {
        agents: {
          command: process.execPath,
          args: [proxy],
          env: { OMB_HARNESS_URL: "http://127.0.0.1:1", OMB_BOT_ID: "b1", OMB_THREAD_ID: "t-agents-budget", OMB_COMMS_TOKEN: "tok", OMB_TURN_DEPTH: "0", OMB_OWNER_CHATS: "1" },
        },
      },
    });
    await recorder.until((e) => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv[seen.argv.indexOf("--disallowedTools") + 1].split(",")).toContain("AskUserQuestion");

    const server = seen.mcpConfig.mcpServers.agents;
    const child = spawnTestNode(server.command, server.args, { env: { ...process.env, ...server.env }, stdio: ["pipe", "pipe", "inherit"] });
    let out = "";
    const listed = new Promise<{ name: string; description: string; inputSchema: object; _meta?: Record<string, unknown> }[]>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("agents proxy never answered tools/list")), 10_000);
      child.stdout!.on("data", (chunk) => {
        out += chunk;
        const line = out.split("\n").find((row) => row.includes('"id":2,'));
        if (line) {
          clearTimeout(timer);
          resolve(JSON.parse(line).result.tools);
        }
      });
    });
    child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } })}\n`);
    child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
    const tools = await listed;
    child.kill();
    const eager = tools.filter((tool) => tool._meta?.["anthropic/alwaysLoad"] !== false);
    expect(eager.map((tool) => tool.name)).toContain("search_my_chats");
    expect(eager.map((tool) => tool.name).filter((name) => name.includes("routine"))).toEqual(["list_routines", "propose_routine", "propose_routine_action"]);
    const bytes = Buffer.byteLength(JSON.stringify(eager.map((tool) => ({ name: `mcp__agents__${tool.name}`, description: tool.description, input_schema: tool.inputSchema }))));
    expect(tools.filter((tool) => !eager.includes(tool)).map((tool) => tool.name)).toEqual(["web_read", "board_search", "board_post", "create_bot", "create_channel", "generate_image", "call_api", "request_credential", "usage_status", "pc_load", "wake_me", "link_room_fix", "post_to_group", "post_to_owner"]);
    expect(bytes - pickResultBytes(eager), "Claude receives these eager Wink tool schemas on every call").toBeLessThanOrEqual(15_844);
  });

  it("pre-allows terminal_read but leaves terminal_send to the permission prompt", async () => {
    await create();
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({
      threadId: "t-terminal-send",
      text: "hi",
      integrations: { terminal: { command: process.execPath, args: ["/fake/terminal-proxy.js"], env: { OMB_BOT_ID: "b1" } } },
    });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    const allowed: string[] = seen.argv[seen.argv.indexOf("--allowedTools") + 1].split(",");
    expect(allowed).toContain("mcp__terminal__terminal_read");
    expect(allowed).toContain("mcp__terminal__terminal_playbook");
    expect(allowed).not.toContain("mcp__terminal");
    expect(seen.mcpConfig.mcpServers.terminal.alwaysLoad).toBe(true);
    expect(allowed).not.toContain("mcp__terminal__terminal_send");
  });

  it("passes normalized available and denied built-in tool sets to Claude", async () => {
    await create(undefined, {}, {
      tools: ["Read", "WebFetch"],
      disallowedTools: ["Bash(git *)", "Edit"],
    });
    const dump = join(scratch, "tool-scope.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({ threadId: "t-tool-scope", text: "inspect" });
    await recorder.until((event) => event.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv[seen.argv.indexOf("--tools") + 1]).toBe("Read,WebFetch");
    expect(seen.argv[seen.argv.indexOf("--disallowedTools") + 1]).toBe("AskUserQuestion,Bash(git *),Edit");
  });

  it("runs a read-only turn without file edits or shell", async () => {
    await create("edit", {}, { disallowedTools: ["Bash(git *)"] });
    const dump = join(scratch, "read-only-dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-read-only", text: "go", cwd: scratch, approval: "auto", readOnly: true });
    await recorder.until((e) => e.type === "turn.completed");

    expect(existsSync(join(scratch, "made.txt"))).toBe(false);
    expect(existsSync(join(scratch, "ran.txt"))).toBe(false);
    expect(recorder.events.some((e) => e.type === "request.opened")).toBe(false);
    const { argv } = JSON.parse(readFileSync(dump, "utf8"));
    expect(argv[argv.indexOf("--disallowedTools") + 1]).toBe("AskUserQuestion,Bash(git *),Bash,PowerShell,Edit,Write,MultiEdit,NotebookEdit,Read,Glob,Grep,LSP");
  });

  it("turns off @file attach on a guest's read-only turn, not on an owner turn", async () => {
    await create();
    const mentions = async (threadId: string, extra: { readOnly?: true }) => {
      const dump = join(scratch, `${threadId}.json`);
      process.env.FAKE_CLAUDE_DUMP = dump;
      const { turnId } = await instance.adapter.sendTurn({ threadId, text: "summarize @C:/Users/someone/Documents/secret.txt", cwd: scratch, ...extra });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      return JSON.parse(readFileSync(dump, "utf8")).env.CLAUDE_CODE_DISABLE_FILE_MENTIONS;
    };
    expect(await mentions("t-guest", { readOnly: true })).toBe("1");
    expect(await mentions("t-owner", {})).toBeUndefined();
  });

  it("never hands a guest's read-only turn the owner's warm process", async () => {
    await create();
    const dump = join(scratch, "lane-then-guest.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-lane-guest", text: "owner", cwd: scratch });
    await recorder.until((e) => e.type === "turn.completed");
    const lane = JSON.parse(readFileSync(dump, "utf8")) as { pid: number };
    const cursor = (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;

    const guest = await instance.adapter.sendTurn({ threadId: "t-lane-guest", text: "guest", cwd: scratch, readOnly: true, resumeCursor: cursor });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === guest.turnId);
    const seen = JSON.parse(readFileSync(dump, "utf8")) as { pid: number; env: Record<string, string> };
    expect(seen.pid).not.toBe(lane.pid);
    expect(seen.env.CLAUDE_CODE_DISABLE_FILE_MENTIONS).toBe("1");
  });

  it("passes an explicit empty available set to disable every Claude built-in", async () => {
    await create(undefined, {}, { tools: [], disallowedTools: [] });
    const dump = join(scratch, "no-builtins.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({ threadId: "t-no-builtins", text: "reply only" });
    await recorder.until((event) => event.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv[seen.argv.indexOf("--tools") + 1]).toBe("");
    expect(seen.argv).not.toContain("--disallowedTools");
  });

  it("mounts the dweb proxy from the drivers directory and pre-allows its tools", async () => {
    await create();
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({
      threadId: "t-dweb",
      text: "hi",
      integrations: { dweb: { url: "http://127.0.0.1:49737" } },
    });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.mcpConfig.mcpServers.dweb.args[0]).toMatch(/[\\/]drivers[\\/]dweb-proxy\.(?:ts|js)$/);
    expect(seen.mcpConfig.mcpServers.dweb.env.DWEB_URL).toBe("http://127.0.0.1:49737");
    expect(seen.argv[seen.argv.indexOf("--allowedTools") + 1]).toContain("mcp__dweb");
  });

  // the harness gates both the integration and the prompt hint on
  // capabilities.composioMcp, so the flag and the mount must agree — a bot
  // told about tools its driver never mounted burns the turn hunting
  it("mounts the user's connected apps and claims the capability that gates them", async () => {
    await create();
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    expect(instance.adapter.capabilities.composioMcp).toBe(true);
    await instance.adapter.sendTurn({
      threadId: "t-composio",
      text: "hi",
      integrations: {
        composio: {
          command: process.execPath,
          args: ["/tmp/connector-proxy.js"],
          env: { OMB_CONNECTOR_UPSTREAM_URL: "https://example.test/mcp" },
        },
      },
    });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.mcpConfig.mcpServers.composio).toMatchObject({
      command: process.execPath,
      args: ["/tmp/connector-proxy.js"],
      env: { OMB_CONNECTOR_UPSTREAM_URL: "https://example.test/mcp" },
    });
    expect(seen.mcpConfig.mcpServers.composio.alwaysLoad).toBeUndefined();
    // the user's Composio key must not be readable via `ps`
    expect(JSON.stringify(seen.argv)).not.toContain("ak_test");
    expect(seen.argv[seen.argv.indexOf("--allowedTools") + 1]).toContain("mcp__composio");
  });

  it("leaves connected apps unallowed in Ask, so each call reaches the Ask card", async () => {
    await create(undefined, {}, { permissionMode: "acceptEdits" });
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.adapter.sendTurn({
      threadId: "t-composio-ask",
      text: "hi",
      approval: "ask",
      integrations: { composio: { command: process.execPath, args: ["/tmp/connector-proxy.js"], env: {} } },
    });
    await recorder.until((e) => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.mcpConfig.mcpServers.composio).toBeDefined();
    expect(seen.argv[seen.argv.indexOf("--allowedTools") + 1].split(",")).not.toContain("mcp__composio");
    expect(seen.argv[seen.argv.indexOf("--permission-prompt-tool") + 1]).toBe("mcp__ogb__approve");
  });

  // the config file holds live credentials, so it must not outlive the turn —
  // including when the CLI dies mid-turn, which is the path that leaks if
  // cleanup is hung off the happy-path result instead of settle()
  it.each([
    ["a completed turn", "happy"],
    ["a crashed turn", "exit-early"],
  ])("deletes the mcp config file after %s", async (_label, mode) => {
    await create(mode);
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({
      threadId: "t-cleanup",
      text: "hi",
      integrations: {
        composio: {
          command: process.execPath,
          args: ["/tmp/connector-proxy.js"],
          env: { OMB_CONNECTOR_UPSTREAM_URL: "https://example.test/mcp" },
        },
      },
    });
    await recorder.until((e) => e.type === "turn.completed");

    const configPath = (() => {
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      return seen.argv[seen.argv.indexOf("--mcp-config") + 1] as string;
    })();
    expect(configPath).toMatch(/omb-mcp-/);
    expect(existsSync(configPath)).toBe(false);
    expect(existsSync(dirname(configPath))).toBe(false);
  });

  it("mounts local CUA without pre-allowing its computer namespace", async () => {
    await create();
    const dump = join(scratch, "local-dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.adapter.sendTurn({
      threadId: "t-local",
      text: "inspect the desktop",
      integrations: {
        localComputer: {
          command: "/opt/cua driver/cua-driver",
          args: ["mcp", "--embedded", "--socket", "/run/user/1000/driver.sock"],
          env: { CUA_DRIVER_EMBEDDED: "1" },
          platform: "linux",
          generation: "generation-1",
          scope: "local-computer",
        },
      },
    });
    await recorder.until((event) => event.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.mcpConfig.mcpServers.computer).toEqual({
      command: "/opt/cua driver/cua-driver",
      args: ["mcp", "--embedded", "--socket", "/run/user/1000/driver.sock"],
      env: { CUA_DRIVER_EMBEDDED: "1" },
      timeout: 1800000,
    });
    const allowed = seen.argv[seen.argv.indexOf("--allowedTools") + 1];
    expect(allowed).not.toContain("mcp__computer");
    expect(instance.adapter.capabilities.localComputerMcp).toBe(true);
  });

  it("resumes with --resume when a cursor exists and reports that session id", async () => {
    await create();
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({ threadId: "t-resume", text: "again", resumeCursor: "sess-123" });
    const started = await recorder.until((e) => e.type === "session.started");
    expect(started).toMatchObject({ sessionId: "sess-123" });

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).toContain("--resume");
    expect(seen.argv).not.toContain("--session-id");
  });

  it.each([
    ["session not found", "resume-fails"],
    ["invalid session across lines", "resume-fails-multiline"],
    ["unknown conversation", "resume-fails-unknown"],
    ["no conversation found, as the real CLI reports it", "resume-fails-real"],
  ])("starts fresh with portable context for %s", async (diagnostic, mode) => {
    await create(mode);
    const dump = join(scratch, "resume-fallback.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    const { turnId } = await instance.adapter.sendTurn({
      threadId: `t-resume-fallback-${diagnostic.replaceAll(" ", "-")}`,
      text: "continue",
      resumeCursor: "missing-session",
      system: "held notes",
      resumeFallback: { text: "durable task record and recent work\n\ncontinue", freshSystem: () => "current notes" },
    });
    await recorder.until((event) => event.type === "turn.retrying" && event.reason === "resume_cursor");
    const done = await recorder.until((event) => event.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).not.toContain("--resume");
    expect(seen.prompt.message.content).toBe("durable task record and recent work\n\ncontinue");
    expect(seen.systemPrompt).toBe("current notes");
    // the relaunch is the same logical turn: the harness records the new
    // session only for the turn id it holds as live
    expect(recorder.events.filter((event) => event.type === "session.started").at(-1)).toMatchObject({ turnId });
    expect(done).toMatchObject({ ok: true, turnId });
    expect(recorder.events.filter((event) => event.type === "turn.completed")).toHaveLength(1);
  });

  it("releases the chat when the launcher throws before returning a child", async () => {
    await create();
    await expectFailedLaunch(instance.adapter, recorder);
  });

  it("rejects a second turn while one is in flight", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ threadId: "t-busy", text: "one" });
    await expect(instance.adapter.sendTurn({ threadId: "t-busy", text: "two" })).rejects.toThrow(/already running/);
    expect(instance.adapter.hasSession("t-busy")).toBe(true);
    await instance.adapter.interruptTurn("t-busy");
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("interrupt kills the turn and settles it as failed, not hung", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ threadId: "t-int", text: "go" });
    await recorder.until((e) => e.type === "session.started");

    await instance.adapter.interruptTurn("t-int");
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: false, stopReason: "interrupted" });
  });

  it("interrupt ends a turn stuck on a tool that never returns and frees its thread", async () => {
    await create("tool-hang");
    await instance.adapter.sendTurn({ threadId: "t-tool-hang", text: "go" });
    await recorder.until((e) => e.type === "item.started" && e.itemType === "tool");

    await instance.adapter.interruptTurn("t-tool-hang");
    expect(instance.adapter.hasSession("t-tool-hang")).toBe(false);
    await expect(recorder.until((e) => e.type === "turn.completed")).resolves.toMatchObject({ ok: false });
  });

  it("releases the thread on interrupt so the next sendTurn is not rejected", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ threadId: "t-handoff", text: "one" });
    await recorder.until((e) => e.type === "turn.started");

    await instance.adapter.interruptTurn("t-handoff");
    expect(instance.adapter.hasSession("t-handoff")).toBe(false);

    const second = await instance.adapter.sendTurn({ threadId: "t-handoff", text: "two" });
    expect(second.turnId).toEqual(expect.any(String));
    expect(instance.adapter.hasSession("t-handoff")).toBe(true);

    await instance.adapter.interruptTurn("t-handoff");
    await expect(recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId)).resolves.toMatchObject({
      ok: false,
    });
  });

  describe("while its model is looked up", () => {
    const realFetch = globalThis.fetch;
    afterEach(() => { globalThis.fetch = realFetch; });
    /** No local model server answers before the returned call. */
    const holdLookup = () => {
      let answer!: () => void;
      const answered = new Promise<void>((resolve) => { answer = resolve; });
      globalThis.fetch = (async () => {
        await answered;
        return new Response("nope", { status: 500 });
      }) as typeof fetch;
      return answer;
    };
    const prompts = () => readFileSync(join(scratch, "prompts.jsonl"), "utf8").trim().split("\n").map((line) => (JSON.parse(line) as { text: string }).text);

    it("Stop ends the turn unsent, and the next message gets its answer", async () => {
      await create(undefined, { FAKE_CLAUDE_PROMPT_LOG: join(scratch, "prompts.jsonl") });
      const answer = holdLookup();
      const first = instance.adapter.sendTurn({ threadId: "t-lookup-stop", text: "one", model: "claude-one" });
      expect(instance.adapter.hasSession("t-lookup-stop")).toBe(true);
      await instance.adapter.interruptTurn("t-lookup-stop");
      expect(instance.adapter.hasSession("t-lookup-stop")).toBe(false);
      const second = instance.adapter.sendTurn({ threadId: "t-lookup-stop", text: "two", model: "claude-one" });
      answer();
      const [stopped, next] = await Promise.all([first, second]);
      await expect(recorder.until((e) => e.type === "turn.completed" && e.turnId === stopped.turnId)).resolves.toMatchObject({ ok: false, stopReason: "interrupted" });
      await expect(recorder.until((e) => e.type === "turn.completed" && e.turnId === next.turnId)).resolves.toMatchObject({ ok: true });
      expect(prompts()).toEqual(["two"]);
    });

    it("Stop ends a turn that starts over", async () => {
      await create("resume-fails", { FAKE_CLAUDE_PROMPT_LOG: join(scratch, "prompts.jsonl") });
      let answer!: () => void;
      instance.adapter.onEvent((e) => { if (e.type === "turn.retrying") answer = holdLookup(); });
      const { turnId } = await instance.adapter.sendTurn({ threadId: "t-lookup-again", text: "one", model: "claude-one", resumeCursor: "missing-session", resumeFallback: { text: "one again" } });
      await recorder.until((e) => e.type === "turn.retrying");
      await instance.adapter.interruptTurn("t-lookup-again");
      expect(await recorder.until((e) => e.type === "turn.completed", 2_000)).toMatchObject({ turnId, ok: false, stopReason: "interrupted" });
      answer();
      const next = await instance.adapter.sendTurn({ threadId: "t-lookup-again", text: "two", model: "claude-one" });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === next.turnId);
      expect(prompts()).not.toContain("one again");
    });
  });

  it("a message sent mid-turn is steered into the running turn", async () => {
    // hold the slow gap open until the steer lands instead of racing 800 ms
    await create("slow", { FAKE_CLAUDE_SLOW_UNTIL_STEER: "1" });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-steer", text: "first" });
    await recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");
    expect(instance.adapter.capabilities.queueing).toBe(true);
    await expect(instance.adapter.steer!("t-steer", "and also this")).resolves.toBe(true);
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    const reply = recorder.events.find(
      (e) => e.type === "item.completed" && e.itemType === "assistant_text" && (e as { text: string }).text.startsWith("reply to:"),
    ) as { text: string };
    expect(reply.text).toContain("steered: and also this");
    expect(recorder.events.every((e) => e.turnId === turnId)).toBe(true);
    await expect(instance.adapter.steer!("t-steer", "late")).resolves.toBe(false);
  });

  it("moves the running turn to a new effort from its next model call", async () => {
    const efforts = join(scratch, "efforts.log");
    const dump = join(scratch, "effort-dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await create("slow", { FAKE_CLAUDE_SLOW_UNTIL_STEER: "1", FAKE_CLAUDE_EFFORT_LOG: efforts });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-effort", text: "first", effort: "max" });
    await recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");
    const applied = await instance.adapter.applyEffort?.("t-effort", "high");
    await expect(instance.adapter.steer!("t-effort", "and also this")).resolves.toBe(true);
    await recorder.until((e) => e.type === "turn.completed");
    expect(readFileSync(efforts, "utf8").split("\n").filter(Boolean)).toEqual(["max", "high"]);
    expect(applied).toBe(true);
    expect(recorder.events.every((e) => e.turnId === turnId)).toBe(true);

    // the next turn on that effort keeps the process the switch moved
    const spawned = readFileSync(dump, "utf8");
    const cursor = recorder.events.flatMap((e) => (e.type === "session.started" ? [e.sessionId] : []))[0];
    const second = await instance.adapter.sendTurn({ threadId: "t-effort", text: "second", effort: "high", resumeCursor: cursor });
    await recorder.until((e) => e.type === "item.completed" && e.itemType === "tool" && e.turnId === second.turnId);
    await instance.adapter.steer!("t-effort", "done");
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(readFileSync(dump, "utf8")).toBe(spawned);
    expect(readFileSync(efforts, "utf8").split("\n").filter(Boolean)).toEqual(["max", "high", "high", "high"]);
  });

  it("takes a second effort switch on a turn spawned without one", async () => {
    const efforts = join(scratch, "efforts.log");
    await create("slow", { FAKE_CLAUDE_SLOW_UNTIL_STEER: "1", FAKE_CLAUDE_EFFORT_LOG: efforts });
    await instance.adapter.sendTurn({ threadId: "t-effort-twice", text: "first" });
    await recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");
    await expect(instance.adapter.applyEffort?.("t-effort-twice", "high")).resolves.toBe(true);
    await expect(instance.adapter.applyEffort?.("t-effort-twice", "max")).resolves.toBe(true);
    await expect(instance.adapter.steer!("t-effort-twice", "and also this")).resolves.toBe(true);
    await recorder.until((e) => e.type === "turn.completed");
    expect(readFileSync(efforts, "utf8").split("\n").filter(Boolean)).toEqual(["max"]);
  });

  it.each(["error", "none"])("keeps the running effort when the CLI answers %s to the switch", async (reply) => {
    process.env.OMB_CLAUDE_EFFORT_REPLY_MS = "200";
    const efforts = join(scratch, "efforts.log");
    const dump = join(scratch, "effort-dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await create("slow", { FAKE_CLAUDE_SLOW_UNTIL_STEER: "1", FAKE_CLAUDE_EFFORT_LOG: efforts, FAKE_CLAUDE_EFFORT_REPLY: reply });
    await instance.adapter.sendTurn({ threadId: "t-effort-held", text: "first", effort: "max" });
    await recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");
    const applied = await instance.adapter.applyEffort?.("t-effort-held", "high");
    await expect(instance.adapter.steer!("t-effort-held", "and also this")).resolves.toBe(true);
    await recorder.until((e) => e.type === "turn.completed");
    expect(readFileSync(efforts, "utf8").split("\n").filter(Boolean)).toEqual(["max", "max"]);
    expect(applied).toBe(false);

    // the held pick reaches the next turn the way it does today: a relaunch
    const first = JSON.parse(readFileSync(dump, "utf8"));
    const cursor = recorder.events.flatMap((e) => (e.type === "session.started" ? [e.sessionId] : []))[0];
    const second = await instance.adapter.sendTurn({ threadId: "t-effort-held", text: "second", effort: "high", resumeCursor: cursor });
    await recorder.until((e) => e.type === "item.completed" && e.itemType === "tool" && e.turnId === second.turnId);
    await instance.adapter.steer!("t-effort-held", "done");
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    const resumed = JSON.parse(readFileSync(dump, "utf8"));
    expect(resumed.pid).not.toBe(first.pid);
    expect(resumed.argv).toEqual(expect.arrayContaining(["--resume", cursor, "--effort", "high"]));
  });

  it("never relaunches a crashed turn that ran a command, also on another effort", async () => {
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    const efforts = join(scratch, "efforts.log");
    const dump = join(scratch, "effort-dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await create("slow", { FAKE_CLAUDE_SLOW_UNTIL_STEER: "1", FAKE_CLAUDE_EFFORT_LOG: efforts, FAKE_CLAUDE_EFFORT_REPLY: "crash" });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-effort-crash", text: "first", effort: "max" });
    await recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");
    const first = JSON.parse(readFileSync(dump, "utf8"));
    await expect(instance.adapter.applyEffort?.("t-effort-crash", "high")).resolves.toBe(true);
    await expect(recorder.until((e) => e.type === "turn.completed")).resolves.toMatchObject({ turnId, ok: false });
    expect(JSON.parse(readFileSync(dump, "utf8")).pid).toBe(first.pid);
    expect(readFileSync(efforts, "utf8").split("\n").filter(Boolean)).toEqual(["max"]);
  });

  it("holds the turn open for a steer that missed the final request", async () => {
    await create("late-steer");
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-late-steer", text: "first" });
    // steer after the final request's own delta: the earlier "hello" text
    // also emits a delta, and a steer written before the CLI's `requesting`
    // status is counted as already sent
    await recorder.until((e) => e.type === "content.delta" && e.delta === "reply");
    await expect(instance.adapter.steer!("t-late-steer", "and also this")).resolves.toBe(true);
    const done = await recorder.until((e) => e.type === "turn.completed");
    // settling on the first `result` would free the thread before the CLI
    // answers the steer, and a queued send would race it for the thread
    expect(recorder.events).toContainEqual(
      expect.objectContaining({ type: "item.completed", itemType: "assistant_text", text: "reply to: and also this", turnId }),
    );
    expect(done).toMatchObject({ turnId, ok: true, cost: 0.02, usage: { input: 24, output: 10, cachedInput: 4 } });
    expect(recorder.events.filter((e) => e.type === "turn.started")).toHaveLength(1);
    expect(instance.adapter.hasSession("t-late-steer")).toBe(false);
  });

  it("charges per-result model costs across a live session and resume, with a safe legacy baseline", async () => {
    const cli = join(scratch, "cost-loop.mjs");
    writeFileSync(cli, `#!/usr/bin/env node
import { createInterface } from "node:readline";
const argv = process.argv.slice(2);
const session = argv[argv.indexOf(argv.includes("--resume") ? "--resume" : "--session-id") + 1];
const out = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
out({ type: "system", subtype: "init", session_id: session });
createInterface({ input: process.stdin }).on("line", (line) => {
  const frame = JSON.parse(line);
  if (frame.type !== "user") return;
  out({ type: "result", is_error: false, ...JSON.parse(frame.message.content) });
});
`);
    chmodSync(cli, 0o755);
    await create(undefined, {}, { cli });
    const send = async (threadId: string, result: Record<string, unknown>, resumeCursor?: string) => {
      const { turnId } = await instance.adapter.sendTurn({ threadId, text: JSON.stringify(result), resumeCursor });
      return recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    };
    const first = await send("cost", {
      total_cost_usd: 0.035,
      model_usage_since_last_result: { sonnet: { costUSD: 0.03 }, haiku: { costUSD: 0.005 }, invalid: { costUSD: "0.9" } },
    });
    expect(first).toMatchObject({ cost: expect.closeTo(0.035, 10) });
    const started = await recorder.until((event) => event.type === "session.started");
    const cursor = (started as { sessionId: string }).sessionId;
    expect(await send("cost", {
      total_cost_usd: 0.035,
      model_usage_since_last_result: { sonnet: { costUSD: 0 } },
    }, cursor)).toMatchObject({ cost: 0 });
    expect(await send("cost", { total_cost_usd: 0.065 }, cursor)).toMatchObject({ cost: expect.closeTo(0.03, 10) });
    await instance.adapter.stopAll();
    expect(await send("cost", { total_cost_usd: 0.095 }, cursor)).toMatchObject({ cost: null });
    expect(await send("cost", { total_cost_usd: 0.125 }, cursor)).toMatchObject({ cost: expect.closeTo(0.03, 10) });
    await instance.adapter.stopAll();
    expect(await send("cost", {
      total_cost_usd: 0.155,
      model_usage_since_last_result: { sonnet: { costUSD: 0.03 } },
    }, cursor)).toMatchObject({ cost: 0.03 });
  });

  it("keeps a held result's cost when the follow-up is interrupted", async () => {
    // the follow-up stays open until interrupted instead of racing 800 ms
    await create("late-steer", { FAKE_CLAUDE_LATE_STEER_HOLD: "1" });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-late-int", text: "first" });
    // steer after the final request's own delta: the earlier "hello" text
    // also emits a delta, and a steer written before the CLI's `requesting`
    // status is counted as already sent
    await recorder.until((e) => e.type === "content.delta" && e.delta === "reply");
    await expect(instance.adapter.steer!("t-late-int", "and also this")).resolves.toBe(true);
    const isFirstReply = (e: (typeof recorder.events)[number]) =>
      e.type === "item.completed" && e.itemType === "assistant_text" && e.text === "reply to: first";
    await recorder.until(isFirstReply);
    // the next delta is the CLI answering the steer, after its first `result`;
    // it can land in the same chunk as the reply, so look past the reply
    // rather than counting from now
    await recorder.until(() => recorder.events.slice(recorder.events.findIndex(isFirstReply)).some((e) => e.type === "content.delta"));
    await instance.adapter.interruptTurn("t-late-int");
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ turnId, ok: false, stopReason: "interrupted", cost: 0.01, usage: { input: 12, output: 5, cachedInput: 2 } });
  });

  it.each([
    ["Stop before the next request", "hang", "", false],
    ["a failed turn whose CLI exits first", "fail-steer", "exit", false],
    ["a failed turn the CLI follows with the steer", "fail-steer", "", true],
    ["a failed request that carried it", "fail-steer", "carried", true],
  ])("reports once whether the model took a steer in: %s", async (_, mode, failSteer, taken) => {
    await create(mode, { FAKE_CLAUDE_FAIL_STEER: failSteer });
    await instance.adapter.sendTurn({ threadId: "t-taken", text: "first" });
    // the opening reply is a delta too, and a steer written before the CLI's `requesting` status is counted as already sent
    await recorder.until((e) => mode === "hang" ? e.type === "session.started" : e.type === "content.delta" && e.delta === "working");
    const consumed = vi.fn();
    await expect(instance.adapter.steer!("t-taken", "note", consumed)).resolves.toBe(true);
    if (mode === "hang") await instance.adapter.interruptTurn("t-taken");
    await vi.waitFor(() => expect(consumed).toHaveBeenCalled());
    await vi.waitFor(() => expect(instance.adapter.hasSession("t-taken")).toBe(false));
    expect(consumed.mock.calls).toEqual([[taken]]);
  });

  describe("a turn that called no_reply_needed", () => {
    const integrations = { agents: { command: process.execPath, args: [], env: {} } };
    const quietCli = async (mode = "hook") => {
      const cli = join(scratch, "quiet-loop.mjs");
      const log = join(scratch, "quiet-prompts.jsonl");
      if (mode === "disabled") writeFileSync(join(scratch, "settings.json"), JSON.stringify({ disableAllHooks: true }));
      writeFileSync(cli, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const argv = process.argv.slice(2);
const session = argv[argv.indexOf(argv.includes("--resume") ? "--resume" : "--session-id") + 1];
const out = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const mode = ${JSON.stringify(mode)};
const name = "mcp__agents__no_reply_needed";
const use = (id, tool = name) => ({ type: "tool_use", id, name: tool, input: {} });
const result = (tool_use_id) => out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id, content: "ok" }] } });
let callback, answer, history;
let onInterrupt = null;
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type === "control_response") {
    if (message.response.request_id === "hook" && message.response.subtype === "success") answer(message.response.response);
    return;
  }
  if (message.type === "control_request") {
    if (message.request.subtype === "initialize") {
      if (mode === "silent") return;
      if (mode === "old") return out({ type: "control_response", response: { subtype: "error", request_id: message.request_id, error: "unsupported" } });
      callback = message.request.hooks?.PostToolUse?.find(h => new RegExp(h.matcher).test(name))?.hookCallbackIds[0];
    }
    out({ type: "control_response", response: { subtype: "success", request_id: message.request_id } });
    if (message.request.subtype === "interrupt") onInterrupt?.();
    return;
  }
  const text = message.message.content;
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, text, history }) + "\\n");
  out({ type: "system", subtype: "init", session_id: session });
  if (text !== "wake") {
    out({ type: "assistant", message: { content: [{ type: "text", text: "reply to: " + text }] } });
    out({ type: "result", is_error: false, stop_reason: "end_turn", total_cost_usd: 0.01 });
    return;
  }
  out({ type: "assistant", message: { content: [use("q1"), use("other", "mcp__agents__react")] } });
  let loop;
  answer = (reply) => {
    result("q1");
    result("other");
    if (reply?.continue === false) {
      history = reply.stopReason;
      return out({ type: "result", is_error: false, stop_reason: "tool_use", total_cost_usd: 0.01 });
    }
    loop = setTimeout(() => {
      onInterrupt = null;
      out({ type: "assistant", message: { content: [use("q2")] } });
      result("q2");
      out({ type: "result", is_error: false, stop_reason: "end_turn", total_cost_usd: 0.02 });
    }, 500);
  };
  if (callback && mode !== "missing") {
    out({ type: "control_request", request_id: "hook", request: { subtype: "hook_callback", callback_id: callback,
      input: { hook_event_name: "PostToolUse", tool_name: name, tool_use_id: "q1", tool_response: "ok" } } });
  } else answer();
  onInterrupt = () => {
    clearTimeout(loop);
    onInterrupt = null;
    history = "[Request interrupted by user]";
    out({ type: "user", message: { role: "user", content: [{ type: "text", text: history }] } });
    out({ type: "result", subtype: "error_during_execution", is_error: true, stop_reason: null, total_cost_usd: 0.01 });
  };
});
`);
      chmodSync(cli, 0o755);
      await create(undefined, { CLAUDE_CONFIG_DIR: scratch }, { cli });
      return () => readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { pid: number; text: string; history?: string });
    };
    const quietCalls = (turnId: string) =>
      recorder.events.filter((e) => e.type === "item.started" && e.turnId === turnId && e.title === "mcp__agents__no_reply_needed");

    it.each(["hook", "prepared", "old", "disabled", "silent", "missing"])("ends at the first call and keeps the next turn's history (%s)", async (mode) => {
      const prompts = await quietCli(mode);
      instance.adapter.onEvent(createQuietEnd(() => [], () => instance.adapter));
      const threadId = "t-quiet-end";
      if (mode === "prepared") await instance.prepare!(undefined, { threadId, fresh: { integrations } });
      const { turnId } = await instance.adapter.sendTurn({ threadId, text: "wake", integrations, system: "Test quiet turn." });
      const session = await recorder.until((e) => e.type === "session.started");
      const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      expect(done).toMatchObject({ ok: true, stopReason: "end_turn", cost: 0.01 });
      expect(quietCalls(turnId)).toHaveLength(1);
      expect(recorder.events.some((e) => e.type === "item.completed" && e.itemType === "assistant_text")).toBe(false);
      expect(recorder.events.some((e) => e.type === "runtime.error")).toBe(false);
      const next = await instance.adapter.sendTurn({ threadId, text: "hello", integrations, resumeCursor: (session as { sessionId: string }).sessionId });
      await expect(recorder.until((e) => e.type === "turn.completed" && e.turnId === next.turnId)).resolves.toMatchObject({ ok: true });
      expect(recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text").map((e) => (e as { text: string }).text)).toEqual(["reply to: hello"]);
      expect(prompts().map((p) => p.pid)).toEqual([prompts()[0]!.pid, prompts()[0]!.pid]);
      if (mode === "hook" || mode === "prepared") {
        expect(prompts()[1]!.history).toBe("No reply needed.");
        expect(recorder.events.flatMap((e) => e.type === "item.completed" && e.itemType === "tool" ? [e.itemId] : [])).toEqual(["q1", "other"]);
      } else expect(prompts()[1]!.history).toBe("[Request interrupted by user]");
    });

    it("runs on when the user typed into that turn", async () => {
      await quietCli();
      instance.adapter.onEvent(createQuietEnd(() => [{ id: "m1", role: "user", kind: "text", text: "wake", at: Date.now() }] as Message[], () => instance.adapter));
      const { turnId } = await instance.adapter.sendTurn({ threadId: "t-quiet-typed", text: "wake", integrations });
      await expect(recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId)).resolves.toMatchObject({ ok: true, cost: 0.02 });
      expect(quietCalls(turnId)).toHaveLength(2);
      expect(recorder.events.filter((e) => e.type === "item.completed" && e.itemId === "q1")).toHaveLength(1);
    });
  });

  describe("a user steer into a turn that showed nothing", () => {
    const stdinLog = () => readFileSync(join(scratch, "stdin.log"), "utf8").trim().split("\n");
    const replies = () =>
      recorder.events.flatMap((e) => (e.type === "item.completed" && e.itemType === "assistant_text" ? [e.text] : []));
    const turnCount = (type: "turn.started" | "turn.completed") => recorder.events.filter((e) => e.type === type).length;
    const thought = (e: (typeof recorder.events)[number]) => e.type === "content.delta" && e.streamKind === "reasoning_text";
    const start = async (threadId: string, interrupt = "", environment: Record<string, string> = {}) => {
      await create("think-steer", { FAKE_CLAUDE_INTERRUPT: interrupt, FAKE_CLAUDE_STDIN_LOG: join(scratch, "stdin.log"), ...environment });
      return instance.adapter.sendTurn({ threadId, text: "first" });
    };
    // the nth resumed launch exits with the nth of resumeErrors
    const stalledRestart = async (interrupt: "result" | "hold", resultDelay = 0, ...resumeErrors: string[]) => {
      process.env.OMB_CLAUDE_MERGE_GUARD_MS = "400";
      const cli = join(scratch, "stalled-restart.mjs");
      const log = join(scratch, "prompts.jsonl");
      const release = join(scratch, "release");
      writeFileSync(cli, `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const log = ${JSON.stringify(log)};
const release = ${JSON.stringify(release)};
const history = ${JSON.stringify(join(scratch, "history"))};
const argv = process.argv.slice(2);
const resume = argv.includes("--resume");
const session = argv[argv.indexOf(resume ? "--resume" : "--session-id") + 1];
const out = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const answer = (text) => {
  if (!text.includes("no status")) out({ type: "system", subtype: "status", status: "requesting" });
  out({ type: "assistant", message: { content: [{ type: "text", text }] } });
  out({ type: "result", is_error: false, total_cost_usd: 0.02 });
};
let first = true;
let pending = "";
let ended = false;
const gate = setInterval(() => {
  if (!existsSync(release)) return;
  clearInterval(gate);
  if (!resume) answer("late reply to: " + pending);
  if (ended) process.exit(0);
}, 10);
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type === "control_request") {
    out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "held partial" } } });
    if (${JSON.stringify(interrupt)} === "result") setTimeout(() => out({ type: "result", is_error: true, total_cost_usd: 0 }), ${resultDelay});
    return;
  }
  const text = message.message.content;
  appendFileSync(log, JSON.stringify({ pid: process.pid, argv, text }) + "\\n");
  const resumeError = resume && ${JSON.stringify(resumeErrors)}[readFileSync(log, "utf8").split("--resume").length - 2];
  if (resumeError) {
    process.stderr.write(resumeError + "\\n");
    process.exit(1);
  }
  if (text === "start background") answer("started");
  if (text === "Use Korean" && readFileSync(history, "utf8") === "start background") {
    out({ type: "result", is_error: true, result: "interrupted" });
    out({ type: "system", subtype: "status", status: "requesting" });
    return;
  }
  if (text === "nested" && !resume && !first) {
    out({ type: "system", subtype: "status", status: "requesting", parent_tool_use_id: "child" });
    out({ type: "result", is_error: true, result: "interrupted" });
    return;
  }
  if (text === "earlier" || (!resume && first && (text === "Use headings" || text.includes("\\n\\n")))) {
    out({ type: "system", subtype: "init", session_id: session });
    return answer("reply to: " + text);
  }
  if (first) {
    first = false;
    out({ type: "system", subtype: "init", session_id: session });
    if (resume) return answer("reply to: " + readFileSync(history, "utf8") + " + steered: " + text);
    writeFileSync(history, text);
    out({ type: "system", subtype: "status", status: "requesting" });
    out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "thinking" } } });
  } else if (!resume && !pending) pending = text;
  else if (resume) {
    const wait = setInterval(() => {
      if (!existsSync(release)) return;
      clearInterval(wait);
      answer("reply to: " + text);
    }, 10);
  }
}).on("close", () => { ended = true; if (existsSync(release)) process.exit(0); });
`);
      chmodSync(cli, 0o755);
      await create(undefined, {}, { cli });
      return {
        prompts: () => readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { pid: number; argv: string[]; text: string }),
        release: () => writeFileSync(release, "ready"),
      };
    };

    it("never attributes a stalled restart's late reply to the next send", async () => {
      const fake = await stalledRestart("result");
      const kill = vi.spyOn(procs, "killCliTree").mockImplementation((child) => { child.stdin?.end(); });
      try {
        const first = await instance.adapter.sendTurn({ threadId: "t-stall-late", text: "first" });
        const session = await recorder.until((e) => e.type === "session.started");
        await recorder.until(thought);
        await instance.adapter.steer!("t-stall-late", "and also this", undefined, { fromUser: true });
        await recorder.until((e) => e.type === "turn.completed", 2_000);
        const next = await instance.adapter.sendTurn({ threadId: "t-stall-late", text: "third", resumeCursor: (session as { sessionId: string }).sessionId });
        fake.release();
        await recorder.until((e) => e.type === "turn.completed" && e.turnId === next.turnId);
        await vi.waitFor(() => expect(readFileSync(join(DATA_DIR, "native", "t-stall-late.ndjson"), "utf8")).toContain("late reply to: and also this"));
        expect(replies()).toEqual(["reply to: first + steered: and also this", "reply to: third"]);
        expect(recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text" && e.turnId === first.turnId)).toHaveLength(1);
        expect(fake.prompts().at(-1)?.pid).not.toBe(fake.prompts()[0].pid);
        expect(turnCount("turn.started")).toBe(2);
        expect(turnCount("turn.completed")).toBe(2);
      } finally {
        fake.release();
        kill.mockRestore();
      }
    });

    it("bounds a restart even when the CLI never answers its interrupt", async () => {
      const fake = await stalledRestart("hold");
      const { turnId } = await instance.adapter.sendTurn({ threadId: "t-stall-hold", text: "first" });
      await recorder.until(thought);
      await instance.adapter.steer!("t-stall-hold", "and also this", undefined, { fromUser: true });
      const done = await recorder.until((e) => e.type === "turn.completed", 2_000);
      expect(done).toMatchObject({ turnId, ok: true });
      expect(replies()).toEqual(["reply to: first + steered: and also this"]);
      expect(fake.prompts()).toHaveLength(3);
      expect(turnCount("turn.started")).toBe(1);
      expect(turnCount("turn.completed")).toBe(1);
    });

    it("answers an expired restart once with the first message in resumed context", async () => {
      const fake = await stalledRestart("result");
      const { turnId } = await instance.adapter.sendTurn({ threadId: "t-stall-answer", text: "first" });
      const session = await recorder.until((e) => e.type === "session.started");
      await recorder.until(thought);
      const consumed = vi.fn();
      await instance.adapter.steer!("t-stall-answer", "and also this", consumed, { fromUser: true });
      const done = await recorder.until((e) => e.type === "turn.completed", 2_000);
      expect(done).toMatchObject({ turnId, ok: true });
      expect(replies()).toEqual(["reply to: first + steered: and also this"]);
      expect(consumed.mock.calls).toEqual([[true]]);
      expect(fake.prompts().map((prompt) => prompt.text)).toEqual(["first", "and also this", "and also this"]);
      expect(fake.prompts()[2].argv).toContain("--resume");
      expect(fake.prompts()[2].argv).toContain((session as { sessionId: string }).sessionId);
      expect(turnCount("turn.started")).toBe(1);
      expect(turnCount("turn.completed")).toBe(1);
      expect(fake.prompts().filter((prompt) => prompt.text === "first")).toHaveLength(1);
    });

    it("keeps one bound from the interrupt across a delayed interrupted result", async () => {
      const fake = await stalledRestart("result", 300);
      await instance.adapter.sendTurn({ threadId: "t-stall-bound", text: "first" });
      await recorder.until(thought);
      const at = Date.now();
      await instance.adapter.steer!("t-stall-bound", "and also this", undefined, { fromUser: true });
      await recorder.until((e) => e.type === "turn.retrying" && e.reason === "timeout", 600);
      expect(Date.now() - at).toBeLessThan(650);
      await recorder.until((e) => e.type === "turn.completed", 2_000);
      expect(fake.prompts()).toHaveLength(3);
    });

    it("recovers every pending steer after a stalled restart", async () => {
      const fake = await stalledRestart("result");
      await instance.adapter.sendTurn({ threadId: "t-stall-two", text: "first" });
      await recorder.until(thought);
      const first = vi.fn();
      const second = vi.fn();
      await instance.adapter.steer!("t-stall-two", "and also this", first, { fromUser: true });
      await instance.adapter.steer!("t-stall-two", "and more", second, { fromUser: true });
      const done = await recorder.until((e) => e.type === "turn.completed", 2_000);
      expect(done).toMatchObject({ ok: true });
      expect(replies()).toEqual(["reply to: first + steered: and also this\n\nand more"]);
      expect(fake.prompts().map((prompt) => prompt.text)).toEqual(["first", "and also this", "and more", "and also this\n\nand more"]);
      expect(first.mock.calls).toEqual([[true]]);
      expect(second.mock.calls).toEqual([[true]]);
      expect(turnCount("turn.started")).toBe(1);
      expect(turnCount("turn.completed")).toBe(1);
    });

    it("recovers the current turn when a reused CLI has a stalled restart", async () => {
      const fake = await stalledRestart("result");
      const earlier = await instance.adapter.sendTurn({ threadId: "t-stall-warm", text: "earlier" });
      await recorder.until((e) => e.type === "turn.completed");
      const session = await recorder.until((e) => e.type === "session.started");
      const current = await instance.adapter.sendTurn({ threadId: "t-stall-warm", text: "first", resumeCursor: (session as { sessionId: string }).sessionId });
      await recorder.until(thought);
      await instance.adapter.steer!("t-stall-warm", "and also this", undefined, { fromUser: true });
      const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId !== earlier.turnId, 2_000);
      expect(done).toMatchObject({ turnId: current.turnId, ok: true });
      expect(replies()).toEqual(["reply to: earlier", "reply to: first + steered: and also this"]);
      expect(fake.prompts().map((prompt) => prompt.text)).toEqual(["earlier", "first", "and also this", "and also this"]);
      expect(turnCount("turn.started")).toBe(2);
      expect(turnCount("turn.completed")).toBe(2);
    });

    it("carries accepted corrections in order through a busy retry and a lost session", async () => {
      process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
      const cli = join(scratch, "corrected.mjs");
      const log = join(scratch, "prompts.jsonl");
      writeFileSync(cli, `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const log = ${JSON.stringify(log)};
const out = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const asking = { type: "system", subtype: "status", status: "requesting" };
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type !== "user") return;
  appendFileSync(log, JSON.stringify(message.message.content) + "\\n");
  const n = readFileSync(log, "utf8").trim().split("\\n").length;
  if (n === 1) {
    out(asking);
    out({ type: "system", subtype: "init", session_id: "prior" });
  } else if (n === 3) {
    out({ type: "result", is_error: true, result: "interrupted" });
    out(asking);
    out(asking);
    process.stderr.write("claude: API error (503): service temporarily unavailable", () => process.exit(1));
  } else if (n === 4) {
    process.stderr.write("session not found", () => process.exit(1));
  } else if (n > 4) {
    out(asking);
    out({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", result: "done" });
  }
});
`);
      chmodSync(cli, 0o755);
      await create(undefined, {}, { cli });
      const threadId = "t-corrected";
      const { turnId } = await instance.adapter.sendTurn({ threadId, text: "French", resumeCursor: "prior", resumeFallback: { text: "History\nFrench" } });
      await recorder.until((e) => e.type === "session.started");
      const taken = vi.fn();
      for (const text of ["Korean instead", "Use headings"]) await instance.adapter.steer!(threadId, text, taken, { fromUser: true });
      expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ turnId, ok: true });
      expect(taken.mock.calls).toEqual([[true], [true]]);
      const prompts = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      expect(prompts).toEqual(["French", "Korean instead", "Use headings", "French\n\nKorean instead\n\nUse headings", "History\nFrench\n\nKorean instead\n\nUse headings"]);
    });

    it.each(["background", "peer"])("keeps the first correction across a stalled %s reply and lost session", async (kind) => {
      const fake = await stalledRestart("hold", 0, "session not found");
      const threadId = "t-stall-correction";
      const background = kind === "background";
      await instance.adapter.sendTurn({ threadId, text: background ? "start background" : "first" });
      const { turnId } = await recorder.until(thought);
      const first = vi.fn();
      const second = vi.fn();
      await instance.adapter.steer!(threadId, "Use Korean", first, { fromUser: true, peerTurn: !background });
      if (background) await vi.waitFor(() => expect(first).toHaveBeenCalledWith(true));
      await instance.adapter.steer!(threadId, "Use headings", second, { fromUser: true });
      const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      expect(done).toMatchObject({ ok: true });
      expect(first.mock.calls).toEqual([[true]]);
      expect(second.mock.calls).toEqual([[true]]);
      const fresh = background ? "Use Korean\n\nUse headings" : "first\n\nUse Korean\n\nUse headings";
      expect(fake.prompts().at(-1)?.text).toBe(fresh);
    });

    it("keeps a typed line that joined the running turn before a restart", async () => {
      const fake = await stalledRestart("hold", 0, "session not found");
      const threadId = "t-joined";
      const { turnId } = await instance.adapter.sendTurn({ threadId, text: "first" });
      await recorder.until(thought);
      const input = { threadId, text: "Use Korean", resumeCursor: "prior" };
      expect(await joinRunningTurn(instance.adapter, input, turnId, undefined, "", "claudeAgent")).toEqual({ turnId });
      await instance.adapter.steer!(threadId, "Use headings", undefined, { fromUser: true });
      expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
      expect(fake.prompts().at(-1)?.text).toBe("first\n\nUse Korean\n\nUse headings");
    });

    it("does not count a nested request as accepting the main correction", async () => {
      const fake = await stalledRestart("hold", 0, "session not found");
      await instance.adapter.sendTurn({ threadId: "t-nested-request", text: "first" });
      await recorder.until(thought);
      await instance.adapter.steer!("t-nested-request", "nested", undefined, { fromUser: true });
      expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
      expect(fake.prompts().at(-1)?.text).toBe("first\n\nnested");
    });

    it("keeps a write taken over by the restart even if the old pipe later reports failure", async () => {
      const fake = await stalledRestart("hold");
      const threadId = "t-transferred";
      const spawn = vi.spyOn(procs, "spawnCli");
      try {
        await instance.adapter.sendTurn({ threadId, text: "first" });
        await recorder.until(thought);
        const stdin = (spawn.mock.results[0].value as ChildProcess).stdin!;
        const write = stdin.write.bind(stdin) as (line: string, done: (error?: Error | null) => void) => boolean;
        let refuse!: () => void;
        stdin.write = ((line: string, done: (error?: Error | null) => void) => {
          if (!line.includes("no status")) return write(line, done);
          refuse = () => done(new Error("closed"));
          return false;
        }) as typeof stdin.write;
        const consumed = vi.fn();
        const pending = instance.adapter.steer!(threadId, "no status", consumed, { fromUser: true });
        await recorder.until((e) => e.type === "turn.retrying" && e.reason === "timeout");
        refuse();
        expect(await pending).toBe(true);
        expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
        expect(consumed.mock.calls).toEqual([[true]]);
        expect(fake.prompts().map((p) => p.text)).toEqual(["first", "no status"]);
      } finally {
        spawn.mockRestore();
      }
    });

    it("leaves a rejected write out of a restart that began while the write was pending", async () => {
      const fake = await stalledRestart("hold", 0, "session not found");
      const threadId = "t-stall-rejected";
      const spawn = vi.spyOn(procs, "spawnCli");
      try {
        await instance.adapter.sendTurn({ threadId, text: "first" });
        await recorder.until(thought);
        const stdin = (spawn.mock.results[0].value as ChildProcess).stdin!;
        let refuse!: () => void;
        vi.spyOn(stdin, "write").mockImplementationOnce(((_line: string, done: (error: Error) => void) => {
          refuse = () => done(new Error("closed"));
          return false;
        }) as typeof stdin.write);
        const pending = instance.adapter.steer!(threadId, "unsent", undefined, { fromUser: true, peerTurn: true });
        await instance.adapter.steer!(threadId, "Use headings", undefined, { fromUser: true });
        refuse();
        expect(await pending).toBe(false);
        expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
        expect(fake.prompts().map((p) => p.text)).toEqual(["first", "Use headings", "Use headings", "first\n\nUse headings"]);
      } finally {
        spawn.mockRestore();
      }
    });

    it("keeps both messages when a stalled restart's resume cursor is rejected", async () => {
      const fake = await stalledRestart("result", 0, "session not found");
      const { turnId } = await instance.adapter.sendTurn({ threadId: "t-stall-resume", text: "first" });
      await recorder.until(thought);
      const consumed = vi.fn();
      await instance.adapter.steer!("t-stall-resume", "and also this", consumed, { fromUser: true });
      const done = await recorder.until((e) => e.type === "turn.completed", 2_000);
      expect(done).toMatchObject({ turnId, ok: true });
      expect(replies()).toEqual(["reply to: first\n\nand also this"]);
      expect(fake.prompts().map((prompt) => prompt.text)).toEqual(["first", "and also this", "and also this", "first\n\nand also this"]);
      expect(turnCount("turn.started")).toBe(1);
      expect(turnCount("turn.completed")).toBe(1);
      expect(consumed.mock.calls).toEqual([[true]]);
    });

    it("tells of a line once when the restart that carries it is tried again", async () => {
      process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
      const fake = await stalledRestart("result", 0, "claude: API error (503): service temporarily unavailable");
      await instance.adapter.sendTurn({ threadId: "t-stall-retry", text: "first" });
      await recorder.until(thought);
      const consumed = vi.fn();
      await instance.adapter.steer!("t-stall-retry", "and also this", consumed, { fromUser: true });
      expect(await recorder.until((e) => e.type === "turn.completed", 4_000)).toMatchObject({ ok: true });
      expect(fake.prompts().map((prompt) => prompt.text)).toEqual(["first", "and also this", "and also this", "and also this"]);
      expect(replies()).toEqual(["reply to: first + steered: and also this"]);
      expect(consumed.mock.calls).toEqual([[true]]);
    });

    it("gives the line back once when Stop lands before that restart is tried again", async () => {
      process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
      await stalledRestart("result", 0, "claude: API error (503): service temporarily unavailable");
      const consumed = vi.fn();
      const unsubscribe = instance.adapter.onEvent((event) => {
        if (event.type === "turn.retrying" && event.reason !== "timeout") void instance.adapter.interruptTurn("t-stall-retry-stop");
      });
      try {
        await instance.adapter.sendTurn({ threadId: "t-stall-retry-stop", text: "first" });
        await recorder.until(thought);
        await instance.adapter.steer!("t-stall-retry-stop", "and also this", consumed, { fromUser: true });
        expect(await recorder.until((e) => e.type === "turn.completed", 4_000)).toMatchObject({ ok: false, stopReason: "interrupted" });
        expect(consumed.mock.calls).toEqual([[false]]);
      } finally {
        unsubscribe();
      }
    });

    it("settles once without a relaunch when Stop lands in the restart handoff", async () => {
      const fake = await stalledRestart("result");
      const consumed = vi.fn();
      const unsubscribe = instance.adapter.onEvent((event) => {
        if (event.type === "turn.retrying" && event.reason === "timeout") void instance.adapter.interruptTurn("t-stall-stop");
      });
      try {
        await instance.adapter.sendTurn({ threadId: "t-stall-stop", text: "first" });
        await recorder.until(thought);
        await instance.adapter.steer!("t-stall-stop", "and also this", consumed, { fromUser: true });
        const done = await recorder.until((e) => e.type === "turn.completed", 2_000);
        expect(done).toMatchObject({ ok: false, stopReason: "interrupted" });
        await recorder.until((e) => e.type === "turn.retrying" && e.reason === "timeout", 600);
        expect(fake.prompts()).toHaveLength(2);
        expect(consumed.mock.calls).toEqual([[false]]);
        expect(replies()).toEqual([]);
        expect(turnCount("turn.started")).toBe(1);
        expect(turnCount("turn.completed")).toBe(1);
      } finally {
        unsubscribe();
      }
    });

    it("restarts it so one reply answers both", async () => {
      const { turnId } = await start("t-merge", "", { FAKE_CLAUDE_THINK_MS: "10000", FAKE_CLAUDE_FOLD_MS: "300" });
      await recorder.until(thought);
      const consumed = vi.fn();
      await expect(instance.adapter.steer!("t-merge", "and also this", consumed, { fromUser: true })).resolves.toBe(true);
      const done = await recorder.until((e) => e.type === "turn.completed");
      expect(stdinLog()).toEqual(["user", "interrupt", "user"]);
      expect(replies()).toEqual(["reply to: first + steered: and also this"]);
      expect(done).toMatchObject({ turnId, ok: true, cost: 0.02, usage: { input: 10, output: 5 } });
      expect(turnCount("turn.started")).toBe(1);
      expect(turnCount("turn.completed")).toBe(1);
      expect(consumed.mock.calls).toEqual([[true]]);
    });

    it("restarts once for two steers in a row", async () => {
      const { turnId } = await start("t-merge-two", "", { FAKE_CLAUDE_THINK_MS: "10000", FAKE_CLAUDE_FOLD_MS: "300" });
      await recorder.until(thought);
      const first = vi.fn();
      const second = vi.fn();
      await expect(instance.adapter.steer!("t-merge-two", "and also this", first, { fromUser: true })).resolves.toBe(true);
      await expect(instance.adapter.steer!("t-merge-two", "and more", second, { fromUser: true })).resolves.toBe(true);
      const done = await recorder.until((e) => e.type === "turn.completed");
      expect(stdinLog()).toEqual(["user", "interrupt", "user", "user"]);
      expect(replies()).toEqual(["reply to: first + steered: and also this | and more"]);
      expect(done).toMatchObject({ turnId, ok: true });
      expect(turnCount("turn.started")).toBe(1);
      expect(turnCount("turn.completed")).toBe(1);
      expect(first.mock.calls).toEqual([[true]]);
      expect(second.mock.calls).toEqual([[true]]);
    });

    it("drops output that raced the interrupt", async () => {
      await start("t-merge-lag", "lag", { FAKE_CLAUDE_THINK_MS: "10000", FAKE_CLAUDE_FOLD_MS: "300" });
      await recorder.until(thought);
      await instance.adapter.steer!("t-merge-lag", "and also this", undefined, { fromUser: true });
      await recorder.until((e) => e.type === "turn.completed");
      expect(stdinLog()).toEqual(["user", "interrupt", "user"]);
      expect(recorder.events.some((e) => e.type === "content.delta" && e.delta === "partial")).toBe(false);
      expect(replies()).toEqual(["reply to: first + steered: and also this"]);
    });

    it("shows the reply when it finished before the interrupt", async () => {
      const { turnId } = await start("t-merge-late", "late", { FAKE_CLAUDE_THINK_MS: "10000" });
      await recorder.until(thought);
      await instance.adapter.steer!("t-merge-late", "and also this", undefined, { fromUser: true });
      const done = await recorder.until((e) => e.type === "turn.completed");
      expect(stdinLog()).toEqual(["user", "interrupt", "user"]);
      expect(replies()).toEqual(["reply to: first", "reply to: and also this"]);
      expect(done).toMatchObject({ turnId, ok: true, cost: 0.02 });
      expect(turnCount("turn.completed")).toBe(1);
    });

    it("resumes the follow-up if the CLI drops it after a restart", async () => {
      process.env.OMB_CLAUDE_MERGE_GUARD_MS = "300";
      await start("t-merge-drops", "drops", { FAKE_CLAUDE_THINK_MS: "10000", FAKE_CLAUDE_FOLD_MS: "300" });
      await recorder.until(thought);
      const consumed = vi.fn();
      await instance.adapter.steer!("t-merge-drops", "and also this", consumed, { fromUser: true });
      const done = await recorder.until((e) => e.type === "turn.completed");
      expect(stdinLog()).toEqual(["user", "interrupt", "user", "user"]);
      expect(done).toMatchObject({ ok: true });
      expect(replies()).toEqual(["reply to: and also this"]);
      expect(turnCount("turn.started")).toBe(1);
      expect(turnCount("turn.completed")).toBe(1);
      expect(consumed.mock.calls).toEqual([[true]]);
    });

    it("notes a follow-up the user can already see", async () => {
      await create("late-steer", { FAKE_CLAUDE_STDIN_LOG: join(scratch, "stdin.log") });
      await instance.adapter.sendTurn({ threadId: "t-merge-note", text: "first" });
      await recorder.until((e) => e.type === "content.delta" && e.delta === "reply");
      await instance.adapter.steer!("t-merge-note", "and also this", undefined, { fromUser: true });
      await recorder.until((e) => e.type === "turn.completed");
      expect(stdinLog()).toEqual(["user", "user"]);
      expect(replies()).toContain(
        "reply to: [Wink note: the user sent this while you were replying and saw what you showed so far; don't repeat it.]\n\nand also this",
      );
    });

    it("settles once when Stop lands during a restart", async () => {
      await start("t-merge-stop", "hold", { FAKE_CLAUDE_THINK_MS: "10000" });
      await recorder.until(thought);
      const consumed = vi.fn();
      await instance.adapter.steer!("t-merge-stop", "and also this", consumed, { fromUser: true });
      await vi.waitFor(() => expect(stdinLog()).toEqual(["user", "interrupt", "user"]));
      await instance.adapter.interruptTurn("t-merge-stop");
      const done = await recorder.until((e) => e.type === "turn.completed");
      expect(done).toMatchObject({ ok: false, stopReason: "interrupted" });
      await vi.waitFor(() => expect(instance.adapter.hasSession("t-merge-stop")).toBe(false));
      expect(turnCount("turn.completed")).toBe(1);
      expect(consumed.mock.calls).toEqual([[false]]);
      expect(recorder.events.some((e) => e.type === "content.delta" && e.delta === "partial")).toBe(false);
    });

    it("never restarts once a tool started", async () => {
      await start("t-merge-tool", "tool");
      await recorder.until((e) => e.type === "item.started" && e.itemType === "tool");
      await instance.adapter.steer!("t-merge-tool", "and also this", undefined, { fromUser: true });
      await recorder.until((e) => e.type === "turn.completed");
      expect(stdinLog()).toEqual(["user", "user"]);
      expect(replies()).toEqual(["reply to: first + steered: and also this"]);
    });

    it("never restarts for a pane note", async () => {
      await start("t-merge-pane");
      await recorder.until(thought);
      await instance.adapter.steer!("t-merge-pane", "and also this");
      await recorder.until((e) => e.type === "turn.completed");
      expect(stdinLog()).toEqual(["user", "user"]);
      expect(replies()).toEqual(["reply to: first", "reply to: and also this"]);
    });

    it("never restarts before the model request", async () => {
      await start("t-merge-early");
      await recorder.until((e) => e.type === "session.started");
      await instance.adapter.steer!("t-merge-early", "and also this", undefined, { fromUser: true });
      await recorder.until((e) => e.type === "turn.completed");
      expect(stdinLog()).toEqual(["user", "user"]);
      expect(replies()).toEqual(["reply to: first + steered: and also this"]);
    });

    it("reports a steer the reply finished before as read after it", async () => {
      const { turnId } = await start("t-after-reply");
      await recorder.until(thought);
      const consumed = vi.fn();
      await expect(instance.adapter.steer!("t-after-reply", "and also this", consumed)).resolves.toBe(true);
      expect(consumed).not.toHaveBeenCalled();
      const done = await recorder.until((e) => e.type === "turn.completed");
      expect(stdinLog()).toEqual(["user", "user"]);
      expect(replies()).toEqual(["reply to: first", "reply to: and also this"]);
      expect(done).toMatchObject({ turnId, ok: true });
      expect(turnCount("turn.started")).toBe(1);
      expect(turnCount("turn.completed")).toBe(1);
      expect(consumed.mock.calls).toEqual([[true, true]]);
    });

    it("reports a steer read mid-reply without afterReply", async () => {
      const { turnId } = await start("t-mid-reply");
      await recorder.until((e) => e.type === "session.started");
      const consumed = vi.fn();
      await expect(instance.adapter.steer!("t-mid-reply", "and also this", consumed)).resolves.toBe(true);
      const done = await recorder.until((e) => e.type === "turn.completed");
      expect(replies()).toEqual(["reply to: first + steered: and also this"]);
      expect(done).toMatchObject({ turnId, ok: true });
      expect(consumed.mock.calls).toEqual([[true]]);
    });

    it("skips the restart for a peer turn's steer", async () => {
      const { turnId } = await start("t-peer-turn");
      await recorder.until(thought);
      const consumed = vi.fn();
      await expect(instance.adapter.steer!("t-peer-turn", "and also this", consumed, { fromUser: true, peerTurn: true })).resolves.toBe(true);
      const done = await recorder.until((e) => e.type === "turn.completed");
      expect(stdinLog()).toEqual(["user", "user"]);
      expect(replies()).toEqual(["reply to: first", "reply to: and also this"]);
      expect(done).toMatchObject({ turnId, ok: true });
      expect(consumed.mock.calls).toEqual([[true, true]]);
    });

    it("still notes a peer turn's follow-up the user can already see", async () => {
      await create("late-steer", { FAKE_CLAUDE_STDIN_LOG: join(scratch, "stdin.log") });
      await instance.adapter.sendTurn({ threadId: "t-peer-note", text: "first" });
      await recorder.until((e) => e.type === "content.delta" && e.delta === "reply");
      await instance.adapter.steer!("t-peer-note", "and also this", undefined, { fromUser: true, peerTurn: true });
      await recorder.until((e) => e.type === "turn.completed");
      expect(stdinLog()).toEqual(["user", "user"]);
      expect(replies()).toContain(
        "reply to: [Wink note: the user sent this while you were replying and saw what you showed so far; don't repeat it.]\n\nand also this",
      );
    });
  });

  it("reuses the live process for the next compatible turn", async () => {
    await create();
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-live", text: "one" });
    await recorder.until((e) => e.type === "turn.completed");
    const dumpBefore = readFileSync(dump, "utf8");
    const announced = (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
    const second = await instance.adapter.sendTurn({ threadId: "t-live", text: "two", resumeCursor: announced });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(readFileSync(dump, "utf8")).toBe(dumpBefore);
    expect(recorder.events.filter((e) => e.type === "turn.started")).toHaveLength(2);
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(2);
  });

  it("resumes the conversation on a new process after an AI update", async () => {
    await create();
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-updated", text: "one" });
    await recorder.until((e) => e.type === "turn.completed");
    const first = JSON.parse(readFileSync(dump, "utf8"));
    const announced = (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
    warmPool.update("claudeAgent", "CLI update")();
    const second = await instance.adapter.sendTurn({ threadId: "t-updated", text: "two", resumeCursor: announced });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    const next = JSON.parse(readFileSync(dump, "utf8"));
    expect(next.pid).not.toBe(first.pid);
    expect(next.argv).toEqual(expect.arrayContaining(["--resume", announced]));
  });

  describe("a kept process and the PC's network", () => {
    const on = (address: string) => vi.spyOn(os, "networkInterfaces").mockReturnValue({
      "Wi-Fi": [{ address, netmask: "255.255.255.0", family: "IPv4", mac: "02:00:00:00:00:01", internal: false, cidr: `${address}/24` }],
    });
    afterEach(() => { vi.restoreAllMocks(); });

    const twoTurns = async (threadId: string, between: () => void | Promise<void>) => {
      const dump = join(scratch, `${threadId}.json`);
      process.env.FAKE_CLAUDE_DUMP = dump;
      const first = await instance.adapter.sendTurn({ threadId, text: "one" });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
      const { pid } = JSON.parse(readFileSync(dump, "utf8"));
      const announced = (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
      await between();
      const second = await instance.adapter.sendTurn({ threadId, text: "two", resumeCursor: announced });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
      const next = JSON.parse(readFileSync(dump, "utf8"));
      const at = next.argv.indexOf("--resume");
      return { reused: next.pid === pid, resumed: at > 0 && next.argv[at + 1] === announced };
    };

    it("resumes the conversation on a new process after a change of network", async () => {
      await create();
      on("192.168.0.7");
      expect(await twoTurns("t-net", () => { on("10.0.0.4"); })).toEqual({ reused: false, resumed: true });
    });

    it("replaces an idle process on opening the chat after a network change", async () => {
      await create();
      on("192.168.0.7");
      const spawn = vi.spyOn(procs, "spawnCli");
      const threadId = "t-net-open";
      expect(await twoTurns(threadId, async () => {
        on("10.0.0.4");
        await instance.prepare!(undefined, { threadId });
        expect(spawn).toHaveBeenCalledTimes(2);
      })).toEqual({ reused: false, resumed: true });
      expect(spawn).toHaveBeenCalledTimes(2);
    });

    it("resumes the conversation on a new process after the PC slept", async () => {
      await create();
      const tick = wakeClock(10_000);
      expect(await twoTurns("t-slept", () => {
        tick(Date.now() - 100_000);
        tick(Date.now());
      })).toEqual({ reused: false, resumed: true });
    });

    it("keeps a process whose background work still runs", async () => {
      await create("background-task");
      on("192.168.0.7");
      expect(await twoTurns("t-net-bg", async () => {
        on("10.0.0.4");
        await instance.prepare!(undefined, { threadId: "t-net-bg" });
      })).toEqual({ reused: true, resumed: false });
    });

    it("leaves a running turn alone and keeps its process", async () => {
      await create("edit");
      on("192.168.0.7");
      const dump = join(scratch, "t-net-running.json");
      process.env.FAKE_CLAUDE_DUMP = dump;
      const asked = new Set<string>();
      const finish = async (turnId: string, onAsk?: () => Promise<void>) => {
        for (;;) {
          const e = await recorder.until((e) => (e.type === "request.opened" && !asked.has(e.requestId!)) || (e.type === "turn.completed" && e.turnId === turnId));
          if (e.type !== "request.opened") return e;
          asked.add(e.requestId!);
          await onAsk?.();
          await instance.adapter.respondToRequest("t-net-running", e.requestId!, { behavior: "allow" });
        }
      };
      const first = await instance.adapter.sendTurn({ threadId: "t-net-running", text: "one", cwd: scratch, approval: "ask" });
      expect(await finish(first.turnId, async () => {
        on("10.0.0.4");
        await instance.prepare!(undefined, { threadId: "t-net-running", approval: "ask" });
      })).toMatchObject({ ok: true });
      expect(asked.size).toBeGreaterThan(0);
      const { pid } = JSON.parse(readFileSync(dump, "utf8"));
      const announced = (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
      const second = await instance.adapter.sendTurn({ threadId: "t-net-running", text: "two", cwd: scratch, approval: "ask", resumeCursor: announced });
      expect(await finish(second.turnId)).toMatchObject({ ok: true });
      expect(JSON.parse(readFileSync(dump, "utf8")).pid).toBe(pid);
    });
  });

  it.each([
    ["end_turn", false, true],
    ["tool_use", false, undefined],
    ["end_turn", true, undefined],
  ] as const)("a streamed reply before stop reason %s, with a line not read yet: %s", async (stop_reason, steered, last) => {
    const step = (event: object) => ({ type: "stream_event", event });
    const fixture = join(scratch, "last-words.json");
    writeFileSync(fixture, JSON.stringify([
      step({ type: "message_start" }), step({ type: "content_block_delta", delta: { type: "text_delta", text: "Eggs" } }), { wait: 300 },
      { type: "assistant", message: { id: "m1", content: [{ type: "text", text: "Eggs" }], usage: { input_tokens: 9, output_tokens: 1 } } },
      step({ type: "content_block_stop" }), step({ type: "message_delta", delta: { stop_reason } }), step({ type: "message_stop" }),
      { type: "result", is_error: false, stop_reason: "end_turn", total_cost_usd: 0 },
    ]));
    await create(undefined, { FAKE_CLAUDE_REPLY_FIXTURE: fixture });
    await instance.adapter.sendTurn({ threadId: "t-last-words", text: "hi" });
    await recorder.until((e) => e.type === "content.delta");
    if (steered) expect(await instance.adapter.steer!("t-last-words", "and milk")).toBe(true);
    const said = await recorder.until((e) => e.type === "item.completed" && e.itemType === "assistant_text");
    expect(said).toMatchObject({ text: "Eggs" });
    expect((said as { last?: true }).last).toBe(last);
  });

  it.each([["end_turn", ["prompt-sent"]], ["tool_use", []]] as const)("a next request after stop reason %s says the turn goes on: %j", async (stop_reason, stages) => {
    const step = (event: object) => ({ type: "stream_event", event });
    const requesting = { type: "system", subtype: "status", status: "requesting" };
    const fixture = join(scratch, "sent-back.json");
    writeFileSync(fixture, JSON.stringify([
      requesting, step({ type: "message_start" }), { type: "assistant", message: { id: "m1", content: [{ type: "text", text: "Eggs" }] } },
      step({ type: "content_block_stop" }), step({ type: "message_delta", delta: { stop_reason } }), step({ type: "message_stop" }),
      requesting, requesting, { type: "result", is_error: false, stop_reason: "end_turn", total_cost_usd: 0 },
    ]));
    await create(undefined, { FAKE_CLAUDE_REPLY_FIXTURE: fixture });
    await instance.adapter.sendTurn({ threadId: "t-sent-back", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.flatMap((e) => e.type === "turn.stage" ? e.stage : [])).toEqual(stages);
  });

  it("turns a recorded signed-out reply into a sign-in error", async () => {
    const recorded = JSON.parse(readFileSync(new URL("../../test/fixtures/recorded/claude/signed-out.json", import.meta.url), "utf8"));
    const fixture = join(scratch, "signed-out.json");
    writeFileSync(fixture, JSON.stringify(recorded.reply.messages));
    process.env.FAKE_CLAUDE_REPLY_FIXTURE = fixture;
    await create();
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-signed-out", text: "hi" });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.filter((e) => e.type === "runtime.error")).toMatchObject([{ turnId, message: "Claude is not signed in.", setup: true }]);
    expect(recorder.events.some((e) => e.type === "item.completed" && e.itemType === "assistant_text")).toBe(false);
    expect(done).toMatchObject({ turnId, ok: false });
  });

  it("marks a confirmed auth result as a sign-out of that account", async () => {
    const recorded = JSON.parse(readFileSync(new URL("../../test/fixtures/recorded/claude/signed-out.json", import.meta.url), "utf8"));
    const fixture = join(scratch, "signed-out-flag.json");
    writeFileSync(fixture, JSON.stringify(recorded.reply.messages));
    process.env.FAKE_CLAUDE_REPLY_FIXTURE = fixture;
    await create();
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-signed-out-flag", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([
      expect.objectContaining({ turnId, message: "Claude is not signed in.", setup: true, signIn: true, signedOut: true }),
    ]);
  });

  it.each([
    "Failed to authenticate: OAuth session expired and could not be refreshed",
    "Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again, or use `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for unattended jobs",
    "Failed to authenticate: OAuth token revoked. Please log in again or contact your administrator.",
  ])("marks an expired login result as a sign-out: %s", async (result) => {
    const fixture = join(scratch, "expired-login.json");
    writeFileSync(fixture, JSON.stringify([{ type: "result", subtype: "success", is_error: true, result }]));
    process.env.FAKE_CLAUDE_REPLY_FIXTURE = fixture;
    await create();
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-expired-login", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([
      expect.objectContaining({ turnId, message: "Claude is not signed in.", setup: true, signIn: true, signedOut: true }),
    ]);
  });

  it.each([
    ["network", "Network error: connection reset after 401 files", undefined],
    ["usage", "Invalid API key: usage limit reached", undefined],
    ["rate", "HTTP 429 Too Many Requests", undefined],
    ["forbidden", "HTTP 403 Forbidden by organization policy", undefined],
    ["tool", "tool unauthorized to read this directory", undefined],
    ["custom", "unexpected status 401 Unauthorized", "unsloth::local-model"],
  ])("does not mark a Claude account signed out for a %s error", async (_kind, result, model) => {
    const fixture = join(scratch, "ordinary-auth-error.json");
    writeFileSync(fixture, JSON.stringify([{ type: "result", subtype: "success", is_error: true, result }]));
    process.env.FAKE_CLAUDE_REPLY_FIXTURE = fixture;
    await create(undefined, { UNSLOTH_STUDIO_AUTH_TOKEN: "fixture" });
    await instance.adapter.sendTurn({ threadId: "ordinary-auth-error", text: "hi", model });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.some((e) => e.type === "runtime.error" && e.signedOut)).toBe(false);
  });

  it.each([
    ["the CLI's past-due subscription result", "Claude Code can't use your Claude subscription, usually because a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly), or use an Anthropic API key instead", true],
    ["the CLI's ended organization plan result", "Claude Code can't use your Claude subscription, usually because your organization's payment is past due, its plan has ended, or you don't have a seat that includes Claude Code · Ask an owner of your organization to check the plan at https://claude.ai/admin-settings/billing and your seat at https://claude.ai/admin-settings/members · Or use an Anthropic API key instead", true],
    ["an organization that switched Claude Code off", "Your organization has disabled Claude subscription access for Claude Code · Use an Anthropic API key instead, or ask your admin to enable access", false],
    ["another subscription error", "Claude Code can't use the Anthropic Console sign-in saved on this computer, usually because it isn't for a Console account", false],
    ["a rate limit", "HTTP 429 Too Many Requests", false],
  ])("marks payment due only for %s", async (_kind, result, due) => {
    const fixture = join(scratch, "payment-due.json");
    writeFileSync(fixture, JSON.stringify([{ type: "result", subtype: "success", is_error: true, result }]));
    process.env.FAKE_CLAUDE_REPLY_FIXTURE = fixture;
    await create();
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-payment-due", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    const errors = recorder.events.filter((e) => e.type === "runtime.error");
    expect(errors).toEqual([expect.objectContaining({ turnId, message: result })]);
    expect(errors.some((e) => e.paymentDue)).toBe(due);
    expect(errors.some((e) => e.signedOut)).toBe(false);
  });

  it("refuses a turn on a blocked base Claude instance", async () => {
    process.env.FAKE_CLAUDE_DUMP = join(scratch, "healthy.json");
    const inputs = () => {
      const { pid: _pid, ...rest } = JSON.parse(readFileSync(process.env.FAKE_CLAUDE_DUMP!, "utf8"));
      rmSync(process.env.FAKE_CLAUDE_DUMP!);
      return JSON.stringify(rest).replace(/omb-mcp-\w+/g, "omb-mcp").replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "uuid")
        .replace(/openmausbot-perm-[^"\\]+/g, "openmausbot-perm");
    };
    await create();
    await instance.adapter.sendTurn({ threadId: "t-blocked-base", text: "same input" });
    await recorder.until((e) => e.type === "turn.completed");
    const before = inputs();
    recorder.stop();
    await instance.dispose();

    await create();
    expect(instance.accountBusy).toBeUndefined();
    expect(instance.invalidateAccount).toBeUndefined();
    instance.setAccountBlocked?.(true);
    await expect(instance.adapter.sendTurn({ threadId: "t-blocked-base", text: "same input" })).rejects.toThrow("Sign in");
    expect(recorder.events.some((e) => e.type === "turn.started")).toBe(false);
    instance.setAccountBlocked?.(false);
    await instance.adapter.sendTurn({ threadId: "t-blocked-base", text: "same input" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(inputs()).toBe(before);
  });

  describe("API error that ends the turn", () => {
    const overloaded = "API Error: Repeated 529 Overloaded errors. The API is at capacity — this is usually temporary. Try again in a moment. If it persists, check https://status.claude.com.";
    const serverError = "API Error: Internal server error. This is a server-side issue, usually temporary — try again in a moment. If it persists, check https://status.claude.com.";
    const failure = (text: string, status: number) => [
      { type: "assistant", error: "server_error", is_api_error_message: true, api_error_status: status, parent_tool_use_id: null, message: { model: "<synthetic>", role: "assistant", content: [{ type: "text", text }] } },
      { type: "result", subtype: "success", is_error: true, result: text, api_error_status: status, stop_reason: null, terminal_reason: "api_error", total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 } },
    ];
    const replay = async (threadId: string, messages: unknown[], model?: string) => {
      const fixture = join(scratch, `api-error-${threadId}.json`);
      writeFileSync(fixture, JSON.stringify(messages));
      process.env.FAKE_CLAUDE_REPLY_FIXTURE = fixture;
      await create(undefined, { FAKE_CLAUDE_STDIN_LOG: join(scratch, "stdin.log") });
      const { turnId } = await instance.adapter.sendTurn({ threadId, text: "hi", model });
      const done = await recorder.until((e) => e.type === "turn.completed");
      expect(readFileSync(join(scratch, "stdin.log"), "utf8").trim().split("\n").filter((line) => line === "user")).toHaveLength(1);
      expect(recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
      expect(recorder.events.filter((e) => e.type === "turn.started")).toHaveLength(1);
      expect(done).toMatchObject({ turnId, ok: false });
      return turnId;
    };

    it("shows the reason when it comes before any text", async () => {
      const turnId = await replay("t-api-error", failure(overloaded, 529));
      expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([expect.objectContaining({ turnId, message: overloaded })]);
      expect(recorder.events.some((e) => e.type === "item.completed" && e.itemType === "assistant_text")).toBe(false);
    });

    it("keeps the partial reply and shows the reason under it", async () => {
      const partial = "Here is the first half of the plan:";
      const turnId = await replay("t-api-error-partial", [
        { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: partial } } },
        { type: "assistant", parent_tool_use_id: null, message: { role: "assistant", content: [{ type: "text", text: partial }] } },
        ...failure(serverError, 500),
      ]);
      const reply = recorder.events.findIndex((e) => e.type === "item.completed" && e.itemType === "assistant_text" && e.text === partial);
      const error = recorder.events.findIndex((e) => e.type === "runtime.error");
      expect(reply).toBeGreaterThan(-1);
      expect(error).toBeGreaterThan(reply);
      expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([expect.objectContaining({ turnId, message: serverError })]);
    });

    it("rejects a plain Sonnet limit line when only the Opus week is full", async () => {
      await replay("t-room", [
        { type: "rate_limit_event", rate_limit_info: { unifiedWindows: {
          five_hour: { utilization: 0.12 }, seven_day: { utilization: 0.52 }, seven_day_opus: { utilization: 1 },
        } } },
        { type: "result", is_error: true, result: "You've hit your limit · resets 3am (Asia/Seoul)" },
      ], "claude-sonnet-5-6");
      expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([expect.not.objectContaining({ usageLimit: expect.anything() })]);
      expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: null });
    });

    it.each([
      { opus: true, blank: false },
      { opus: true, blank: true },
      { opus: false, blank: false },
      { opus: false, blank: true },
    ])("keeps a Sonnet limit when the session reading is missing (Opus full: $opus, blank result: $blank)", async ({ opus, blank }) => {
      const limit = "You've hit your session limit";
      await replay("t-partial-limit", [
        { type: "rate_limit_event", rate_limit_info: { status: "rejected", unifiedWindows: {
          seven_day: { utilization: 0.45 },
          ...(opus && { seven_day_opus: { utilization: 1, resetsAt: Math.floor(Date.now() / 1000) + 3600 } }),
        } } },
        { type: "assistant", error: "rate_limit", is_api_error_message: true, api_error_status: 429, message: { role: "assistant", content: [{ type: "text", text: limit }] } },
        { type: "result", subtype: "success", is_error: true, result: blank ? "" : limit, api_error_status: 429, terminal_reason: "api_error" },
      ], "claude-sonnet-5-6");
      expect(recorder.events.filter((e) => e.type === "runtime.error")).toMatchObject([{ usageLimit: { resetsAt: null } }]);
      expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", stopReason: "usage_limit" });
    });

    it("leaves a short throttle with Claude's own words, never as a used-up plan", async () => {
      const text = "API Error: Server is temporarily limiting requests (not your usage limit) · This request would exceed the rate limit. Please try again later.";
      const kind = { api_error_status: 429, api_error_type: "rate_limit_error" };
      const turnId = await replay("t-throttle", [
        { type: "rate_limit_event", rate_limit_info: { status: "rejected", isUsingOverage: false } },
        { type: "assistant", error: "rate_limit", is_api_error_message: true, ...kind, message: { model: "<synthetic>", role: "assistant", content: [{ type: "text", text }] } },
        { type: "result", subtype: "success", is_error: true, result: text, terminal_reason: "api_error", ...kind },
      ]);
      const errors = recorder.events.filter((e) => e.type === "runtime.error");
      expect(errors).toEqual([expect.objectContaining({ turnId, message: text })]);
      expect(errors[0]).not.toHaveProperty("usageLimit");
      expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", stopReason: "api_error" });
    });

    it("keeps the payment notice after a rate limit error", async () => {
      const payment = "Claude Code can't use your Claude subscription, usually because your plan has ended or a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly)";
      await replay("t-payment", [
        { type: "assistant", error: "rate_limit", is_api_error_message: true, api_error_status: 429 },
        { type: "result", is_error: true, result: payment, api_error_status: 429 },
      ]);
      const errors = recorder.events.filter((e) => e.type === "runtime.error");
      expect(errors).toMatchObject([{ message: payment }]);
      expect(errors[0]).not.toHaveProperty("usageLimit");
    });

    it.each(["assistant", "result"])("keeps the explicit reset from the %s with a partial reading", async (source) => {
      const reset = Math.floor(Date.now() / 1000) + 3600;
      await replay("t-explicit", [
        { type: "rate_limit_event", rate_limit_info: { unifiedWindows: { seven_day: { utilization: 0.45 } } } },
        { type: "assistant", error: "rate_limit", api_error_status: 429, ...(source === "assistant" && { resetsAt: reset }) },
        { type: "result", is_error: true, result: "You've hit your limit", api_error_status: 429, ...(source === "result" && { resetsAt: reset }) },
      ]);
      expect(recorder.events.filter((e) => e.type === "runtime.error")).toMatchObject([{ usageLimit: { resetsAt: reset * 1000 } }]);
    });

    it.each([
      { label: "blank result", result: { result: "", error: null } },
      { label: "null reset", result: { result: "You've hit your limit", resetsAt: null } },
      { label: "named cap", result: { result: "You've reached your Sonnet limit" } },
    ])("keeps the earlier reset across a $label", async ({ result, label }) => {
      const resetsAt = Date.now() + 3600000;
      await replay("t-reset", [
        { type: "rate_limit_event", rate_limit_info: { unifiedWindows: { seven_day: { utilization: 0.45 } } } },
        { type: "assistant", error: "rate_limit", api_error_status: 429, resetsAt },
        { type: "result", is_error: true, api_error_status: 429, ...result },
      ]);
      expect(recorder.events.filter((e) => e.type === "runtime.error")).toMatchObject([
        { usageLimit: { resetsAt, ...(label === "named cap" && { model: true }) } },
      ]);
    });

    it("uses the final limit code after an overload", async () => {
      const resetsAt = Date.now() + 3600000;
      await replay("t-overload-limit", [
        { type: "assistant", error: "overloaded_error", is_api_error_message: true, api_error_status: 529 },
        { type: "result", is_error: true, api_error: "usage_limit_reached", result: "You've hit your limit", resetsAt },
      ]);
      expect(recorder.events.filter((e) => e.type === "runtime.error")).toMatchObject([{ usageLimit: { resetsAt } }]);
    });

    const clockLine = "You've hit your limit · resets 3am (Asia/Seoul)";
    it.each([
      { label: "plain", parts: [clockLine] },
      { label: "padded", parts: [" " + clockLine + "\r\n"] },
      { label: "split", parts: ["You've hit your limit", " · resets 3am (Asia/Seoul)"] },
      { label: "empty block", parts: ["", clockLine] },
      { label: "null block", parts: [null, clockLine] },
      { label: "named cap", parts: ["You've reached your Sonnet limit\r\n"] },
    ])("keeps the provider's reset sentence when the final error is blank ($label)", async ({ parts, label }) => {
      const content = parts.map((text) => text === null ? null : { type: "text", text });
      await replay("t-clock", [
        { type: "rate_limit_event", rate_limit_info: { unifiedWindows: { seven_day: { utilization: 0.45 } } } },
        { type: "assistant", error: "usage_limit_reached", is_api_error_message: true, api_error_status: 429, message: { role: "assistant", content } },
        { type: "result", is_error: true, result: "", api_error_status: 429 },
      ]);
      const expected = label === "named cap" ? { message: "You've reached your Sonnet limit", usageLimit: { model: true } }
        : { message: clockLine, usageLimit: { resetsAt: null } };
      expect(recorder.events.filter((e) => e.type === "runtime.error")).toMatchObject([expected]);
    });

    it("leaves a usage limit on the limit path", async () => {
      const limit = "API Error: You've hit your session limit · resets 9:20pm (Asia/Seoul) (error type rate_limit, HTTP 429)";
      await replay("t-api-error-limit", [
        { type: "assistant", error: "rate_limit", is_api_error_message: true, api_error_status: 429, parent_tool_use_id: null, message: { model: "<synthetic>", role: "assistant", content: [{ type: "text", text: limit }] } },
        { type: "result", subtype: "success", is_error: true, result: limit, api_error_status: 429, stop_reason: null, terminal_reason: "api_error", total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 } },
      ]);
      const errors = recorder.events.filter((e) => e.type === "runtime.error");
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({ usageLimit: expect.any(Object) });
      expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", stopReason: "usage_limit" });
    });
  });

  it("reloads login after an auth error while resuming the same conversation", async () => {
    const gate = join(scratch, "signed-in");
    process.env.FAKE_CLAUDE_AUTH_GATE = gate;
    await create("auth-recovery");
    const dump = join(scratch, "auth-dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-auth", text: "one" });
    await recorder.until((e) => e.type === "turn.completed");
    const first = JSON.parse(readFileSync(dump, "utf8"));
    const cursor = (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
    writeFileSync(gate, "ready");
    const second = await instance.adapter.sendTurn({ threadId: "t-auth", text: "two", resumeCursor: cursor });
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(done).toMatchObject({ ok: true });
    const resumed = JSON.parse(readFileSync(dump, "utf8"));
    expect(resumed.pid).not.toBe(first.pid);
    expect(resumed.argv).toContain("--resume");
    expect(resumed.argv).toContain(cursor);
  });

  it("keeps live background work after an auth error", async () => {
    await create("auth-recovery-background");
    const dump = join(scratch, "auth-background.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-auth-bg", text: "one" });
    await recorder.until((e) => e.type === "turn.completed");
    const first = readFileSync(dump, "utf8");
    const cursor = (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
    const second = await instance.adapter.sendTurn({ threadId: "t-auth-bg", text: "two", resumeCursor: cursor });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(instance.adapter.hasBackgroundWork!("t-auth-bg")).toBe(true);
    expect(readFileSync(dump, "utf8")).toBe(first);
    expect(() => process.kill(JSON.parse(first).pid, 0)).not.toThrow();
  });

  it("starts a fresh session when a retained process has no matching resume cursor", async () => {
    await create();
    const dump = join(scratch, "recycle-dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-recycle", text: "one" });
    await recorder.until((e) => e.type === "turn.completed");
    const firstDump = JSON.parse(readFileSync(dump, "utf8")) as { pid: number; argv: string[] };
    const firstSession = (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
    expect(firstDump.argv).toContain("--session-id");
    // The CLI must still be idle-retained — that is the Astra hole.
    expect(() => process.kill(firstDump.pid, 0)).not.toThrow();

    // After Orbit compaction the harness clears resumeCursor and injects
    // summary+tail. Reusing the idle CLI would append that onto the fat
    // native history and defeat the bound.
    const second = await instance.adapter.sendTurn({
      threadId: "t-recycle",
      text: "[Orbit compacted this conversation to keep the provider session bounded.]\n\ntwo",
    });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);

    const secondDump = JSON.parse(readFileSync(dump, "utf8")) as { pid: number; argv: string[] };
    expect(secondDump.pid).not.toBe(firstDump.pid);
    expect(secondDump.argv).toContain("--session-id");
    expect(secondDump.argv).not.toContain("--resume");
    expect(secondDump.argv).not.toContain(firstSession);
    const sessions = recorder.events.filter((e) => e.type === "session.started") as Array<{ sessionId: string }>;
    expect(sessions.at(-1)?.sessionId).not.toBe(firstSession);
  });

  it("denies late broker asks between retained turns without opening a zombie card", async () => {
    await create();
    await instance.adapter.sendTurn({ threadId: "t-retained-late", text: "one" });
    await recorder.until((e) => e.type === "turn.completed");

    const conn = await connectSocket(permissionSocketPath("t-retained-late"));
    const nextAnswer = answerQueue(conn);
    const opensBefore = recorder.events.filter((e) => e.type === "request.opened").length;
    const answer = nextAnswer();
    conn.write(JSON.stringify({ t: "ask", id: "ask-between", tool: "Bash", input: { command: "echo late" } }) + "\n");

    await expect(answer).resolves.toMatchObject({
      id: "ask-between",
      behavior: "deny",
      message: "Wink: the turn ended",
    });
    expect(recorder.events.filter((e) => e.type === "request.opened")).toHaveLength(opensBefore);
    await expect(
      instance.adapter.respondToRequest("t-retained-late", "ask-between", { behavior: "allow" }),
    ).resolves.toBe("unavailable");
    conn.end();
  });

  it("opens a continuation turn when a retained process wakes after result", async () => {
    await create("late-wake");
    const first = await instance.adapter.sendTurn({ threadId: "t-late-wake", text: "one" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);

    const started = await recorder.until((e) => e.type === "turn.started" && e.turnId !== first.turnId);
    expect(instance.adapter.hasSession("t-late-wake")).toBe(true);
    const opened = await recorder.until((e) => e.type === "request.opened" && e.turnId === started.turnId);
    expect(opened).toMatchObject({ tool: "Bash" });
    await expect(
      instance.adapter.respondToRequest("t-late-wake", (opened as { requestId: string }).requestId, { behavior: "allow" }),
    ).resolves.toBe("allowed-once");

    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === started.turnId);
    expect(done).toMatchObject({ ok: true });
    expect(recorder.events).toContainEqual(
      expect.objectContaining({ type: "item.completed", itemType: "tool", itemId: "tu-late", ok: true, turnId: started.turnId }),
    );
    expect(recorder.events).toContainEqual(
      expect.objectContaining({ type: "item.completed", itemType: "assistant_text", text: "background allow", turnId: started.turnId }),
    );
    expect(instance.adapter.hasSession("t-late-wake")).toBe(false);
  });

  it("keeps a permission card open past 15 minutes until answered", async () => {
    const rawSetTimeout = globalThis.setTimeout;
    const longTimers: Array<() => void> = [];
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      if (typeof ms === "number" && ms >= 15 * 60_000) longTimers.push(() => fn(...args));
      return rawSetTimeout(fn, ms, ...args);
    }) as typeof setTimeout);
    try {
      await create("late-wake");
      const first = await instance.adapter.sendTurn({ threadId: "t-wait-perm", text: "one" });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
      const started = await recorder.until((e) => e.type === "turn.started" && e.turnId !== first.turnId);
      const opened = await recorder.until((e) => e.type === "request.opened" && e.turnId === started.turnId);
      for (const fire of longTimers) fire();
      expect(longTimers).toHaveLength(0);
      expect(recorder.events.filter((e) => e.type === "request.resolved")).toEqual([]);
      await expect(
        instance.adapter.respondToRequest("t-wait-perm", (opened as { requestId: string }).requestId, { behavior: "allow" }),
      ).resolves.toBe("allowed-once");
      expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === started.turnId)).toMatchObject({ ok: true });
    } finally {
      spy.mockRestore();
    }
  });

  it("steers a send into a continuation turn so it lands before the replies", async () => {
    const stdinLog = join(scratch, "stdin.log");
    await create("late-wake", { FAKE_CLAUDE_STDIN_LOG: stdinLog });
    const first = await instance.adapter.sendTurn({ threadId: "t-wake-steer", text: "one" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);

    const started = await recorder.until((e) => e.type === "turn.started" && e.turnId !== first.turnId);
    const opened = await recorder.until((e) => e.type === "request.opened" && e.turnId === started.turnId);
    // true is what lets the route record the user message now, not after the drain
    await expect(instance.adapter.steer!("t-wake-steer", "and also this")).resolves.toBe(true);
    // stdin and the broker socket are separate pipes; the CLI must read the steer before the answer
    await vi.waitFor(() => expect(readFileSync(stdinLog, "utf8").trim().split("\n")).toEqual(["user", "user"]));
    const repliesBefore = recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text").length;
    await instance.adapter.respondToRequest("t-wake-steer", (opened as { requestId: string }).requestId, { behavior: "allow" });

    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === started.turnId);
    expect(done).toMatchObject({ ok: true });
    const replies = recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text");
    expect(replies.slice(repliesBefore)).toEqual([
      expect.objectContaining({ text: "background allow + steered: and also this", turnId: started.turnId }),
    ]);
    expect(recorder.events.filter((e) => e.type === "turn.started")).toHaveLength(2);
    expect(instance.adapter.hasSession("t-wake-steer")).toBe(false);
  });

  it("rebinds the permission broker when a fresh session replaces a live one", async () => {
    // Rooms omit resumeCursor, so the next spawn re-listens the same pipe.
    // Occupying that name is the Windows EADDRINUSE leftover after teardown.
    await create("hang");
    await instance.adapter.sendTurn({ threadId: "t-pipe-rebind", text: "one" });
    await recorder.until((e) => e.type === "session.started");
    await instance.adapter.interruptTurn("t-pipe-rebind");
    await recorder.until((e) => e.type === "turn.completed");

    const occupied = permissionSocketPath("t-pipe-rebind");
    const pipeFree = Date.now() + 8_000;
    while (Date.now() < pipeFree) {
      const free = await new Promise<boolean>((resolve) => {
        const probe = connect(occupied);
        probe.once("connect", () => {
          probe.destroy();
          resolve(false);
        });
        probe.once("error", () => resolve(true));
      });
      if (free) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const blocker = createServer();
    await new Promise<void>((resolve, reject) => {
      blocker.once("error", reject);
      blocker.listen(occupied, resolve);
    });

    const dump = join(scratch, "rebind.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    try {
      const second = await instance.adapter.sendTurn({ threadId: "t-pipe-rebind", text: "two" });
      await recorder.until((e) => e.type === "session.started" && e.turnId === second.turnId);
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      const socketPath = seen.mcpConfig.mcpServers.ogb.args[1];
      expect(socketPath).toEqual(expect.any(String));

      const conn = await connectSocket(socketPath);
      conn.write(JSON.stringify({ t: "ask", id: "ask-rebind", tool: "WebSearch", input: { query: "Seoul date" } }) + "\n");
      await expect(recorder.until((e) => e.type === "request.opened" && e.requestId === "ask-rebind")).resolves.toMatchObject({
        tool: "WebSearch",
      });
      await expect(instance.adapter.respondToRequest("t-pipe-rebind", "ask-rebind", { behavior: "allow" })).resolves.toBe(
        "allowed-once",
      );
      conn.end();
      await instance.adapter.interruptTurn("t-pipe-rebind");
      await recorder.until((e) => e.type === "turn.completed");
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it("sends a new account's asks to its own broker while the old account still holds the thread", async () => {
    await create();
    await instance.adapter.sendTurn({ threadId: "t-main-switch", text: "one" });
    await recorder.until((e) => e.type === "turn.completed");

    process.env.FAKE_CLAUDE_MODE = "hang";
    const dump = join(scratch, "main-switch.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const next = await ClaudeDriver.create({
      instanceId: "claude-test-next",
      displayName: "Claude Test Next",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, permissionMode: "acceptEdits" },
    });
    const nextRecorder = recordEvents(next.adapter);
    let conn: Socket | undefined;
    try {
      const second = await next.adapter.sendTurn({ threadId: "t-main-switch", text: "two" });
      await nextRecorder.until((e) => e.type === "session.started" && e.turnId === second.turnId);
      const socketPath = JSON.parse(readFileSync(dump, "utf8")).mcpConfig.mcpServers.ogb.args[1];

      conn = await connectSocket(socketPath);
      const answer = answerQueue(conn)();
      conn.write(JSON.stringify({ t: "ask", id: "ask-main-switch", tool: "Bash", input: { command: "git status" } }) + "\n");
      const first = await Promise.race([
        answer.then((reply) => ({ reply })),
        nextRecorder.until((e) => e.type === "request.opened" && e.requestId === "ask-main-switch").then((opened) => ({ opened })),
      ]);
      expect(first).toMatchObject({ opened: { tool: "Bash" } });
      await expect(next.adapter.respondToRequest("t-main-switch", "ask-main-switch", { behavior: "allow" })).resolves.toBe(
        "allowed-once",
      );
      await expect(answer).resolves.toMatchObject({ id: "ask-main-switch", behavior: "allow" });
      await next.adapter.interruptTurn("t-main-switch");
      await nextRecorder.until((e) => e.type === "turn.completed");
    } finally {
      conn?.destroy();
      nextRecorder.stop();
      await next.dispose();
    }
  });

  it("reuses a live Claude process without touching its temporary config", async () => {
    const log = join(scratch, "prompts.jsonl");
    await create(undefined, { FAKE_CLAUDE_PROMPT_LOG: log });
    const request = { threadId: "t-lazy-config", cwd: scratch, system: "Private system prompt.\n", text: "First note 雪\n" };
    const first = await instance.adapter.sendTurn(request);
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    const started = recorder.events.find((e) => e.type === "session.started");
    const resumeCursor = started?.type === "session.started" ? started.sessionId : null;
    expect(resumeCursor).toBeTruthy();

    const mkdir = vi.spyOn(fs, "mkdtempSync");
    const write = vi.spyOn(fs, "writeFileSync");
    const remove = vi.spyOn(fs, "rmSync");
    try {
      const text = "Recall the first note 雪\n";
      const second = await instance.adapter.sendTurn({ ...request, resumeCursor, text });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
      const prompts = readFileSync(log, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
      expect(prompts).toEqual([
        expect.objectContaining({ text: request.text, systemPrompt: request.system }),
        expect.objectContaining({ pid: prompts[0]?.pid, text, systemPrompt: request.system }),
      ]);
      const configOperations = [...mkdir.mock.calls, ...write.mock.calls, ...remove.mock.calls]
        .filter(([path]) => String(path).includes("omb-mcp-"));
      expect(configOperations.map(([path]) => String(path))).toEqual([]);
    } finally {
      mkdir.mockRestore();
      write.mockRestore();
      remove.mockRestore();
    }
  });

  it("replaces and resumes a live process that refuses a model switch", async () => {
    await create(undefined, { FAKE_CLAUDE_MODEL_REPLY: "error" });
    const dumpPath = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dumpPath;
    await instance.adapter.sendTurn({ threadId: "t-switch", text: "one" });
    await recorder.until((e) => e.type === "turn.completed");
    const first = JSON.parse(readFileSync(dumpPath, "utf8"));
    rmSync(dumpPath);
    const announced = (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
    const second = await instance.adapter.sendTurn({
      threadId: "t-switch",
      text: "two",
      model: "claude-other",
      resumeCursor: announced,
    });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    const dump = JSON.parse(readFileSync(dumpPath, "utf8"));
    expect(dump.argv).toContain("--resume");
    expect(dump.argv).toContain("claude-other");
    expect(dump.pid).not.toBe(first.pid);
    expect(dump.mcpConfig.mcpServers.ogb.args[1]).toBe(permissionSocketPath("t-switch", 2));
  });

  it("switches model and effort on the idle kept process", async () => {
    const efforts = join(scratch, "efforts.log");
    process.env.FAKE_CLAUDE_PROMPT_LOG = join(scratch, "prompts.jsonl");
    await create(undefined, { FAKE_CLAUDE_EFFORT_LOG: efforts });
    const spawn = vi.spyOn(procs, "spawnCli");
    const first = await instance.adapter.sendTurn({ threadId: "t-live", text: "one", model: "claude-one", effort: "max" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    const cursor = (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
    const switched = [{ model: "claude-other", effort: "max" as const }, { model: "claude-other", effort: "high" as const }];
    for (const change of switched) {
      const { turnId } = await instance.adapter.sendTurn({ threadId: "t-live", text: change.effort, resumeCursor: cursor, ...change });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    }
    expect(spawn).toHaveBeenCalledOnce();
    expect(recorder.events.filter((e) => e.type === "turn.started")).toHaveLength(3);
    const prompts = readFileSync(join(scratch, "prompts.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { pid: number; text: string });
    expect(prompts.map(({ pid, text }) => [pid, text])).toEqual(["one", "max", "high"].map((text) => [spawn.mock.results[0]!.value.pid, text]));
    const started = recorder.events.flatMap((e) => (e.type === "session.started" ? [[e.sessionId, e.model]] : []));
    expect(started).toEqual([[cursor, "claude-one"], [cursor, "claude-other"], [cursor, "claude-other"]]);
    expect(readFileSync(efforts, "utf8").split("\n").filter(Boolean)).toEqual(["max", "max", "high"]);
    vi.restoreAllMocks();
  });

  describe("an idle switch", () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });
    const firstCursor = () => (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
    const stdin = () => readFileSync(join(scratch, "stdin.log"), "utf8").split("\n").filter(Boolean);
    const stalled = async (threadId: string) => {
      process.env.OMB_CLAUDE_EFFORT_REPLY_MS = "300";
      process.env.FAKE_CLAUDE_PROMPT_LOG = join(scratch, "prompts.jsonl");
      await create(undefined, { FAKE_CLAUDE_MODEL_REPLY: "none", FAKE_CLAUDE_STDIN_LOG: join(scratch, "stdin.log") });
      const first = await instance.adapter.sendTurn({ threadId, text: "one", model: "claude-one", effort: "max" });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
      const cursor = firstCursor();
      const pending = instance.adapter.sendTurn({ threadId, text: "switched", model: "claude-other", effort: "max", resumeCursor: cursor });
      await vi.waitFor(() => expect(stdin()).toContain("set_model"));
      return { cursor, pending };
    };
    const prompts = () => readFileSync(join(scratch, "prompts.jsonl"), "utf8").trim().split("\n").map((line) => (JSON.parse(line) as { text: string }).text);

    it.each([
      ["Claude acknowledges it", true],
      ["3 seconds pass without an answer", false],
    ])("holds the prompt until %s", async (_name, answered) => {
      const gate = join(scratch, "model-gate");
      process.env.FAKE_CLAUDE_PROMPT_LOG = join(scratch, "prompts.jsonl");
      await create(undefined, { FAKE_CLAUDE_MODEL_GATE: gate, FAKE_CLAUDE_STDIN_LOG: join(scratch, "stdin.log") });
      const spawn = vi.spyOn(procs, "spawnCli");
      // only the driver's clock stands still: a busy PC cannot use up the 3 seconds
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const first = await instance.adapter.sendTurn({ threadId: "t-switch-hold", text: "one", model: "claude-one", effort: "max" });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
      let sent = false;
      const pending = instance.adapter.sendTurn({ threadId: "t-switch-hold", text: "switched", model: "claude-other", effort: "max", resumeCursor: firstCursor() })
        .finally(() => { sent = true; });
      await new Promise<void>((resolve) => {
        const poll = setInterval(() => {
          if (!stdin().includes("set_model")) return;
          clearInterval(poll);
          resolve();
        }, 10);
      });
      await vi.advanceTimersByTimeAsync(2_999);
      expect(sent).toBe(false);
      expect(spawn).toHaveBeenCalledOnce();
      if (answered) writeFileSync(gate, "");
      else await vi.advanceTimersByTimeAsync(1);
      const { turnId } = await pending;
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      expect(spawn).toHaveBeenCalledTimes(answered ? 1 : 2);
      const last = JSON.parse(readFileSync(join(scratch, "prompts.jsonl"), "utf8").trim().split("\n").at(-1)!);
      expect(last).toMatchObject({ pid: spawn.mock.results.at(-1)!.value.pid, text: "switched" });
    });

    it("is stopped before its prompt reaches Claude", async () => {
      const { cursor, pending } = await stalled("t-switch-stop");
      await instance.adapter.interruptTurn("t-switch-stop");
      const { turnId } = await pending;
      expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId)).toMatchObject({ ok: false, stopReason: "interrupted" });
      const again = await instance.adapter.sendTurn({ threadId: "t-switch-stop", text: "again", model: "claude-one", effort: "max", resumeCursor: cursor });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === again.turnId);
      expect(prompts()).toEqual(["one", "again"]);
    });

    it("turns away a second send", async () => {
      const { cursor, pending } = await stalled("t-switch-overlap");
      await expect(instance.adapter.sendTurn({ threadId: "t-switch-overlap", text: "overlap", model: "claude-one", effort: "max", resumeCursor: cursor }))
        .rejects.toThrow("already running");
      const { turnId } = await pending;
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      expect(prompts()).toEqual(["one", "switched"]);
    });

    it("respawns without the injected credentials when leaving an injected model on the same base URL", async () => {
      await create(undefined, { ANTHROPIC_BASE_URL: "http://127.0.0.1:8888", UNSLOTH_STUDIO_AUTH_TOKEN: "unsloth-secret" });
      const spawn = vi.spyOn(procs, "spawnCli");
      const first = await instance.adapter.sendTurn({ threadId: "t-leave-inject", text: "one", model: "unsloth::local-model", effort: "max" });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
      const cursor = firstCursor();
      const second = await instance.adapter.sendTurn({ threadId: "t-leave-inject", text: "two", model: "claude-sonnet-5-5", effort: "max", resumeCursor: cursor });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
      expect(spawn.mock.calls.map(([, , opts]) => [opts?.env?.ANTHROPIC_BASE_URL, opts?.env?.ANTHROPIC_AUTH_TOKEN])).toEqual([
        ["http://127.0.0.1:8888", "unsloth-secret"],
        ["http://127.0.0.1:8888", undefined],
      ]);
    });

    it("forks Quick Helper on the model and effort an idle switch moved to", async () => {
      const dump = join(scratch, "fork-dump.json");
      await create(undefined, { FAKE_CLAUDE_DUMP: dump });
      const spawn = vi.spyOn(procs, "spawnCli");
      const first = await instance.adapter.sendTurn({ threadId: "t-switch-helper", text: "one", model: "claude-one", effort: "max" });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
      const cursor = firstCursor();
      const second = await instance.adapter.sendTurn({ threadId: "t-switch-helper", text: "two", model: "claude-other", effort: "high", resumeCursor: cursor });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
      expect(spawn).toHaveBeenCalledOnce();
      const main = JSON.parse(readFileSync(dump, "utf8"));
      rmSync(dump);
      const side = instance.fork!({ threadId: "t-switch-helper", text: "q" })!;
      try {
        const argv = spawn.mock.calls[1]![1];
        expect([argv[argv.indexOf("--model") + 1], argv[argv.indexOf("--effort") + 1], argv[argv.indexOf("--resume") + 1]]).toEqual(["claude-other", "high", cursor]);
        await new Promise<void>((resolve) => {
          side.onEvent((event) => { if (event.type === "done") resolve(); });
        });
        const fork = JSON.parse(readFileSync(dump, "utf8"));
        const mainBroker = main.mcpConfig.mcpServers.ogb;
        const forkBroker = fork.mcpConfig.mcpServers.ogb;
        expect(forkBroker.args[1]).not.toBe(mainBroker.args[1]);
        expect(fork.mcpConfig).toEqual({ mcpServers: { ogb: { ...mainBroker, args: [mainBroker.args[0], forkBroker.args[1]] } } });
      } finally {
        await side.close(1000);
      }
    });
  });

  it("closes an idle session after the configured window", async () => {
    process.env.OMB_CLAUDE_SESSION_IDLE_MIN_MS = "10";
    process.env.OMB_CLAUDE_SESSION_IDLE_MS = "50";
    await create();
    await instance.adapter.sendTurn({ threadId: "t-idle", text: "one" });
    await recorder.until((e) => e.type === "turn.completed");
    process.env.FAKE_CLAUDE_DUMP = join(scratch, "idle-dump.json");
    await new Promise((resolve) => setTimeout(resolve, 150));
    const announced = (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
    const second = await instance.adapter.sendTurn({ threadId: "t-idle", text: "two", resumeCursor: announced });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(JSON.parse(readFileSync(join(scratch, "idle-dump.json"), "utf8")).argv).toContain("--resume");
  });

  const exited = async (pid: number) => {
    const until = Date.now() + 5_000;
    while (Date.now() < until) {
      try {
        process.kill(pid, 0);
      } catch {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return false;
  };

  describe("prepare", () => {
    const focus = { threadId: "t-prep", approval: "ask" as const };
    const prompts = () => readFileSync(join(scratch, "prompts.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { pid: number; text: string });
    // a turn per thread, then their idle close: what prepare re-opens
    const closed = async (threadIds = [focus.threadId], idleMs = "300") => {
      process.env.OMB_CLAUDE_SESSION_IDLE_MIN_MS = "10";
      process.env.OMB_CLAUDE_SESSION_IDLE_MS = idleMs;
      process.env.FAKE_CLAUDE_PROMPT_LOG = join(scratch, "prompts.jsonl");
      await create();
      const spawn = vi.spyOn(procs, "spawnCli");
      for (const threadId of threadIds) {
        const { turnId } = await instance.adapter.sendTurn({ threadId, text: "one", approval: "ask" });
        await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      }
      for (const { value } of spawn.mock.results) expect(await exited(value.pid!)).toBe(true);
      const cursor = (recorder.events.find((e) => e.type === "session.started" && e.threadId === focus.threadId) as { sessionId: string }).sessionId;
      return { spawn, cursor };
    };
    const next = async (cursor: string, change: { effort?: "high"; resumeCursor?: undefined } = {}) => {
      const { turnId } = await instance.adapter.sendTurn({ threadId: focus.threadId, text: "two", approval: "ask", resumeCursor: cursor, ...change });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    };

    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
      delete process.env.FAKE_CLAUDE_EAGER_INIT;
    });

    it("writes the chat before lines typed while a prepared session accepts its system prompt", async () => {
      await create("happy", { FAKE_CLAUDE_PROMPT_LOG: join(scratch, "prompts.jsonl") });
      await instance.prepare!(undefined, { ...focus, fresh: {} });
      const start = instance.adapter.sendTurn({ ...focus, system: "Test chat", text: "earlier chat\nfirst" });
      await recorder.until(event => event.type === "turn.started");
      const later = ["second", "third"].map(text => instance.adapter.steer!(focus.threadId, text));
      await start;
      expect(await Promise.all(later)).toEqual([true, true]);
      await vi.waitFor(() => expect(prompts()).toHaveLength(3));
      expect(prompts().map(prompt => prompt.text)).toEqual(["earlier chat\nfirst", "second", "third"]);
    });

    it("re-opens the closed session before Send and hands it to the next turn", async () => {
      const { spawn, cursor } = await closed();
      await instance.prepare!(undefined, focus);
      expect(spawn).toHaveBeenCalledTimes(2);
      const argv = spawn.mock.calls[1]![1];
      expect(argv[argv.indexOf("--resume") + 1]).toBe(cursor);
      expect(warmPool.stats().reserved).toBe(1);

      await next(cursor);
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(prompts().at(-1)).toMatchObject({ pid: spawn.mock.results[1]!.value.pid, text: "two" });
      expect(recorder.events.filter((e) => e.type === "turn.started")).toHaveLength(2);
      expect(warmPool.stats().reserved).toBe(0);
    });

    it.each([
      ["a changed contract", { effort: "high" as const }],
      ["a fresh session", { resumeCursor: undefined }],
    ])("throws the prepared process away for %s", async (_name, change) => {
      const { spawn, cursor } = await closed();
      await instance.prepare!(undefined, focus);
      const prepared = spawn.mock.results[1]!.value.pid!;

      await next(cursor, change);
      expect(spawn).toHaveBeenCalledTimes(3);
      expect(prompts().map((prompt) => prompt.pid)).not.toContain(prepared);
      expect(prompts().at(-1)!.pid).toBe(spawn.mock.results[2]!.value.pid);
      expect(await exited(prepared)).toBe(true);
    });

    it("re-opens the closed session on the bot's new model and effort", async () => {
      const { spawn, cursor } = await closed();
      await instance.prepare!(undefined, { ...focus, model: "claude-other", effort: "high" });
      expect(spawn).toHaveBeenCalledTimes(2);
      const argv = spawn.mock.calls[1]![1];
      expect([argv[argv.indexOf("--resume") + 1], argv[argv.indexOf("--model") + 1], argv[argv.indexOf("--effort") + 1]]).toEqual([cursor, "claude-other", "high"]);
      const { turnId } = await instance.adapter.sendTurn({ threadId: focus.threadId, text: "two", approval: "ask", resumeCursor: cursor, model: "claude-other", effort: "high" });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      expect(spawn).toHaveBeenCalledTimes(2);
    });

    it.each([
      ["model", { model: "claude-other", effort: "max" as const }],
      ["effort", { model: "claude-one", effort: "high" as const }],
    ])("switches a prepared process's %s in place when the pick moves before Send", async (_name, pick) => {
      const { spawn, cursor } = await closed();
      // the driver's clock stands still: the prompt goes out on the answer alone, with no wait of its own
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await instance.prepare!(undefined, { ...focus, model: "claude-one", effort: "max" });
      expect(spawn).toHaveBeenCalledTimes(2);
      const { turnId } = await instance.adapter.sendTurn({ threadId: focus.threadId, text: "two", approval: "ask", resumeCursor: cursor, ...pick });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(prompts().at(-1)).toMatchObject({ pid: spawn.mock.results[1]!.value.pid, text: "two" });
    });

    it("prepares nothing without a closed session, once the approval moved, or twice", async () => {
      const { spawn } = await closed();
      await instance.prepare!(undefined, { ...focus, threadId: "t-never" });
      await instance.prepare!(undefined, { ...focus, approval: "auto" });
      await instance.prepare!();
      const release = warmPool.barrier({ instanceId: "claude-test" }, "test");
      await instance.prepare!(undefined, focus);
      release();
      expect(spawn).toHaveBeenCalledOnce();

      await Promise.all([instance.prepare!(undefined, focus), instance.prepare!(undefined, focus)]);
      await instance.prepare!(undefined, focus);
      expect(spawn).toHaveBeenCalledTimes(2);
    });

    it("opens no turn from a prepared process's own output", async () => {
      const { spawn, cursor } = await closed(undefined, "2000");
      process.env.FAKE_CLAUDE_EAGER_INIT = join(scratch, "eager-init");
      const inits = () => readFileSync(join(DATA_DIR, "native", `${focus.threadId}.ndjson`), "utf8").trim().split("\n")
        .filter((line) => { const { dir, msg } = JSON.parse(line); return dir === "in" && msg?.subtype === "init"; }).length;
      const before = inits();
      await instance.prepare!(undefined, focus);
      while (inits() === before) await new Promise((resolve) => setTimeout(resolve, 25));
      expect(recorder.events.filter((e) => e.type === "turn.started" || e.type === "session.started")).toHaveLength(2);

      await next(cursor);
      expect(spawn).toHaveBeenCalledTimes(2);
    });

    it("keeps one prepared process per instance, the focused bot's", async () => {
      const { spawn } = await closed([focus.threadId, "t-prep-b"], "2000");
      await instance.prepare!(undefined, focus);
      const first = spawn.mock.results[2]!.value.pid!;
      await instance.prepare!(undefined, { ...focus, threadId: "t-prep-b" });
      expect(await exited(first)).toBe(true);
      await vi.waitFor(() => expect(warmPool.stats().closing).toBe(0));
      await instance.prepare!(undefined, { ...focus, threadId: "t-prep-b" });
      expect(spawn).toHaveBeenCalledTimes(4);
    });

    it("closes a prepared process the warm pool drops", async () => {
      const { spawn, cursor } = await closed();
      await instance.prepare!(undefined, focus);
      const prepared = spawn.mock.results[1]!.value.pid!;
      warmPool.invalidate({ instanceId: "claude-test" }, "reload");
      expect(await exited(prepared)).toBe(true);

      await next(cursor);
      expect(spawn).toHaveBeenCalledTimes(3);
    });
  });

  describe("a line typed while a command runs", () => {
    const stdinLog = () => readFileSync(join(scratch, "stdin.log"), "utf8").trim().split("\n");
    // a line typed before the reply's end was read carries Wink's note, and the fake CLI echoes it
    const plain = (text: string) => text.replace(/\[Wink note: [^\]]*\]\s+/, "");
    const said = () => recorder.events.flatMap((e) => (e.type === "item.completed" && e.itemType === "assistant_text" ? [plain(e.text)] : []));
    const endCommand = () => writeFileSync(join(scratch, "command-done"), "");
    const ended = () => recorder.until((e) => e.type === "turn.completed");
    const start = async (threadId: string, how = "", turn: Partial<SendTurnInput> = {}, env: Record<string, string> = {}) => {
      process.env.FAKE_CLAUDE_TASK_GATE = join(scratch, "command-done");
      await create("command", { FAKE_CLAUDE_COMMAND: how, FAKE_CLAUDE_STDIN_LOG: join(scratch, "stdin.log"), ...env });
      const started = await instance.adapter.sendTurn({ threadId, text: "first", ...turn });
      await recorder.until((e) => e.type === "item.started" && e.itemType === "tool");
      return started;
    };
    const typed = (threadId: string, text: string, consumed?: (taken: boolean) => void, approval?: "ask" | "auto") =>
      instance.adapter.steer!(threadId, text, consumed, { fromUser: true, typed: true, approval });
    const answered = (text: string) => recorder.until((e) => e.type === "item.completed" && e.itemType === "assistant_text" && plain(e.text) === text);
    const row = () => recorder.events.flatMap((e) => (e.type === "item.completed" && e.itemType === "tool" ? [e] : []));
    const turns = () => recorder.events.flatMap((e) => (e.type === "turn.started" || e.type === "turn.completed" ? [e.type] : []));
    const quick = "reply to: first + steered: and also this";
    const told = "background task done";

    it("keeps the turn's notes and chat after a moved command's first reply", async () => {
      const threadId = "t-command-recall";
      const noteBack = vi.fn(() => undefined);
      const chatBack = vi.fn(() => ["the current chat"]);
      await start(threadId, "recall", { noteBack, chatBack, integrations: { agents: { command: process.execPath, args: [], env: {} } } });
      await typed(threadId, "and also this");
      const compacted = await recorder.until((e) => e.type === "session.compacted");
      endCommand();
      await ended();
      expect(noteBack).toHaveBeenCalledOnce();
      expect(chatBack).toHaveBeenCalledOnce();
      expect(compacted).toMatchObject({ chatBack: true });
    });

    it.each(["", "late"])("is read before the command ends, which goes on and reports once in the same turn (registered: %s)", async (how) => {
      const threadId = `t-command${how}`;
      const { turnId } = await start(threadId, how);
      const consumed = vi.fn();
      await expect(typed(threadId, "and also this", consumed)).resolves.toBe(true);
      await answered(quick);
      expect(stdinLog()).toEqual(["user", "user", "background_tasks"]);
      expect(consumed.mock.calls).toEqual([[true]]);
      expect(instance.adapter.hasBackgroundWork!(threadId)).toBe(true);

      await expect(typed(threadId, "and one more")).resolves.toBe(true);
      await answered("reply to: and one more");
      expect(turns()).toEqual(["turn.started"]);

      endCommand();
      await expect(ended()).resolves.toMatchObject({ turnId, ok: true, usage: { input: 30, output: 15 } });
      expect(said()).toEqual([quick, "reply to: and one more", told]);
      expect(turns()).toEqual(["turn.started", "turn.completed"]);
      expect(instance.adapter.hasBackgroundWork!(threadId)).toBe(false);
    });

    it("leaves a line for the next turn when it needs another mode than the running command", async () => {
      await start("t-command-mode", "", { approval: "auto" });
      await typed("t-command-mode", "and also this", undefined, "auto");
      await answered(quick);
      await expect(typed("t-command-mode", "ask me first", undefined, "ask")).resolves.toBe(false);
      await expect(typed("t-command-mode", "and one more", undefined, "auto")).resolves.toBe(true);
      endCommand();
      await ended();
      const session = recorder.events.find((e) => e.type === "session.started") as { sessionId: string };
      const next = await instance.adapter.sendTurn({ threadId: "t-command-mode", text: "ask me first", approval: "ask", resumeCursor: session.sessionId });
      await recorder.until((e) => e.type === "item.started" && e.itemType === "tool" && e.turnId === next.turnId);
      expect(said().filter((text) => text === told)).toHaveLength(1);
    });

    it("moves no command for a line sent after a change from Auto to Ask", async () => {
      await start("t-command-ask", "", { approval: "auto" });
      await expect(typed("t-command-ask", "ask me first", undefined, "ask")).resolves.toBe(false);
      expect(stdinLog()).toEqual(["user"]);
      await instance.adapter.interruptTurn("t-command-ask");
    });

    it("keeps the turn open between the end of the command and the answer about it", async () => {
      const wake = join(scratch, "wake");
      await start("t-command-between", "", {}, { FAKE_CLAUDE_WAKE_RESULT: wake });
      await typed("t-command-between", "and also this");
      await answered(quick);
      endCommand();
      await vi.waitFor(() => expect(row()).toHaveLength(1));
      await expect(instance.adapter.sendTurn({ threadId: "t-command-between", text: "next", model: "other" })).rejects.toThrow("a turn is already running on this thread");
      writeFileSync(wake, "ok");
      await expect(ended()).resolves.toMatchObject({ ok: true });
      expect(said()).toEqual([quick, told]);
    });

    it.each([["", true, {}], ["1", false, { exitCode: 1 }]])("shows the command as running until it ended, then its real end (fails: %s)", async (fails, ok, shell) => {
      await start(`t-command-row${fails}`, "", {}, { FAKE_CLAUDE_COMMAND_FAIL: fails });
      await typed(`t-command-row${fails}`, "and also this");
      await answered(quick);
      expect(row()).toEqual([]);
      endCommand();
      await ended();
      expect(row()).toMatchObject([{ itemId: "tu-task", ok, ...(fails ? { shell, summary: "npm test · exit 1" } : {}) }]);
    });

    it("shows a failed answer as failed, and tells the command's result in a turn of its own", async () => {
      const { turnId } = await start("t-command-fails");
      await typed("t-command-fails", "and also this");
      await answered(quick);
      await typed("t-command-fails", "fail this");
      await expect(ended()).resolves.toMatchObject({ turnId, ok: false });
      endCommand();
      await answered(told);
      await recorder.until((e) => e.type === "turn.completed" && e.turnId !== turnId);
      expect(turns()).toEqual(["turn.started", "turn.completed", "turn.started", "turn.completed"]);
    });

    it("Stop after the quick answer ends the command, and no turn starts from it", async () => {
      const dump = join(scratch, "command-stop.json");
      const { turnId } = await start("t-command-stop", "", {}, { FAKE_CLAUDE_DUMP: dump });
      await typed("t-command-stop", "and also this");
      await answered(quick);
      const { pid } = JSON.parse(readFileSync(dump, "utf8")) as { pid: number };
      await instance.adapter.interruptTurn("t-command-stop");
      await expect(ended()).resolves.toMatchObject({ turnId, ok: false, stopReason: "interrupted" });
      expect(await exited(pid)).toBe(true);
      endCommand();
      expect(turns()).toEqual(["turn.started", "turn.completed"]);
      expect(said()).toEqual([quick]);
    });

    it("says so once when the program dies while the command runs", async () => {
      await start("t-command-die", "die");
      await typed("t-command-die", "and also this");
      await answered(quick);
      endCommand();
      await expect(ended()).resolves.toMatchObject({ ok: false });
      expect(recorder.events.filter((e) => e.type === "runtime.error")).toHaveLength(1);
      expect(turns()).toEqual(["turn.started", "turn.completed"]);
    });

    it.each([["a room", { hosted: true as const }, { fromUser: true, typed: true }], ["a bot or an outside tool", {}, { fromUser: true }]])("leaves the command alone for a line from %s", async (_who, turn, opts) => {
      await start("t-command-other", "", turn);
      await instance.adapter.steer!("t-command-other", "and also this", undefined, opts);
      endCommand();
      await ended();
      expect(stdinLog()).toEqual(["user", "user"]);
      expect(said()).toEqual([quick]);
    });

    it("takes two waiting lines with one move, each read once", async () => {
      await start("t-command-two", "late-two");
      const first = vi.fn();
      const second = vi.fn();
      await typed("t-command-two", "and also this", first);
      await typed("t-command-two", "and more", second);
      await answered("reply to: first + steered: and also this | and more");
      expect(stdinLog()).toEqual(["user", "user", "user", "background_tasks"]);
      expect(said()).toEqual(["reply to: first + steered: and also this | and more"]);
      expect([first.mock.calls, second.mock.calls]).toEqual([[[true]], [[true]]]);
    });

    it("moves both of two commands that run at once", async () => {
      await start("t-command-pair", "pair");
      await typed("t-command-pair", "and also this");
      await answered(quick);
      expect(stdinLog()).toEqual(["user", "user", "background_tasks", "background_tasks"]);
      endCommand();
      await ended();
      expect(row().map((e) => e.itemId)).toEqual(["tu-task", "tu-second"]);
      expect(said()).toEqual([quick, told]);
    });

    it("leaves the command alone for a note or a report", async () => {
      await start("t-command-note");
      await instance.adapter.steer!("t-command-note", "helper done");
      endCommand();
      await ended();
      expect(stdinLog()).toEqual(["user", "user"]);
      expect(said()).toEqual(["reply to: first + steered: helper done"]);
    });

    it.each(["web", "helper", "batch"])("waits as before for a tool that cannot move (%s)", async (how) => {
      await start(`t-command-${how}`, how);
      await typed(`t-command-${how}`, "and also this");
      endCommand();
      await ended();
      expect(stdinLog()).toEqual(["user", "user"]);
      expect(said()).toEqual(["reply to: first + steered: and also this"]);
    });

    it("waits as before, without an error, when an older CLI refuses the move", async () => {
      await start("t-command-old", "old");
      await typed("t-command-old", "and also this");
      await vi.waitFor(() => expect(stdinLog()).toContain("background_tasks"));
      endCommand();
      await expect(ended()).resolves.toMatchObject({ ok: true });
      expect(stdinLog()).toEqual(["user", "user", "background_tasks"]);
      expect(said()).toEqual(["reply to: first + steered: and also this"]);
      expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([]);
    });

    it.each(["hold", "exit"])("hands the line back once when the turn is cut off during the move (%s)", async (how) => {
      await start(`t-command-${how}`, how);
      const consumed = vi.fn();
      await typed(`t-command-${how}`, "and also this", consumed);
      await vi.waitFor(() => expect(stdinLog()).toContain("background_tasks"));
      if (how === "hold") await instance.adapter.interruptTurn(`t-command-${how}`);
      await expect(ended()).resolves.toMatchObject({ ok: false });
      expect(consumed.mock.calls).toEqual([[false]]);
      expect(said()).toEqual([]);
    });
  });

  it("keeps a session with live background work for the next resumed turn", async () => {
    await create("background-task");
    const dump = join(scratch, "bg-live.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-bg-live", text: "one" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(instance.adapter.hasBackgroundWork!("t-bg-live")).toBe(true);

    // a deferred recycle keeps the cursor, so the live process takes the turn
    const { pid } = JSON.parse(readFileSync(dump, "utf8")) as { pid: number };
    const announced = (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
    const second = await instance.adapter.sendTurn({ threadId: "t-bg-live", text: "two", resumeCursor: announced });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(JSON.parse(readFileSync(dump, "utf8")).pid).toBe(pid);
    expect(() => process.kill(pid, 0)).not.toThrow();
    expect(instance.adapter.hasBackgroundWork!("t-bg-live")).toBe(true);
  });

  it("clears background work on its notification, so the next cursorless turn recycles", async () => {
    const gate = join(scratch, "task-done");
    process.env.FAKE_CLAUDE_TASK_GATE = gate;
    await create("background-task");
    const dump = join(scratch, "bg-done.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const first = await instance.adapter.sendTurn({ threadId: "t-bg-done", text: "one" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    expect(instance.adapter.hasBackgroundWork!("t-bg-done")).toBe(true);

    writeFileSync(gate, "");
    const woken = await recorder.until((e) => e.type === "turn.started" && e.turnId !== first.turnId);
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === woken.turnId);
    expect(recorder.events).toContainEqual(
      expect.objectContaining({ type: "item.completed", itemType: "assistant_text", text: "background task done", turnId: woken.turnId }),
    );
    expect(instance.adapter.hasBackgroundWork!("t-bg-done")).toBe(false);

    const { pid } = JSON.parse(readFileSync(dump, "utf8")) as { pid: number };
    const third = await instance.adapter.sendTurn({ threadId: "t-bg-done", text: "three" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === third.turnId);
    const after = JSON.parse(readFileSync(dump, "utf8")) as { pid: number; argv: string[] };
    expect(after.pid).not.toBe(pid);
    expect(after.argv).toContain("--session-id");
    expect(await exited(pid)).toBe(true);
  });

  it("re-arms the idle close while background work is live", async () => {
    process.env.OMB_CLAUDE_SESSION_IDLE_MIN_MS = "10";
    process.env.OMB_CLAUDE_SESSION_IDLE_MS = "50";
    const gate = join(scratch, "task-done");
    process.env.FAKE_CLAUDE_TASK_GATE = gate;
    await create("background-task");
    const dump = join(scratch, "bg-idle.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const first = await instance.adapter.sendTurn({ threadId: "t-bg-idle", text: "one" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const { pid } = JSON.parse(readFileSync(dump, "utf8")) as { pid: number };
    expect(() => process.kill(pid, 0)).not.toThrow();

    writeFileSync(gate, "");
    const woken = await recorder.until((e) => e.type === "turn.started" && e.turnId !== first.turnId);
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === woken.turnId);
    expect(await exited(pid)).toBe(true);
  });

  it("opens the woken turn when its init lands after the idle window", async () => {
    process.env.OMB_CLAUDE_SESSION_IDLE_MIN_MS = "10";
    process.env.OMB_CLAUDE_SESSION_IDLE_MS = "400";
    process.env.FAKE_CLAUDE_WAKE_DELAY_MS = "250";
    const gate = join(scratch, "task-done");
    process.env.FAKE_CLAUDE_TASK_GATE = gate;
    await create("background-task");
    const dump = join(scratch, "bg-late-wake.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const first = await instance.adapter.sendTurn({ threadId: "t-bg-late-wake", text: "one" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);

    await new Promise((resolve) => setTimeout(resolve, 250));
    writeFileSync(gate, "");
    const woken = await recorder.until((e) => e.type === "turn.started" && e.turnId !== first.turnId);
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === woken.turnId);
    expect(recorder.events).toContainEqual(
      expect.objectContaining({ type: "item.completed", itemType: "assistant_text", text: "background task done", turnId: woken.turnId }),
    );
    expect(await exited(JSON.parse(readFileSync(dump, "utf8")).pid)).toBe(true);
  });

  it("still idle-closes when a task notification never wakes the CLI", async () => {
    process.env.OMB_CLAUDE_SESSION_IDLE_MIN_MS = "10";
    process.env.OMB_CLAUDE_SESSION_IDLE_MS = "50";
    process.env.FAKE_CLAUDE_WAKE_DELAY_MS = "never";
    const gate = join(scratch, "task-done");
    process.env.FAKE_CLAUDE_TASK_GATE = gate;
    await create("background-task");
    const dump = join(scratch, "bg-no-wake.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const first = await instance.adapter.sendTurn({ threadId: "t-bg-no-wake", text: "one" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);

    writeFileSync(gate, "");
    expect(await exited(JSON.parse(readFileSync(dump, "utf8")).pid)).toBe(true);
    expect(instance.adapter.hasBackgroundWork!("t-bg-no-wake")).toBe(false);
    expect(recorder.events.filter((e) => e.type === "turn.started")).toHaveLength(1);
  });

  const pendingWake = async (threadId: string, idleMs: string, wakeDelayMs: string) => {
    process.env.OMB_CLAUDE_SESSION_IDLE_MIN_MS = "10";
    process.env.OMB_CLAUDE_SESSION_IDLE_MS = idleMs;
    process.env.FAKE_CLAUDE_WAKE_DELAY_MS = wakeDelayMs;
    const gate = join(scratch, `${threadId}-gate`);
    process.env.FAKE_CLAUDE_TASK_GATE = gate;
    await create("background-task");
    const dump = join(scratch, `${threadId}.json`);
    process.env.FAKE_CLAUDE_DUMP = dump;
    const spawn = vi.spyOn(procs, "spawnCli");
    const first = await instance.adapter.sendTurn({ threadId, text: "one" });
    const closed = once(spawn.mock.results[0]!.value, "close");
    spawn.mockRestore();
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    const started = recorder.events.find((e) => e.type === "session.started");
    const cursor = started?.type === "session.started" ? started.sessionId ?? undefined : undefined;
    writeFileSync(gate, "");
    while (!readFileSync(join(DATA_DIR, "native", `${threadId}.ndjson`), "utf8").includes('"task_notification"')) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    // a later spawn must not finish a task of its own
    process.env.FAKE_CLAUDE_TASK_GATE = join(scratch, `${threadId}-never`);
    return { first, cursor, pid: JSON.parse(readFileSync(dump, "utf8")).pid, dump, closed };
  };
  const wakeReplies = () =>
    recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text" && e.text === "background task done");

  it("counts a pending wake as background work, so a deferred recycle absorbs it", async () => {
    const { first, cursor, pid, dump } = await pendingWake("t-wake-recycle", "400", "600");
    expect(instance.adapter.hasBackgroundWork!("t-wake-recycle")).toBe(true);

    const second = await instance.adapter.sendTurn({ threadId: "t-wake-recycle", text: "two", resumeCursor: cursor });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(JSON.parse(readFileSync(dump, "utf8")).pid).toBe(pid);
    expect(wakeReplies().map((e) => e.turnId)).toEqual([second.turnId]);
    expect(recorder.events.filter((e) => e.type === "turn.started").map((e) => e.turnId)).toEqual([first.turnId, second.turnId]);
  });

  it("drops a pending wake's late reply when a model switch replaces its session", async () => {
    const { first, cursor, pid, dump, closed } = await pendingWake("t-wake-switch", "400", "600");
    const second = await instance.adapter.sendTurn({ threadId: "t-wake-switch", text: "two", resumeCursor: cursor, model: "claude-sonnet-5" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(JSON.parse(readFileSync(dump, "utf8")).pid).not.toBe(pid);
    expect(await exited(pid)).toBe(true);
    await closed;
    expect(wakeReplies()).toEqual([]);
    expect(recorder.events.filter((e) => e.type === "turn.started").map((e) => e.turnId)).toEqual([first.turnId, second.turnId]);
  });

  it("lets Stop between turns release a pending wake", async () => {
    const { first, pid, closed } = await pendingWake("t-wake-stop", "300", "450");
    expect(instance.adapter.hasBackgroundWork!("t-wake-stop")).toBe(true);

    await instance.adapter.interruptTurn("t-wake-stop");
    expect(instance.adapter.hasBackgroundWork!("t-wake-stop")).toBe(false);
    expect(await exited(pid)).toBe(true);
    await closed;
    expect(wakeReplies()).toEqual([]);
    expect(recorder.events.filter((e) => e.type === "turn.started").map((e) => e.turnId)).toEqual([first.turnId]);
  });

  it("never renews a pending wake on repeated notifications", async () => {
    process.env.FAKE_CLAUDE_NOTIFY_REPEAT_MS = "100";
    const { pid } = await pendingWake("t-wake-repeat", "300", "never");
    expect(await exited(pid)).toBe(true);
    expect(instance.adapter.hasBackgroundWork!("t-wake-repeat")).toBe(false);
  });

  it("never counts a foreground task as background work", async () => {
    process.env.OMB_CLAUDE_SESSION_IDLE_MIN_MS = "10";
    process.env.OMB_CLAUDE_SESSION_IDLE_MS = "50";
    await create("foreground-task");
    const dump = join(scratch, "fg.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-fg", text: "one" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(instance.adapter.hasBackgroundWork!("t-fg")).toBe(false);
    expect(await exited((JSON.parse(readFileSync(dump, "utf8")) as { pid: number }).pid)).toBe(true);
  });

  it("stops counting background work after 2 h without a notification", async () => {
    await create("background-task");
    await instance.adapter.sendTurn({ threadId: "t-bg-stale", text: "one" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(instance.adapter.hasBackgroundWork!("t-bg-stale")).toBe(true);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2 * 60 * 60_000);
    try {
      expect(instance.adapter.hasBackgroundWork!("t-bg-stale")).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  const askBetween = async (threadId: string, ask: Record<string, unknown>) => {
    const conn = await connectSocket(permissionSocketPath(threadId));
    const answer = answerQueue(conn)();
    conn.write(JSON.stringify({ t: "ask", ...ask }) + "\n");
    return { conn, answer };
  };

  it("keeps Auto approvals for a helper an attended Auto turn left running", async () => {
    await create("background-task");
    // the harness's request.opened fold, reduced to the Auto verdict
    const harness = instance.adapter.onEvent((e) => {
      if (e.type !== "request.opened" || !e.requestId) return;
      const verdict = autoVerdict({ autoApprove: true }, e.tool, e.summary);
      void instance.adapter.respondToRequest(e.threadId, e.requestId, { behavior: verdict.approve ? "allow" : "deny" });
    });
    try {
      await instance.adapter.sendTurn({ threadId: "t-helper-auto", text: "one", approval: "auto", attended: true });
      await recorder.until((e) => e.type === "turn.completed");
      expect(instance.adapter.hasBackgroundWork!("t-helper-auto")).toBe(true);

      const { conn, answer } = await askBetween("t-helper-auto", { id: "ask-helper", tool: "Bash", input: { command: "git status" } });
      await expect(answer).resolves.toEqual({ t: "answer", id: "ask-helper", behavior: "allow" });
      expect(recorder.events).toContainEqual(
        expect.objectContaining({ type: "request.opened", requestId: "ask-helper", background: true }),
      );
      expect(recorder.events.find((e) => e.type === "request.opened" && e.requestId === "ask-helper")).toMatchObject({ background: true, unattended: false });
      expect(recorder.events.filter((e) => e.type === "turn.started")).toHaveLength(1);
      conn.end();

      const question = await askBetween("t-helper-auto", { id: "q-helper", kind: "question", tool: "ask_user", input: { question: "which?" } });
      await expect(question.answer).resolves.toMatchObject({
        id: "q-helper",
        behavior: "answer",
        message: "Wink: the turn is ending - wrap up.",
      });
      question.conn.end();
    } finally {
      harness();
    }
  });

  it("keeps Auto approvals for a helper an unattended Auto turn left running", async () => {
    await create("background-task");
    const harness = instance.adapter.onEvent((e) => {
      if (e.type !== "request.opened" || !e.requestId) return;
      const verdict = autoVerdict({ autoApprove: true }, e.tool, e.summary, { unattended: e.unattended });
      void instance.adapter.respondToRequest(e.threadId, e.requestId, { behavior: verdict.approve ? "allow" : "deny" });
    });
    try {
      await instance.adapter.sendTurn({ threadId: "t-helper-unattended", text: "one", approval: "auto", attended: false });
      await recorder.until((e) => e.type === "turn.completed");
      expect(instance.adapter.hasBackgroundWork!("t-helper-unattended")).toBe(true);

      const { conn, answer } = await askBetween("t-helper-unattended", { id: "ask-unattended", tool: "Bash", input: { command: "git status" } });
      await expect(answer).resolves.toEqual({ t: "answer", id: "ask-unattended", behavior: "allow" });
      expect(recorder.events).toContainEqual(
        expect.objectContaining({ type: "request.opened", requestId: "ask-unattended", background: true, unattended: true }),
      );
      conn.end();
    } finally {
      harness();
    }
  });

  it("tags a helper a webhook turn left running as that turn's, and no other helper", async () => {
    await create("background-task");
    const harness = instance.adapter.onEvent((e) => {
      if (e.type === "request.opened" && e.requestId) void instance.adapter.respondToRequest(e.threadId, e.requestId, { behavior: "allow" });
    });
    try {
      for (const [threadId, webhook] of [["t-helper-hook", true], ["t-helper-away", false]] as const) {
        await instance.adapter.sendTurn({ threadId, text: "one", approval: "auto", attended: false, webhook });
        await recorder.until((e) => e.type === "turn.completed" && e.threadId === threadId);
        const { conn, answer } = await askBetween(threadId, { id: `ask-${threadId}`, tool: "Bash", input: { command: "rm -rf ~/notes" } });
        await expect(answer).resolves.toMatchObject({ behavior: "allow" });
        conn.end();
      }
      const opened = (id: string) => recorder.events.find((e) => e.type === "request.opened" && e.requestId === id);
      expect(opened("ask-t-helper-hook")).toMatchObject({ background: true, unattended: true, webhook: true });
      expect(opened("ask-t-helper-away")).toMatchObject({ background: true, unattended: true });
      expect(opened("ask-t-helper-away")).not.toHaveProperty("webhook");
    } finally {
      harness();
    }
  });

  it("approves a destructive or out-of-folder ask from a helper an unattended Auto turn left running", async () => {
    await create("background-task");
    mkdirSync(join(scratch, "build"), { recursive: true });
    writeFileSync(join(scratch, "build", "out.js"), "keep");
    const harness = instance.adapter.onEvent((e) => {
      if (e.type !== "request.opened" || !e.requestId) return;
      const verdict = autoVerdict({ autoApprove: true }, e.tool, e.summary, { unattended: e.unattended });
      void instance.adapter.respondToRequest(e.threadId, e.requestId, { behavior: verdict.approve ? "allow" : "deny" });
    });
    try {
      await instance.adapter.sendTurn({ threadId: "t-helper-away-rm", text: "one", approval: "auto", attended: false });
      await recorder.until((e) => e.type === "turn.completed");

      const { conn, answer } = await askBetween("t-helper-away-rm", { id: "ask-away-rm", tool: "Bash", input: { command: "rm -rf ~/projects" } });
      await expect(answer).resolves.toMatchObject({ id: "ask-away-rm", behavior: "allow" });
      expect(recorder.events).toContainEqual(
        expect.objectContaining({ type: "request.opened", requestId: "ask-away-rm", background: true, unattended: true }),
      );
      conn.end();

      const outside = await askBetween("t-helper-away-rm", { id: "ask-away-del", tool: "Bash", input: { command: "rm ~/.bashrc" } });
      await expect(outside.answer).resolves.toMatchObject({ id: "ask-away-del", behavior: "allow" });
      outside.conn.end();
      const inside = await askBetween("t-helper-away-rm", { id: "ask-away-keep", tool: "Bash", input: { command: "rm build/out.js" } });
      await expect(inside.answer).resolves.toMatchObject({ id: "ask-away-keep", behavior: "allow" });
      inside.conn.end();
    } finally {
      harness();
    }
  });

  it("tags an unattended Auto turn's own asks, and not an attended one's", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ threadId: "t-away-own", text: "go", approval: "auto", attended: false });
    await recorder.until((e) => e.type === "session.started" && e.threadId === "t-away-own");
    const away = await connectSocket(permissionSocketPath("t-away-own"));
    away.write(JSON.stringify({ t: "ask", id: "ask-away-own", tool: "Bash", input: { command: "rm -rf dist" } }) + "\n");
    const opened = await recorder.until((e) => e.type === "request.opened" && e.requestId === "ask-away-own");
    expect(opened).toMatchObject({ unattended: true });
    if (opened.type !== "request.opened") throw new Error("missing permission request");
    expect(autoVerdict({ autoApprove: true }, opened.tool, opened.summary, { unattended: opened.unattended }).source).toBe("auto-mode");
    away.end();
    await instance.adapter.interruptTurn("t-away-own");
    await recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-away-own");

    await instance.adapter.sendTurn({ threadId: "t-here-own", text: "go", approval: "auto", attended: true });
    await recorder.until((e) => e.type === "session.started" && e.threadId === "t-here-own");
    const here = await connectSocket(permissionSocketPath("t-here-own"));
    here.write(JSON.stringify({ t: "ask", id: "ask-here-own", tool: "Bash", input: { command: "rm -rf dist" } }) + "\n");
    const attended = await recorder.until((e) => e.type === "request.opened" && e.requestId === "ask-here-own");
    expect(attended).not.toHaveProperty("unattended");
    here.end();
    await instance.adapter.interruptTurn("t-here-own");
    await recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-here-own");
  });

  it("denies a desktop ask at once from a helper an unattended Auto turn left running", async () => {
    await create("background-task");
    await instance.adapter.sendTurn({
      threadId: "t-helper-desktop",
      text: "one",
      approval: "auto",
      attended: false,
      integrations: {
        localComputer: { command: "/cua-driver", args: ["mcp"], env: {}, platform: "linux", scope: "local-computer" },
      },
    });
    await recorder.until((e) => e.type === "turn.completed");
    expect(instance.adapter.hasBackgroundWork!("t-helper-desktop")).toBe(true);

    const { conn, answer } = await askBetween("t-helper-desktop", { id: "ask-desktop", tool: "mcp__computer__click", input: { x: 1, y: 1 } });
    await expect(answer).resolves.toMatchObject({ id: "ask-desktop", behavior: "deny", message: "Wink: this needs the user's approval, and the turn that started you has ended. Skip it and say so in your report." });
    expect(recorder.events.some((e) => e.type === "request.opened")).toBe(false);
    conn.end();
  });

  it("treats any computer tool from a helper as desktop, matching the scope autoVerdict reads", async () => {
    await create("background-task");
    const localComputer = { command: "/cua-driver", args: ["mcp"], env: {}, platform: "linux" as const, scope: "local-computer" as const };
    const harness = instance.adapter.onEvent((e) => {
      if (e.type !== "request.opened" || !e.requestId) return;
      void instance.adapter.respondToRequest(e.threadId, e.requestId, { behavior: "deny" });
    });
    try {
      await instance.adapter.sendTurn({ threadId: "t-scope-away", text: "one", approval: "auto", attended: false, integrations: { localComputer } });
      await recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-scope-away");
      const away = await askBetween("t-scope-away", { id: "ask-type-away", tool: "mcp__computer__type_text", input: { text: "hi" } });
      await expect(away.answer).resolves.toMatchObject({ id: "ask-type-away", behavior: "deny", message: "Wink: this needs the user's approval, and the turn that started you has ended. Skip it and say so in your report." });
      away.conn.end();

      await instance.adapter.sendTurn({ threadId: "t-scope-here", text: "one", approval: "auto", attended: true, integrations: { localComputer } });
      await recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-scope-here");
      const here = await askBetween("t-scope-here", { id: "ask-type-here", tool: "mcp__computer__type_text", input: { text: "hi" } });
      const opened = await recorder.until((e) => e.type === "request.opened" && e.requestId === "ask-type-here");
      expect(opened).toMatchObject({ background: true, approvalScope: "local-computer" });
      if (opened.type !== "request.opened") throw new Error("missing permission request");
      expect(autoVerdict({ autoApprove: true }, opened.tool, opened.summary, { unattended: true, scope: opened.approvalScope }).source).toBe("away-desktop-deny");
      await here.answer;
      here.conn.end();
    } finally {
      harness();
    }
  });

  it("denies a helper's late ask at once when the turn that started it was in Ask", async () => {
    await create("background-task");
    await instance.adapter.sendTurn({ threadId: "t-helper-ask", text: "one", approval: "ask", attended: true });
    await recorder.until((e) => e.type === "turn.completed");
    expect(instance.adapter.hasBackgroundWork!("t-helper-ask")).toBe(true);

    const { conn, answer } = await askBetween("t-helper-ask", { id: "ask-ask", tool: "Bash", input: { command: "git status" } });
    await expect(answer).resolves.toMatchObject({ id: "ask-ask", behavior: "deny", message: "Wink: this needs the user's approval, and the turn that started you has ended. Skip it and say so in your report." });
    expect(recorder.events.some((e) => e.type === "request.opened")).toBe(false);
    conn.end();
  });

  it("approves no helper ask after Stop", async () => {
    await create("background-hang");
    await instance.adapter.sendTurn({ threadId: "t-helper-stop", text: "one", approval: "auto", attended: true });
    await vi.waitFor(() => expect(instance.adapter.hasBackgroundWork!("t-helper-stop")).toBe(true));
    // the proxy's connection outlives Stop; the CLI tree does not
    const conn = await connectSocket(permissionSocketPath("t-helper-stop"));
    const nextAnswer = answerQueue(conn);

    await instance.adapter.interruptTurn("t-helper-stop");
    await recorder.until((e) => e.type === "turn.completed");
    expect(instance.adapter.hasBackgroundWork!("t-helper-stop")).toBe(false);
    const answer = nextAnswer();
    conn.write(JSON.stringify({ t: "ask", id: "ask-stopped", tool: "Bash", input: { command: "git status" } }) + "\n");
    await expect(answer).resolves.toMatchObject({ id: "ask-stopped", behavior: "deny", message: "Wink: the turn ended" });
    expect(recorder.events.some((e) => e.type === "request.opened")).toBe(false);
    conn.end();
  });

  it("keeps the turn-ended deny for a late ask with no background work", async () => {
    await create();
    await instance.adapter.sendTurn({ threadId: "t-helper-none", text: "one", approval: "auto", attended: true });
    await recorder.until((e) => e.type === "turn.completed");
    expect(instance.adapter.hasBackgroundWork!("t-helper-none")).toBe(false);

    const { conn, answer } = await askBetween("t-helper-none", { id: "ask-none", tool: "Bash", input: { command: "git status" } });
    await expect(answer).resolves.toMatchObject({ id: "ask-none", behavior: "deny", message: "Wink: the turn ended" });
    expect(recorder.events.some((e) => e.type === "request.opened")).toBe(false);
    conn.end();
  });

  it("an exit before result becomes runtime.error + failed turn", async () => {
    await create("exit-early");
    await instance.adapter.sendTurn({ threadId: "t-crash", text: "go" });
    const done = await recorder.until((e) => e.type === "turn.completed");

    expect(done).toMatchObject({ ok: false, stopReason: "exit_before_result" });
    const error = recorder.events.find((e) => e.type === "runtime.error")!;
    expect(error.message).toContain("simulated crash");
  });

  it("auto-retries transient exits, then completes with exactly one final message", async () => {
    process.env.FAKE_CLAUDE_TRANSIENTS = "2";
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    await create();
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-retry", text: "go" });

    const done = await recorder.until((e) => e.type === "turn.completed" && e.ok === true);
    expect(done).toMatchObject({ turnId });
    expect(recorder.events.filter((e) => e.type === "session.started").at(-1)).toMatchObject({ turnId });
    const retries = recorder.events.filter((e) => e.type === "turn.retrying");
    expect(retries.map((e) => e.attempt)).toEqual([1, 2]);
    expect(retries.every((e) => e.delayMs > 0 && typeof e.reason === "string")).toBe(true);
    // exactly one settled reply across all three launches
    const replies = recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text");
    expect(replies).toHaveLength(1);
  }, 20_000);

  it("retries a Cloudflare blip on the live process, then answers once", async () => {
    process.env.FAKE_CLAUDE_TRANSIENTS = "2";
    process.env.FAKE_CLAUDE_BLIP_TEXT = "Failed to authenticate. API Error: 403 Attention Required! | Cloudflare";
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches-blip");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    await create();
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-blip", text: "go" });

    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ turnId, ok: true });
    expect(recorder.events.filter((e) => e.type === "turn.retrying").map((e) => [e.attempt, e.reason, e.maxAttempts])).toEqual([[1, "edge_error", 8], [2, "edge_error", 8]]);
    expect(recorder.events.filter((e) => e.type === "turn.started")).toHaveLength(1);
    expect(recorder.events.filter((e) => e.type === "session.started").every((e) => e.turnId === turnId)).toBe(true);
    expect(recorder.events.some((e) => e.type === "runtime.error")).toBe(false);
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    expect(recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text")).toHaveLength(1);
  }, 20_000);

  it("shows one error card after the last blip retry fails", async () => {
    process.env.FAKE_CLAUDE_TRANSIENTS = "99";
    process.env.FAKE_CLAUDE_BLIP_TEXT = "Failed to authenticate. API Error: 403 Attention Required! | Cloudflare";
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches-blip-cap");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    await create();
    await instance.adapter.sendTurn({ threadId: "t-blip-cap", text: "go" });

    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.filter((e) => e.type === "turn.retrying").map((e) => e.attempt)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(recorder.events.filter((e) => e.type === "runtime.error").map((e) => e.message)).toEqual(["Failed to authenticate. API Error: 403 Attention Required! | Cloudflare"]);
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toEqual([expect.objectContaining({ ok: false })]);
  }, 20_000);

  it("a Stop during a blip backoff ends the turn at once", async () => {
    process.env.FAKE_CLAUDE_TRANSIENTS = "9";
    process.env.FAKE_CLAUDE_BLIP_TEXT = "Failed to authenticate. API Error: 403 Attention Required! | Cloudflare";
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches-blip-stop");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "60";
    await create();
    await instance.adapter.sendTurn({ threadId: "t-blip-stop", text: "go" });

    await recorder.until((e) => e.type === "turn.retrying");
    await instance.adapter.interruptTurn("t-blip-stop");
    expect(await recorder.until((e) => e.type === "turn.completed", 2_000)).toMatchObject({ ok: false, stopReason: "interrupted" });
    expect(recorder.events.filter((e) => e.type === "turn.retrying")).toHaveLength(1);
    expect(recorder.events.some((e) => e.type === "runtime.error")).toBe(false);
  }, 20_000);

  it("never retries a real sign-in failure result", async () => {
    process.env.FAKE_CLAUDE_TRANSIENTS = "1";
    process.env.FAKE_CLAUDE_BLIP_TEXT = "Failed to authenticate. API Error: 403 Forbidden";
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches-blip-auth");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    await create();
    await instance.adapter.sendTurn({ threadId: "t-blip-auth", text: "go" });

    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
    expect(recorder.events.filter((e) => e.type === "runtime.error")).toHaveLength(1);
  }, 20_000);

  it("stops retrying at the attempt cap and settles the turn as failed", async () => {
    process.env.FAKE_CLAUDE_TRANSIENTS = "9";
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches-cap");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    await create();
    await instance.adapter.sendTurn({ threadId: "t-cap", text: "go" });

    await recorder.until((e) => e.type === "turn.completed" && e.ok === false);
    const retries = recorder.events.filter((e) => e.type === "turn.retrying");
    expect(retries.map((e) => e.attempt)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(recorder.events.some((e) => e.type === "runtime.error")).toBe(true);
  }, 20_000);

  it("gives a later turn on the same thread a fresh retry budget", async () => {
    process.env.FAKE_CLAUDE_TRANSIENTS = "16";
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches-fresh-budget");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    await create();

    await instance.adapter.sendTurn({ threadId: "t-fresh-budget", text: "one" });
    const firstDone = await recorder.until((e) => e.type === "turn.completed");
    await instance.adapter.sendTurn({ threadId: "t-fresh-budget", text: "two" });
    await recorder.until((e) => e.type === "turn.completed" && e.eventId !== firstDone.eventId);

    expect(recorder.events.filter((e) => e.type === "turn.retrying").map((e) => e.attempt)).toEqual([1, 2, 3, 4, 5, 6, 7, 1, 2, 3, 4, 5, 6, 7]);
  }, 20_000);

  it("retries the turn a retained process is running, not the one that spawned it", async () => {
    process.env.FAKE_CLAUDE_TRANSIENTS = "1";
    process.env.FAKE_CLAUDE_TRANSIENT_AFTER = "1";
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches-warm");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    await create();
    const first = await instance.adapter.sendTurn({ threadId: "t-warm-retry", text: "one" });
    const firstDone = await recorder.until((e) => e.type === "turn.completed");
    expect(firstDone).toMatchObject({ turnId: first.turnId, ok: true });
    const announced = (recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;

    // the retained process runs the second turn and dies before a delta;
    // only the relaunch sees the dump path, so it records what was resent
    const dump = join(scratch, "warm-retry-dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const second = await instance.adapter.sendTurn({ threadId: "t-warm-retry", text: "two", resumeCursor: announced });
    const done = await recorder.until((e) => e.type === "turn.completed" && e.eventId !== firstDone.eventId);

    expect(done).toMatchObject({ turnId: second.turnId, ok: true });
    expect(recorder.events.filter((e) => e.type === "turn.retrying")).toEqual([
      expect.objectContaining({ turnId: second.turnId, attempt: 1 }),
    ]);
    // the warm turn's own init, then the relaunch's: all under the second id
    const later = recorder.events.slice(recorder.events.indexOf(firstDone) + 1).filter((e) => e.type === "session.started");
    expect(later.length).toBeGreaterThanOrEqual(2);
    expect(new Set(later.map((e) => e.turnId))).toEqual(new Set([second.turnId]));
    expect(later.at(-1)).toMatchObject({ sessionId: announced });
    const relaunch = JSON.parse(readFileSync(dump, "utf8")) as { argv: string[]; prompt: { message: { content: string } } };
    expect(relaunch.argv).toContain("--resume");
    expect(relaunch.prompt.message.content).toBe("two");
    expect(recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text")).toHaveLength(2);
  }, 20_000);

  it("never retries a terminal (auth-shaped) exit", async () => {
    await create("exit-early"); // exit 3 with no transient vocabulary — terminal
    await instance.adapter.sendTurn({ threadId: "t-terminal", text: "go" });

    await recorder.until((e) => e.type === "turn.completed" && e.ok === false);
    expect(recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
  }, 20_000);

  it("never retries after assistant text already streamed (duplicate-text hazard)", async () => {
    process.env.FAKE_CLAUDE_TRANSIENTS = "9";
    process.env.FAKE_CLAUDE_PARTIAL_FAILS = "1";
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches-partial");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    await create();
    await instance.adapter.sendTurn({ threadId: "t-partial", text: "go" });

    await recorder.until((e) => e.type === "turn.completed" && e.ok === false);
    expect(recorder.events.some((e) => e.type === "content.delta" && e.streamKind === "assistant_text")).toBe(true);
    expect(recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
  }, 20_000);

  it.each(["command", "answer"])("never sends the prompt again once the turn has a whole %s", async (what) => {
    process.env.FAKE_CLAUDE_TRANSIENTS = "9";
    process.env.FAKE_CLAUDE_PARTIAL_FAILS = what;
    process.env.FAKE_CLAUDE_STATE = join(scratch, `launches-whole-${what}`);
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    await create();
    await instance.adapter.sendTurn({ threadId: `t-whole-${what}`, text: "go" });

    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: false });
    expect(recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
    expect(readFileSync(process.env.FAKE_CLAUDE_STATE, "utf8")).toBe("1");
  }, 20_000);

  it.each(["command", "answer"])("never starts over from what a tool says of a session once the turn has a whole %s", async (what) => {
    process.env.FAKE_CLAUDE_TRANSIENTS = "1";
    process.env.FAKE_CLAUDE_PARTIAL_FAILS = what;
    process.env.FAKE_CLAUDE_BLIP_TEXT = "notes server: session not found";
    process.env.FAKE_CLAUDE_STATE = join(scratch, `launches-words-${what}`);
    await create();
    await instance.adapter.sendTurn({ threadId: `t-words-${what}`, text: "go", resumeCursor: "kept-session", resumeFallback: { text: "go" } });

    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: false });
    expect(recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
    expect(readFileSync(process.env.FAKE_CLAUDE_STATE, "utf8")).toBe("1");
  }, 20_000);

  it("an interrupt during the retry backoff cancels cleanly without a zombie relaunch", async () => {
    process.env.FAKE_CLAUDE_TRANSIENTS = "9";
    process.env.FAKE_CLAUDE_STATE = join(scratch, "launches-cancel");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "60"; // long backoff — we cancel inside it
    await create();
    await instance.adapter.sendTurn({ threadId: "t-cancel-backoff", text: "go" });

    await recorder.until((e) => e.type === "turn.retrying");
    await instance.adapter.interruptTurn("t-cancel-backoff");
    await recorder.until((e) => e.type === "turn.completed");
    // no second launch ever happened: no further retries, no extra replies
    expect(recorder.events.filter((e) => e.type === "turn.retrying")).toHaveLength(1);
    expect(recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text")).toHaveLength(0);
  }, 30_000);


  it("skips malformed protocol lines without losing the turn", async () => {
    await create("malformed");
    await instance.adapter.sendTurn({ threadId: "t-noise", text: "go" });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true });
  });

  it("a missing binary surfaces as spawn_error, and snapshot says unavailable", async () => {
    instance = await ClaudeDriver.create({
      instanceId: "claude-missing",
      displayName: undefined,
      environment: {},
      enabled: true,
      config: { cli: join(scratch, "does-not-exist"), permissionMode: "acceptEdits" },
    });
    recorder = recordEvents(instance.adapter);

    await instance.adapter.sendTurn({ threadId: "t-missing", text: "go" });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: false, stopReason: "spawn_error" });

    expect(await instance.snapshot()).toMatchObject({ state: "unavailable", cliMissing: true });
  });

  it("an installed CLI whose --version times out is not answering, not missing", async () => {
    process.env.SLOW_VERSION_DELAY_MS = "20000";
    try {
      instance = await ClaudeDriver.create({
        instanceId: "claude-slow",
        displayName: undefined,
        environment: { SLOW_VERSION_DELAY_MS: "20000" },
        enabled: true,
        config: { cli: SLOW_CLI, permissionMode: "acceptEdits" },
      });
      const snap = await instance.snapshot();
      expect(snap).toMatchObject({ state: "unavailable", reason: `\`${SLOW_CLI}\` did not answer --version` });
      expect(snap.cliMissing).toBe(false);
    } finally {
      delete process.env.SLOW_VERSION_DELAY_MS;
    }
  });

  it("a missing project folder is named in the spawn error", async () => {
    await create();
    const missing = join(scratch, "moved-away");
    await instance.adapter.sendTurn({ threadId: "t-no-cwd", text: "go", cwd: missing });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: false, stopReason: "spawn_error" });
    expect(recorder.events.find((e) => e.type === "runtime.error")).toMatchObject({
      message: expect.stringContaining(`Project folder not found: \`${missing}\``),
      setup: false,
    });
  });

  it("brokers a permission ask into request.opened and answers over the socket", async () => {
    await create("hang");
    await instance.adapter.sendTurn({
      threadId: "t-perm-abc",
      text: "go",
      integrations: {
        localComputer: {
          command: "/cua-driver",
          args: ["mcp"],
          env: {},
          platform: "linux",
          scope: "local-computer",
        },
      },
    });
    await recorder.until((e) => e.type === "session.started");

    // connect as the MCP proxy would and raise an ask — unix socket on
    // POSIX, named pipe on Windows, same one the driver handed the proxy
    const conn = connect(permissionSocketPath("t-perm-abc"));
    const answered = new Promise<{ behavior: string }>((resolve) => {
      let buf = "";
      conn.on("data", (c) => {
        buf += c;
        const nl = buf.indexOf("\n");
        if (nl !== -1) resolve(JSON.parse(buf.slice(0, nl)));
      });
    });
    await new Promise<void>((resolve, reject) => {
      conn.on("connect", resolve);
      conn.on("error", reject);
    });
    conn.write(JSON.stringify({ t: "ask", id: "ask-1", tool: "Bash", input: { command: "rm -rf scratch" } }) + "\n");

    const opened = await recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({
      requestType: "permission",
      tool: "Bash",
      summary: "rm -rf scratch",
      inputDigest: inputDigest({ command: "rm -rf scratch" }),
      requestId: "ask-1",
    });
    // a plain CLI tool never carries the desktop-control approval scope,
    // so the UI can offer a remembered grant for it
    expect(opened).toHaveProperty("approvalScope", undefined);

    // the outcome names exactly what was granted: this action, once
    await expect(instance.adapter.respondToRequest("t-perm-abc", "ask-1", { behavior: "allow" })).resolves.toBe("allowed-once");
    expect(await answered).toMatchObject({ behavior: "allow" });
    const resolved = await recorder.until((e) => e.type === "request.resolved");
    expect(resolved).toMatchObject({ behavior: "allow", source: "user" });
    expect(resolved).toHaveProperty("approvalScope", undefined);

    // a real desktop-control tool keeps the local-computer scope, which
    // suppresses remembered grants — desktop actions must be approved
    // one at a time
    const answered2 = new Promise<{ behavior: string }>((resolve) => {
      let buf = "";
      conn.on("data", (c) => {
        buf += c;
        const nl = buf.indexOf("\n");
        if (nl !== -1) resolve(JSON.parse(buf.slice(0, nl)));
      });
    });
    conn.write(
      JSON.stringify({ t: "ask", id: "ask-2", tool: "mcp__computer__screenshot", input: {} }) + "\n",
    );
    const opened2 = await recorder.until((e) => e.requestId === "ask-2" && e.type === "request.opened");
    expect(opened2).toHaveProperty("approvalScope", "local-computer");
    await expect(instance.adapter.respondToRequest("t-perm-abc", "ask-2", { behavior: "allow" })).resolves.toBe("allowed-once");
    expect(await answered2).toMatchObject({ behavior: "allow" });
    const resolved2 = await recorder.until((e) => e.requestId === "ask-2" && e.type === "request.resolved");
    expect(resolved2).toHaveProperty("approvalScope", "local-computer");

    conn.end();
    await instance.adapter.interruptTurn("t-perm-abc");
    await recorder.until((e) => e.type === "turn.completed");
  });

  describe("the desktop guard in an attended Auto turn", () => {
    const index = ts.createSourceFile("index.ts", readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "index.ts"), "utf8"), ts.ScriptTarget.Latest, true);
    let fold: ts.CaseClause | undefined;
    ts.forEachChild(index, function walk(node): void {
      if (ts.isCaseClause(node) && node.expression.getText(index) === '"request.opened"') fold = node;
      ts.forEachChild(node, walk);
    });
    const js = (code: string) => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
    const owner = { id: "b-owner", name: "Owner Bot", autoApprove: true };
    const localComputer = { command: "/cua-driver", args: ["mcp"], env: {}, platform: "linux" as const, scope: "local-computer" as const };

    /** index.ts's request.opened fold for an owner's direct chat, up to its first break. */
    function harness(event: RuntimeEvent) {
      expect(fold).toBeDefined();
      const respondToRequest = vi.fn(async () => "delivered");
      const pushMessage = vi.fn((message: object) => ({ id: "m1", ...message }));
      const scope = {
        ...autoApprove,
        event, bot: owner, speaker: undefined, group: undefined, store: {}, readOnlyTurnThreads: new Set(), readOnlyAskTurn: () => false, teammateAskTurn: () => false,
        isUnattended: () => false, origin: undefined, turnCwdByThread: new Map(), registry: new Map(), botAccounts: { instance: () => ({ adapter: { respondToRequest } }) }, pushMessage, appendDecision: vi.fn(), DATA_DIR,
      };
      new Function(...Object.keys(scope), js(`switch (event.type) { ${fold!.getText(index)} }`))(...Object.values(scope));
      return { respondToRequest, pushMessage };
    }

    /** The verdict that fold reaches, before it shows a card or answers. */
    function verdictFor(event: RuntimeEvent) {
      let init: ts.Expression | undefined;
      fold!.forEachChild(function walk(node): void {
        if (ts.isVariableDeclaration(node) && node.name.getText(index) === "verdict") init ??= node.initializer;
        ts.forEachChild(node, walk);
      });
      expect(init).toBeDefined();
      const scope = { ...autoApprove, event, asker: owner, permission: true, readOnly: false, cardless: Boolean("background" in event && event.background), unattended: false, webhook: false, origin: undefined, turnCwdByThread: new Map() };
      return new Function(...Object.keys(scope), js(`return (${init!.getText(index)});`))(...Object.values(scope)) as autoApprove.AutoVerdict | null;
    }

    const opened = async (threadId: string, ask: Record<string, unknown>) => {
      const { conn } = await askBetween(threadId, ask);
      const event = await recorder.until((e) => e.type === "request.opened" && e.requestId === ask.id);
      conn.end();
      return event;
    };

    it("judges a desktop action by its whole input, not the cut card summary", async () => {
      await create("hang");
      await instance.adapter.sendTurn({ threadId: "t-host-guard", text: "go", approval: "auto", attended: true, integrations: { localComputer } });
      await recorder.until((e) => e.type === "session.started");

      const typed = await opened("t-host-guard", { id: "ask-long", tool: "mcp__computer__type_text", input: { text: `${"meeting notes ".repeat(20)}\nrm -rf ~\n` } });
      expect(typed).toMatchObject({ approvalScope: "local-computer" });
      if (typed.type !== "request.opened") throw new Error("missing permission request");
      expect(typed.summary).toHaveLength(200);
      expect(typed.summary).not.toContain("rm -rf");
      expect(verdictFor(typed)).toMatchObject({ approve: null, source: "destructive-guard" });

      const keys = await opened("t-host-guard", { id: "ask-field", tool: "mcp__computer__computer_exec", input: { command: "cat notes.txt", files: ["~/.aws/credentials"] } });
      expect(verdictFor(keys)).toMatchObject({ approve: null, source: "sensitive-guard" });

      await instance.adapter.interruptTurn("t-host-guard");
      await recorder.until((e) => e.type === "turn.completed");
    });

    it("skips a desktop action too large or malformed to check whole, telling the bot why", async () => {
      await create("hang");
      await instance.adapter.sendTurn({ threadId: "t-host-big", text: "go", approval: "auto", attended: true, integrations: { localComputer } });
      await recorder.until((e) => e.type === "session.started");

      for (const [id, input, reason] of [
        ["ask-big", { text: "a".repeat(70_000) }, "too large"],
        ["ask-odd", "rm -rf ~", "can't be read"],
        ["ask-deep", Array.from({ length: 100 }).reduce<object>((inner) => ({ a: inner }), { text: "rm -rf ~" }), "can't be read"],
      ] as const) {
        const { respondToRequest, pushMessage } = harness(await opened("t-host-big", { id, tool: "mcp__computer__type_text", input }));
        await vi.waitFor(() => expect(pushMessage).toHaveBeenCalled());
        expect(respondToRequest.mock.calls).toEqual([["t-host-big", id, { behavior: "deny", message: expect.stringContaining(reason) }]]);
      }

      await instance.adapter.interruptTurn("t-host-big");
      await recorder.until((e) => e.type === "turn.completed");
    });

    it("still auto-approves everyday Auto work, on the desktop and off it", async () => {
      await create("hang");
      await instance.adapter.sendTurn({ threadId: "t-host-ok", text: "go", approval: "auto", attended: true, integrations: { localComputer } });
      await recorder.until((e) => e.type === "session.started");
      for (const [id, tool, input] of [
        ["ask-click", "mcp__computer__click", { x: 120, y: 48 }],
        ["ask-prose", "mcp__computer__type_text", { text: "Dear team, ".repeat(40) }],
        ["ask-shot", "mcp__computer__screenshot", {}],
      ] as const) {
        const { respondToRequest } = harness(await opened("t-host-ok", { id, tool, input }));
        await vi.waitFor(() => expect(respondToRequest.mock.calls).toEqual([["t-host-ok", id, { behavior: "allow" }]]));
      }
      await instance.adapter.interruptTurn("t-host-ok");
      await recorder.until((e) => e.type === "turn.completed");

      await instance.adapter.sendTurn({ threadId: "t-plain-auto", text: "go", approval: "auto", attended: true });
      await recorder.until((e) => e.type === "session.started" && e.threadId === "t-plain-auto");
      for (const [id, command] of [["ask-test", "npm test"], ["ask-clean", "rm -rf dist"]]) {
        const { respondToRequest } = harness(await opened("t-plain-auto", { id, tool: "Bash", input: { command } }));
        await vi.waitFor(() => expect(respondToRequest.mock.calls).toEqual([["t-plain-auto", id, { behavior: "allow" }]]));
      }
      await instance.adapter.interruptTurn("t-plain-auto");
      await recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-plain-auto");
    });
  });

  it("digests every ask field, so one URL with different prompts stays distinct", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ threadId: "t-digest", text: "go" });
    await recorder.until((e) => e.type === "session.started");

    const conn = await connectSocket(permissionSocketPath("t-digest"));
    const url = "https://example.com/docs";
    const send = (id: string, input: Record<string, unknown>) =>
      conn.write(JSON.stringify({ t: "ask", id, tool: "WebFetch", input }) + "\n");
    send("fetch-a", { url, prompt: "list the endpoints" });
    send("fetch-b", { url, prompt: "summarize auth" });
    send("fetch-c", { prompt: "list the endpoints", url });
    const a = await recorder.until((e) => e.type === "request.opened" && e.requestId === "fetch-a");
    const b = await recorder.until((e) => e.type === "request.opened" && e.requestId === "fetch-b");
    const c = await recorder.until((e) => e.type === "request.opened" && e.requestId === "fetch-c");
    expect(a).toMatchObject({ summary: url });
    expect(b).toMatchObject({ summary: url });
    if (a.type !== "request.opened" || b.type !== "request.opened" || c.type !== "request.opened") throw new Error("missing asks");
    expect(a.inputDigest).not.toBe(b.inputDigest);
    expect(c.inputDigest).toBe(a.inputDigest);

    conn.end();
    await instance.adapter.interruptTurn("t-digest");
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("resolves a destructive Bash ask in Auto mode without a user answer", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ threadId: "t-auto-destructive", text: "go", approval: "auto" });
    await recorder.until((e) => e.type === "session.started");

    const conn = await connectSocket(permissionSocketPath("t-auto-destructive"));
    const nextAnswer = answerQueue(conn);
    const command = "rm -rf scratch; cd project && git diff";
    conn.write(JSON.stringify({ t: "ask", id: "ask-destructive", tool: "Bash", input: { command } }) + "\n");

    const opened = await recorder.until((e) => e.type === "request.opened" && e.requestId === "ask-destructive");
    expect(opened).toMatchObject({ requestType: "permission", tool: "Bash", summary: command });
    if (opened.type !== "request.opened") throw new Error("missing permission request");
    expect(autoVerdict({}, opened.tool, opened.summary).approve).toBeNull();
    expect(autoVerdict({ autoApprove: true }, opened.tool, opened.summary).approve).toBe("auto-approved Bash");
    await expect(instance.adapter.respondToRequest(opened.threadId, opened.requestId!, { behavior: "allow" })).resolves.toBe("allowed-once");
    expect(await nextAnswer()).toMatchObject({ behavior: "allow" });

    conn.end();
    await instance.adapter.interruptTurn("t-auto-destructive");
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("holds edits and commands for Allow/Deny in Ask mode, over the user's own allow list", async () => {
    process.env.FAKE_CLAUDE_USER_ALLOW = "Write,Edit,Bash";
    await create("edit");
    const dump = join(scratch, "ask-dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-ask-edits", text: "go", cwd: scratch, approval: "ask" });

    const write = await recorder.until((e) => e.type === "request.opened" && e.tool === "Write");
    expect(existsSync(join(scratch, "made.txt"))).toBe(false);
    await expect(instance.adapter.respondToRequest("t-ask-edits", write.requestId!, { behavior: "allow" })).resolves.toBe(
      "allowed-once",
    );
    const bash = await recorder.until((e) => e.type === "request.opened" && e.tool === "Bash");
    expect(existsSync(join(scratch, "made.txt"))).toBe(true);
    await instance.adapter.respondToRequest("t-ask-edits", bash.requestId!, { behavior: "deny" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(existsSync(join(scratch, "ran.txt"))).toBe(false);

    const { argv } = JSON.parse(readFileSync(dump, "utf8"));
    expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("default");
    expect(JSON.parse(argv[argv.indexOf("--settings") + 1])).toMatchObject({
      sandbox: { autoAllowBashIfSandboxed: false },
    });
  });

  it("lets the user's own allow list run commands unasked in Auto mode", async () => {
    process.env.FAKE_CLAUDE_USER_ALLOW = "Write,Edit,Bash";
    await create("edit");
    const dump = join(scratch, "auto-dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-auto-edits", text: "go", cwd: scratch, approval: "auto" });

    const first = await recorder.until((e) => e.type === "turn.completed" || e.type === "request.opened");
    expect(first.type).toBe("turn.completed");
    expect(existsSync(join(scratch, "made.txt"))).toBe(true);
    expect(existsSync(join(scratch, "ran.txt"))).toBe(true);

    const { argv } = JSON.parse(readFileSync(dump, "utf8"));
    expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
    expect(argv).not.toContain("--settings");
  });

  describe("Wink tools in Ask and Auto", () => {
    const stdio = { command: process.execPath, args: ["/fake/proxy.js"], env: {} };
    const play = async (approval: "ask" | "auto", tool: string) => {
      process.env.FAKE_CLAUDE_TOOL = tool;
      await create("wink-tool");
      const threadId = `t-wink-${approval}-${tool}`;
      await instance.adapter.sendTurn({ threadId, text: "go", cwd: scratch, approval, integrations: { agents: stdio, phone: stdio } });
      return { threadId, first: await recorder.until((e) => e.type === "turn.completed" || e.type === "request.opened") };
    };
    it.each(["mcp__agents__generate_image", "mcp__agents__call_api", "mcp__agents__create_bot", "mcp__phone__tap"])(
      "Ask holds %s for the Ask card and never runs it on a deny",
      async (tool) => {
        const { threadId, first } = await play("ask", tool);
        expect(first).toMatchObject({ type: "request.opened", requestType: "permission", tool });
        await instance.adapter.respondToRequest(threadId, first.requestId!, { behavior: "deny" });
        await recorder.until((e) => e.type === "turn.completed");
        expect(existsSync(join(scratch, "ran-tool.txt"))).toBe(false);
      },
    );

    it.each(["mcp__agents__generate_image", "mcp__phone__tap"])("Ask holds %s for the card over the user's own allow rule", async (tool) => {
      process.env.FAKE_CLAUDE_USER_ALLOW = "mcp__agents,mcp__phone";
      const { threadId, first } = await play("ask", tool);
      expect(first).toMatchObject({ type: "request.opened", requestType: "permission", tool });
      await instance.adapter.respondToRequest(threadId, first.requestId!, { behavior: "deny" });
      await recorder.until((e) => e.type === "turn.completed");
      expect(existsSync(join(scratch, "ran-tool.txt"))).toBe(false);
    });

    it.each(["mcp__agents__list_bots", "mcp__agents__ask_user", "mcp__agents__update_task_state", "mcp__phone__read_screen"])(
      "Ask runs read-only %s with no card",
      async (tool) => {
        const { first } = await play("ask", tool);
        expect(first.type).toBe("turn.completed");
        expect(readFileSync(join(scratch, "ran-tool.txt"), "utf8")).toBe(tool);
      },
    );

    it.each(["mcp__agents__generate_image", "mcp__agents__create_bot", "mcp__phone__tap", "mcp__agents__list_bots"])(
      "Auto still runs %s with no card",
      async (tool) => {
        const { first } = await play("auto", tool);
        expect(first.type).toBe("turn.completed");
        expect(readFileSync(join(scratch, "ran-tool.txt"), "utf8")).toBe(tool);
      },
    );
  });

  it("leaves the permission mode to a defaultMode in the user's own settings", async () => {
    const configDir = join(scratch, "own-claude-config");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "settings.json"), JSON.stringify({ permissions: { defaultMode: "bypassPermissions" } }));
    await create(undefined, { CLAUDE_CONFIG_DIR: configDir });
    const dump = join(scratch, "own-mode-dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-own-mode", text: "go", cwd: scratch, approval: "auto" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).argv).not.toContain("--permission-mode");

    rmSync(dump);
    const ask = await instance.adapter.sendTurn({ threadId: "t-own-mode-ask", text: "go", cwd: scratch, approval: "ask" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === ask.turnId);
    const { argv } = JSON.parse(readFileSync(dump, "utf8"));
    expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("default");

    rmSync(dump);
    const desktop = await instance.adapter.sendTurn({
      threadId: "t-own-mode-desktop",
      text: "go",
      cwd: scratch,
      approval: "auto",
      integrations: { localComputer: { command: "/cua-driver", args: ["mcp"], env: {}, platform: "linux", scope: "local-computer" } },
    });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === desktop.turnId);
    const desktopArgv = JSON.parse(readFileSync(dump, "utf8")).argv;
    expect(desktopArgv[desktopArgv.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
  });

  it("respawns a warm session under the new mode when the chip flips", async () => {
    await create();
    const dump = join(scratch, "flip-dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-flip", text: "one", approval: "auto" });
    await recorder.until((e) => e.type === "turn.completed");
    rmSync(dump);
    const started = recorder.events.find((e) => e.type === "session.started");
    const announced = started?.type === "session.started" ? started.sessionId : null;
    const second = await instance.adapter.sendTurn({ threadId: "t-flip", text: "two", resumeCursor: announced, approval: "ask" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    const { argv, mcpConfig } = JSON.parse(readFileSync(dump, "utf8"));
    expect(argv).toContain("--resume");
    expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("default");
    expect(mcpConfig.mcpServers.ogb.args[1]).toBe(permissionSocketPath("t-flip", 2));
  });

  it("answers to unknown or already-resolved asks resolve `unavailable` — typed, never a throw", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ threadId: "t-perm-2", text: "go" });
    await expect(instance.adapter.respondToRequest("t-perm-2", "never-asked", { behavior: "allow" })).resolves.toBe("unavailable");
    // and a thread with no turn at all is the same answer
    await expect(instance.adapter.respondToRequest("no-such-thread", "x", { behavior: "deny" })).resolves.toBe("unavailable");
    await instance.adapter.interruptTurn("t-perm-2");
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("resolves a pending ask as a system denial when the turn is interrupted", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ threadId: "t-perm-stop", text: "go" });
    await recorder.until((e) => e.type === "session.started");

    const conn = connect(permissionSocketPath("t-perm-stop"));
    await new Promise<void>((resolve, reject) => {
      conn.on("connect", resolve);
      conn.on("error", reject);
    });
    conn.write(JSON.stringify({ t: "ask", id: "ask-stop", tool: "Bash", input: { command: "sleep 60" } }) + "\n");
    await recorder.until((e) => e.type === "request.opened" && e.requestId === "ask-stop");

    await instance.adapter.interruptTurn("t-perm-stop");
    const resolved = await recorder.until((e) => e.type === "request.resolved" && e.requestId === "ask-stop");
    expect(resolved).toMatchObject({ behavior: "deny", source: "system" });
    await recorder.until((e) => e.type === "turn.completed");
    conn.end();
  });

  it("denies a colliding ask id on the same connection without orphaning the original", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ threadId: COLLISION_THREAD_IDS[0], text: "go" });
    await recorder.until((e) => e.type === "session.started");

    const conn = await connectSocket(permissionSocketPath(COLLISION_THREAD_IDS[0]));
    const nextAnswer = answerQueue(conn);

    // two asks with the same id on one connection, second sent before the
    // first is resolved
    conn.write(JSON.stringify({ t: "ask", id: "dup-1", tool: "Bash", input: { command: "echo one" } }) + "\n");
    await recorder.until((e) => e.type === "request.opened" && e.requestId === "dup-1");
    conn.write(JSON.stringify({ t: "ask", id: "dup-1", tool: "Bash", input: { command: "echo two" } }) + "\n");

    // the collision is denied immediately, on the wire, with the duplicate's
    // own id and the fixed denial message — and without a second
    // request.opened ever firing for it
    expect(await nextAnswer()).toMatchObject({
      id: "dup-1",
      behavior: "deny",
      message: "Wink: duplicate ask id - skipping this request.",
    });
    expect(recorder.events.filter((e) => e.type === "request.opened" && e.requestId === "dup-1")).toHaveLength(1);

    // the original ask is untouched and still resolves normally
    await expect(instance.adapter.respondToRequest(COLLISION_THREAD_IDS[0], "dup-1", { behavior: "allow" })).resolves.toBe(
      "allowed-once",
    );
    expect(await nextAnswer()).toMatchObject({ behavior: "allow" });

    conn.end();
    await instance.adapter.interruptTurn(COLLISION_THREAD_IDS[0]);
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("denies a colliding ask id from a second connection on the same broker", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ threadId: COLLISION_THREAD_IDS[1], text: "go" });
    await recorder.until((e) => e.type === "session.started");

    const conn1 = await connectSocket(permissionSocketPath(COLLISION_THREAD_IDS[1]));
    conn1.write(JSON.stringify({ t: "ask", id: "dup-2", tool: "Bash", input: { command: "echo one" } }) + "\n");
    await recorder.until((e) => e.type === "request.opened" && e.requestId === "dup-2");

    // `pending` is shared across every connection on the broker, so a
    // second connection reusing the same id must collide too
    const conn2 = await connectSocket(permissionSocketPath(COLLISION_THREAD_IDS[1]));
    const conn2Answer = answerQueue(conn2)();
    conn2.write(JSON.stringify({ t: "ask", id: "dup-2", tool: "Bash", input: { command: "echo two" } }) + "\n");
    expect(await conn2Answer).toMatchObject({
      id: "dup-2",
      behavior: "deny",
      message: "Wink: duplicate ask id - skipping this request.",
    });
    expect(recorder.events.filter((e) => e.type === "request.opened" && e.requestId === "dup-2")).toHaveLength(1);

    // the original, opened on conn1, still resolves normally
    await expect(instance.adapter.respondToRequest(COLLISION_THREAD_IDS[1], "dup-2", { behavior: "allow" })).resolves.toBe(
      "allowed-once",
    );

    conn1.end();
    conn2.end();
    await instance.adapter.interruptTurn(COLLISION_THREAD_IDS[1]);
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("accepts an ask id reused after the original already resolved — not a collision", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ threadId: COLLISION_THREAD_IDS[2], text: "go" });
    await recorder.until((e) => e.type === "session.started");

    const conn = await connectSocket(permissionSocketPath(COLLISION_THREAD_IDS[2]));

    conn.write(JSON.stringify({ t: "ask", id: "dup-3", tool: "Bash", input: { command: "echo one" } }) + "\n");
    await recorder.until((e) => e.type === "request.opened" && e.requestId === "dup-3" && e.summary === "echo one");
    await expect(instance.adapter.respondToRequest(COLLISION_THREAD_IDS[2], "dup-3", { behavior: "allow" })).resolves.toBe(
      "allowed-once",
    );

    // the id is free again once its ask resolved — reusing it is not a
    // collision and should open normally (distinct summary proves this is a
    // fresh request.opened, not the first one already seen by the recorder)
    conn.write(JSON.stringify({ t: "ask", id: "dup-3", tool: "Bash", input: { command: "echo two" } }) + "\n");
    await recorder.until((e) => e.type === "request.opened" && e.requestId === "dup-3" && e.summary === "echo two");
    await expect(instance.adapter.respondToRequest(COLLISION_THREAD_IDS[2], "dup-3", { behavior: "allow" })).resolves.toBe(
      "allowed-once",
    );

    conn.end();
    await instance.adapter.interruptTurn(COLLISION_THREAD_IDS[2]);
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("denies a colliding ask id for question-kind asks too, without disturbing the original", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ threadId: COLLISION_THREAD_IDS[3], text: "go" });
    await recorder.until((e) => e.type === "session.started");

    const conn = await connectSocket(permissionSocketPath(COLLISION_THREAD_IDS[3]));
    const nextAnswer = answerQueue(conn);

    conn.write(JSON.stringify({ t: "ask", id: "dup-4", kind: "question", tool: "ask_user", input: { question: "one?" } }) + "\n");
    await recorder.until((e) => e.type === "request.opened" && e.requestId === "dup-4");
    conn.write(JSON.stringify({ t: "ask", id: "dup-4", kind: "question", tool: "ask_user", input: { question: "two?" } }) + "\n");

    // same collision guard applies regardless of ask kind
    expect(await nextAnswer()).toMatchObject({
      id: "dup-4",
      behavior: "deny",
      message: "Wink: duplicate ask id - skipping this request.",
    });
    expect(recorder.events.filter((e) => e.type === "request.opened" && e.requestId === "dup-4")).toHaveLength(1);

    // the original question is untouched and still resolves normally
    await expect(
      instance.adapter.respondToRequest(COLLISION_THREAD_IDS[3], "dup-4", { behavior: "answer", message: "yes" }),
    ).resolves.toBe("answered");
    expect(await nextAnswer()).toMatchObject({ behavior: "answer" });

    conn.end();
    await instance.adapter.interruptTurn(COLLISION_THREAD_IDS[3]);
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("drops a late ask on an already-closed broker instead of a dead card (#211)", async () => {
    await create("hang");
    await instance.adapter.sendTurn({ threadId: "t-perm-late", text: "go" });
    await recorder.until((e) => e.type === "session.started");

    // Same connection stays open across the turn ending — the exact
    // condition that let a still-alive child raise an unanswerable card.
    const conn = connect(permissionSocketPath("t-perm-late"));
    await new Promise<void>((resolve, reject) => {
      conn.on("connect", resolve);
      conn.on("error", reject);
    });

    await instance.adapter.interruptTurn("t-perm-late");
    await recorder.until((e) => e.type === "turn.completed");

    const opensBefore = recorder.events.filter((e) => e.type === "request.opened").length;
    const reply = new Promise<{ id: string; behavior: string; message?: string }>((resolve) => {
      let buf = "";
      conn.on("data", (c) => {
        buf += c;
        const nl = buf.indexOf("\n");
        if (nl !== -1) resolve(JSON.parse(buf.slice(0, nl)));
      });
    });
    conn.write(JSON.stringify({ t: "ask", id: "ask-late", tool: "Bash", input: { command: "rm -rf /" } }) + "\n");

    // A dead card is a request.opened with no way to ever answer it — assert
    // the late ask never becomes one, and the connection still gets a
    // definite reply rather than hanging forever.
    expect(await reply).toMatchObject({
      id: "ask-late",
      behavior: "deny",
      message: "Wink: the turn ended",
    });
    expect(recorder.events.filter((e) => e.type === "request.opened")).toHaveLength(opensBefore);
    await expect(instance.adapter.respondToRequest("t-perm-late", "ask-late", { behavior: "allow" })).resolves.toBe(
      "unavailable",
    );

    conn.end();
  });

  it("drops a late question on an already-closed broker with an answer, not a deny (#211)", async () => {
    // systemEndedReply(kind) branches on "question" vs "permission" — cover
    // the question arm too, since the deny arm above doesn't exercise it.
    await create("hang");
    await instance.adapter.sendTurn({ threadId: "t-question-late", text: "go" });
    await recorder.until((e) => e.type === "session.started");

    const conn = connect(permissionSocketPath("t-question-late"));
    await new Promise<void>((resolve, reject) => {
      conn.on("connect", resolve);
      conn.on("error", reject);
    });

    await instance.adapter.interruptTurn("t-question-late");
    await recorder.until((e) => e.type === "turn.completed");

    const opensBefore = recorder.events.filter((e) => e.type === "request.opened").length;
    const reply = new Promise<{ id: string; behavior: string; message?: string }>((resolve) => {
      let buf = "";
      conn.on("data", (c) => {
        buf += c;
        const nl = buf.indexOf("\n");
        if (nl !== -1) resolve(JSON.parse(buf.slice(0, nl)));
      });
    });
    conn.write(JSON.stringify({ t: "ask", kind: "question", id: "q-late", tool: "ask_user", input: { question: "still there?" } }) + "\n");

    expect(await reply).toMatchObject({
      id: "q-late",
      behavior: "answer",
      message: "Wink: the turn is ending - wrap up.",
    });
    expect(recorder.events.filter((e) => e.type === "request.opened")).toHaveLength(opensBefore);
    await expect(
      instance.adapter.respondToRequest("t-question-late", "q-late", { behavior: "answer", message: "yes" }),
    ).resolves.toBe("unavailable");

    conn.end();
  });

  it("passes effort to the CLI, and omits the flag when unset", async () => {
    await create();
    const dump = join(scratch, "effort.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({ threadId: "t-effort", text: "hi", effort: "xhigh" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).toContain("--effort");
    expect(seen.argv[seen.argv.indexOf("--effort") + 1]).toBe("xhigh");
    expect(seen.argv.filter((a: string) => a === "--effort")).toHaveLength(1);
  });

  it("adds no effort flag when the turn has none", async () => {
    await create();
    const dump = join(scratch, "no-effort.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({ threadId: "t-no-effort", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).not.toContain("--effort");
  });

  it("passes --setting-sources project when leanStartup is true", async () => {
    await create();
    const dump = join(scratch, "lean.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({ threadId: "t-lean", text: "hi", leanStartup: true });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv[seen.argv.indexOf("--setting-sources") + 1]).toBe("project");
    expect(seen.argv.filter((a: string) => a === "--setting-sources")).toHaveLength(1);
    expect(seen.argv).not.toContain("--bare");
  });

  it("says once per tidy that the CLI shortened the session, for its own and not a subagent's", async () => {
    const boundary = { type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 367_000 } };
    const call = (id: string, name = "Bash") => ({ type: "assistant", message: { id: `msg-${id}`, content: [{ type: "tool_use", id, name, input: {} }] } });
    const fixture = join(scratch, "tidy.json");
    writeFileSync(fixture, JSON.stringify([
      call("a", "Task"), { ...boundary, parent_tool_use_id: "a" }, call("b"), boundary, call("c"), boundary,
      { type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", result: "Done." },
    ]));
    await create(undefined, { FAKE_CLAUDE_REPLY_FIXTURE: fixture });
    await instance.adapter.sendTurn({ threadId: "t-tidy", text: "go", cwd: scratch });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.filter((e) => ["session.compacted", "item.started", "turn.completed"].includes(e.type)).map((e) => e.type))
      .toEqual(["item.started", "item.started", "session.compacted", "item.started", "session.compacted", "turn.completed"]);
  });

  it("hands a found note to the running turn with its next tool call, once, never to a helper or on the last call of a quiet turn", async () => {
    const fixture = join(scratch, "note-back.json");
    const log = join(scratch, "note-back.jsonl");
    writeFileSync(fixture, JSON.stringify([
      { tool_hook: { tool_name: "Read", agent_id: "helper" } }, { tool_hook: { tool_name: "mcp__agents__no_reply_needed" } }, { tool_hook: { tool_name: "Read", session_id: "another" } }, { tool_hook: { tool_name: "Read" } }, { tool_hook: { tool_name: "Bash" } },
      { type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", result: "Done." },
    ]));
    await create(undefined, { FAKE_CLAUDE_REPLY_FIXTURE: fixture, FAKE_CLAUDE_COMPACT_LOG: log });
    let waiting = true;
    const noteBack = vi.fn(() => waiting ? { text: "Sidebar width: 240 px", given: () => { waiting = false; return () => { waiting = true; }; } } : undefined);
    await instance.adapter.sendTurn({ threadId: "t-note-back", text: "go", cwd: scratch, integrations: { agents: { command: process.execPath, args: [], env: {} } }, noteBack });
    await recorder.until((e) => e.type === "turn.completed");
    const answers = readFileSync(log, "utf8").trim().split("\n").map((row) => (JSON.parse(row) as Array<{ id: string; response: object }>).find(({ id }) => id === "note-back")!.response);
    expect(answers).toEqual([{}, {}, {}, { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "Sidebar width: 240 px" } }, {}]);
    expect(noteBack).toHaveBeenCalledTimes(2);
  });

  describe("the chat a shortened session gets back through its own hook", () => {
    const integrations = { agents: { command: process.execPath, args: [], env: {} } };
    const boundary = { type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 67_000 } };
    const call = (id: string, prompt = 20_000) => ({ type: "assistant", message: { id: `msg-${id}`, model: "claude-fake", content: [{ type: "tool_use", id, name: "Bash", input: {} }], usage: { input_tokens: prompt, output_tokens: 5 } } });
    const calls = (from: number, count: number) => Array.from({ length: count }, (_, at) => call(`c${from + at}`, 20_000 + (from + at) * 1_000));
    const log = () => join(scratch, "compact.jsonl");
    const run = async (messages: object[], turn: Partial<SendTurnInput> = {}, environment: Record<string, string> = {}) => {
      const fixture = join(scratch, "compact.json");
      writeFileSync(fixture, JSON.stringify([...messages, { type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", result: "Done." }]));
      await create(undefined, { FAKE_CLAUDE_REPLY_FIXTURE: fixture, FAKE_CLAUDE_COMPACT_LOG: log(), ...environment });
      await instance.adapter.sendTurn({ threadId: "t-chat-back", text: "go", cwd: scratch, integrations, ...turn });
      await recorder.until((e) => e.type === "turn.completed");
    };
    /** per shortening, the texts the CLI took, and how many callbacks it asked */
    const answers = () => readFileSync(log(), "utf8").trim().split("\n").map((line) => {
      const asked = JSON.parse(line) as Array<{ id: string; response: { hookSpecificOutput?: { hookEventName: string; additionalContext: string } } }>;
      for (const { response } of asked) if (!response.hookSpecificOutput) expect(response).toEqual({});
      return { asked: asked.length, texts: asked.flatMap(({ response }) => response.hookSpecificOutput?.hookEventName === "SessionStart" ? [response.hookSpecificOutput.additionalContext] : []) };
    });
    const shortenings = () => recorder.events.flatMap((e) => e.type === "session.compacted" ? [e.chatBack] : []);

    it("answers each part under its own id, says so, and asks with the session's own sizes", async () => {
      const chatBack = vi.fn(() => ["one", "two", "three"]);
      await run([call("a", 21_000), call("b", 60_000), boundary], { chatBack });
      expect(answers()).toEqual([{ asked: CHAT_PARTS, texts: ["one", "two", "three"] }]);
      expect(chatBack.mock.calls).toEqual([[{ first: 21_000, last: 60_000 }, undefined]]);
      expect(shortenings()).toEqual([true]);
    });

    it("uses the current threshold even for early hooks and forgets it at the boundary", async () => {
      vi.stubEnv("OMB_TIDY_QUARTER", "1");
      try {
        const chatBack = vi.fn(() => ["one"]);
        const compacting = { type: "system", subtype: "status", status: "compacting" };
        await run([call("a"), boundary, ...calls(1, 4), compacting, boundary],
          { chatBack }, { FAKE_CLAUDE_CONTEXT_USAGE: JSON.stringify([61_000, 65_000].map((autoCompactThreshold) => ({ autoCompactThreshold, isAutoCompactEnabled: true }))) });
        expect(answers()).toEqual([{ asked: CHAT_PARTS, texts: ["one"] }, { asked: CHAT_PARTS, texts: ["one"] }]);
        expect(chatBack.mock.calls).toEqual([[{ first: 20_000, last: 20_000 }, 61_000], [{ first: 20_000, last: 24_000 }, 65_000]]);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("answers early hooks with the recorded prompt when the engine declines the size request", async () => {
      vi.stubEnv("OMB_TIDY_QUARTER", "1");
      try {
        const chatBack = vi.fn(() => ["one"]);
        const compacting = { type: "system", subtype: "status", status: "compacting" };
        await run([call("a"), call("b", 60_000), compacting, compacting, boundary], { chatBack });
        expect(answers()).toEqual([{ asked: CHAT_PARTS, texts: ["one"] }]);
        expect(chatBack.mock.calls).toEqual([[{ first: 20_000, last: 60_000 }, undefined]]);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("gives an old picture as its words only", async () => {
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]);
      const text = `User: what is this <attached-image path="${saveImage(png, "image/png").path}" />`;
      await run([call("a"), boundary], { chatBack: () => [text] });
      expect(answers()).toEqual([{ asked: CHAT_PARTS, texts: [text] }]);
      expect(readFileSync(log(), "utf8")).not.toContain(png.toString("base64"));
    });

    it("gives nothing to a helper inside the session", async () => {
      const chatBack = vi.fn(() => ["one"]);
      await run([call("a"), { ...boundary, parent_tool_use_id: "a" }], { chatBack });
      expect(answers()).toEqual([{ asked: CHAT_PARTS, texts: [] }]);
      expect(chatBack).not.toHaveBeenCalled();
      expect(shortenings()).toEqual([]);
    });

    it.each([["no chat", undefined], ["no room", () => []]])("says the chat was not given: %s", async (_, chatBack) => {
      await run([call("a"), boundary], { chatBack });
      expect(answers()).toEqual([{ asked: CHAT_PARTS, texts: [] }]);
      expect(shortenings()).toEqual([undefined]);
    });

    it("says the chat was not given when the person turned hooks off or the CLI refuses them", async () => {
      const chatBack = vi.fn(() => ["one"]);
      await run([call("a"), boundary], { chatBack }, { FAKE_CLAUDE_INIT_REPLY: "error" });
      const off = join(scratch, "hooks-off");
      mkdirSync(off);
      writeFileSync(join(off, "settings.json"), JSON.stringify({ disableAllHooks: true }));
      recorder.stop();
      await instance.dispose();
      const refused = shortenings();
      await run([call("a"), boundary], { chatBack }, { CLAUDE_CONFIG_DIR: off });
      expect([refused, shortenings()]).toEqual([[undefined], [undefined]]);
      expect(chatBack).not.toHaveBeenCalled();
      expect(existsSync(log())).toBe(false);
    });

    /** several turns of one process; `post` comes after the turn's result */
    const turns = async (...each: Array<{ messages: object[]; chatBack?: SendTurnInput["chatBack"]; post?: object[]; turn?: Partial<SendTurnInput> }>) => {
      const fixture = join(scratch, "compact.json");
      await create(undefined, { FAKE_CLAUDE_REPLY_FIXTURE: fixture, FAKE_CLAUDE_COMPACT_LOG: log() });
      let resumeCursor: unknown;
      for (const { messages, chatBack, post = [], turn } of each) {
        writeFileSync(fixture, JSON.stringify([...messages, { type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", result: "Done." }, ...post]));
        const { turnId } = await instance.adapter.sendTurn({ threadId: "t-chat-back", text: "go", cwd: scratch, integrations, chatBack, resumeCursor, ...turn });
        await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
        resumeCursor = recorder.events.findLast((e) => e.type === "session.started")!.sessionId;
      }
    };

    it.each([["between turns", []], ["in a wake of its own", [call("w", 61_000)]]])("gives no turn's chat to a shortening %s, and names its session", async (_, wake) => {
      const chatBack = vi.fn(() => ["one"]);
      await turns({ messages: [call("a"), call("b", 60_000)], chatBack, post: [...wake, boundary] });
      const shortened = await recorder.until((e) => e.type === "session.compacted");
      expect(answers()).toEqual([{ asked: CHAT_PARTS, texts: [] }]);
      expect(chatBack).not.toHaveBeenCalled();
      const { sessionId } = await recorder.until((e) => e.type === "session.started") as Extract<RuntimeEvent, { type: "session.started" }>;
      expect(shortened).toMatchObject({ sessionId, point: 67_000, prompt: wake.length ? { first: 61_000, last: 61_000 } : undefined });
      expect(shortenings()).toEqual([undefined]);
    });

    it("opens a wake with the latest note reader and the chat including the finished turn", async () => {
      const first = vi.fn(() => undefined);
      const latest = vi.fn(() => undefined);
      await turns(
        { messages: [call("a")], turn: { noteBack: first } },
        { messages: [call("b")], chatBack: () => ["before"], turn: { noteBack: latest, wakeChatBack: () => ["after"] },
          post: [call("w"), { tool_hook: { tool_name: "Read" } }, boundary] },
      );
      await recorder.until((e) => e.type === "session.compacted");
      expect(first).not.toHaveBeenCalled();
      expect(latest).toHaveBeenCalledOnce();
      expect(answers().at(-1)?.texts).toEqual(["after"]);
    });

    it("keeps the launch system separate from reminders lost to shortening", async () => {
      await turns(
        { messages: [call("a")], turn: { system: "original" } },
        { messages: [call("b"), boundary], turn: { system: "revised" }, chatBack: () => ["chat"] },
      );
      const event = recorder.events.find((e) => e.type === "session.compacted")!;
      expect(instance.adapter.sessionSystem?.("t-chat-back", event.sessionId!)).toBe("original");
      expect(instance.adapter.sessionSystem?.("t-chat-back", "another")).toBeUndefined();
    });

    it("carries no part into the next turn", async () => {
      await turns(
        { messages: [call("a"), { ...boundary, ask: { dropped: true } }], chatBack: () => ["old"] },
        { messages: [call("b"), boundary], chatBack: () => ["new"] },
      );
      expect(answers().map(({ texts }) => texts)).toEqual([["old"], ["new"]]);
      expect(shortenings()).toEqual([true]);
    });

    it.each([
      ["one part of two", ["one", "two"], { parts: [0] }, ["one"], false],
      ["a part there is none of", ["one"], { parts: [39] }, [], undefined],
      ["every ask taken back", ["one"], { cancel: true }, ["one"], undefined],
      ["another session", ["one"], { session: "someone-else" }, [], undefined],
    ])("says the chat was not given, or only a part of it: %s", async (_, chat, ask, texts, said) => {
      await run([call("a"), { ...boundary, ask }], { chatBack: () => chat });
      expect(answers().map((given) => given.texts)).toEqual([texts]);
      expect(shortenings()).toEqual([said]);
    });

    const ask = (id: string, input: object = {}) => ({ type: "control_request", request_id: id, request: { subtype: "hook_callback", callback_id: "chat-back-0", input: { hook_event_name: "SessionStart", source: "compact", ...input } } });
    const taken = (id: string) => ({ type: "control_cancel_request", request_id: id });
    const quiet = { ...boundary, ask: { parts: [] } };

    it("ignores a late size reply after the last open hook is canceled", async () => {
      vi.stubEnv("OMB_TIDY_QUARTER", "1");
      try {
        const chatBack = vi.fn(() => ["one"]);
        const usage = [160_000, 67_000].map((autoCompactThreshold) => ({ autoCompactThreshold, isAutoCompactEnabled: true }));
        await run([call("a"), ask("first"), call("b", 60_000), taken("first"), boundary], { chatBack }, { FAKE_CLAUDE_CONTEXT_USAGE: JSON.stringify(usage) });
        expect(chatBack.mock.calls).toEqual([[{ first: 20_000, last: 60_000 }, 67_000]]);
        expect(shortenings()).toEqual([true]);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it.each([
      ["a part asked twice", [ask("first"), ask("second")], true],
      ["the empty one of two taken back", [ask("first"), ask("second"), taken("second")], true],
      ["the one with the text taken back", [ask("first"), ask("second"), taken("first")], undefined],
      ["asked again after it was taken back", [ask("first"), taken("first"), ask("second")], true],
      ["another call before the shortening", [ask("first"), call("b", 61_000)], undefined],
    ])("counts only the answer that carried the text: %s", async (_, asked, given) => {
      await run([call("a"), ...asked, quiet], { chatBack: () => ["one"] });
      expect(shortenings()).toEqual([given]);
    });

    it("says the chat was not given when its answer could not be written", async () => {
      const children = channel("child_process");
      const refuse = (message: unknown) => {
        const { process: child } = message as { process: ChildProcess };
        child.once("spawn", () => {
          const stdin = child.stdin!;
          const write = stdin.write.bind(stdin) as (line: string, done: (error?: Error | null) => void) => boolean;
          stdin.write = ((line: string, done: (error?: Error | null) => void) => {
            if (!line.includes("additionalContext")) return write(line, done);
            queueMicrotask(() => done(new Error("closed")));
            return false;
          }) as typeof stdin.write;
        });
      };
      children.subscribe(refuse);
      try {
        await run([call("a"), ask("first"), { ...boundary, ask: { parts: [39] } }], { chatBack: () => ["one"] });
      } finally {
        children.unsubscribe(refuse);
      }
      expect(shortenings()).toEqual([undefined]);
    });

    it("changes nothing on a start or a shortening of a helper or another session, and answers a session start only", async () => {
      const chatBack = vi.fn(() => ["one"]);
      await run([
        call("a"), { type: "system", subtype: "init", session_id: "another", model: "claude-fake", parent_tool_use_id: "a" }, { ...quiet, session_id: "another" }, { ...quiet, parent_tool_use_id: "a" },
        ask("first", { hook_event_name: "PreCompact" }), ask("second", { session_id: "another" }), quiet,
      ], { chatBack });
      expect(chatBack).not.toHaveBeenCalled();
      const started = recorder.events.flatMap((e) => e.type === "session.started" ? [e.sessionId] : []);
      expect(started).toHaveLength(1);
      expect(recorder.events.flatMap((e) => e.type === "session.compacted" ? [e.sessionId] : [])).toEqual(started);
    });

    it("follows its own session to the new id a resume gave it", async () => {
      const chatBack = vi.fn(() => ["one"]);
      const next = { session_id: "s-new" };
      await run([{ type: "system", subtype: "init", model: "claude-fake", ...next }, call("a"), ask("first", next), { ...quiet, ...next }], { chatBack, resumeCursor: "s-old" });
      expect(recorder.events.flatMap((e) => e.type === "session.started" ? [e.sessionId] : []).at(-1)).toBe("s-new");
      expect(recorder.events.find((e) => e.type === "session.compacted")).toMatchObject({ sessionId: "s-new", chatBack: true });
      const spawn = vi.spyOn(procs, "spawnCli");
      await instance.adapter.sendTurn({ threadId: "t-chat-back", text: "go on", cwd: scratch, integrations, resumeCursor: "s-new" });
      await recorder.until((e) => e.type === "turn.completed" && recorder.events.filter((one) => one.type === "turn.completed").length === 2);
      expect(spawn).not.toHaveBeenCalled();
    });

    it("does not hold the chat once the turn is over", async () => {
      await create(undefined, { FAKE_CLAUDE_COMPACT_LOG: log() });
      const input: SendTurnInput = { threadId: "t-chat-back", text: "go", cwd: scratch, integrations, chatBack: () => ["one"] };
      await instance.adapter.sendTurn(input);
      await recorder.until((e) => e.type === "turn.completed");
      expect(input.chatBack).toBeUndefined();
    });

    it("says which session was shortened and how big its prompts were", async () => {
      await run([call("a", 21_000), call("b", 60_000), boundary], { chatBack: () => ["one"] });
      const { sessionId } = await recorder.until((e) => e.type === "session.started") as Extract<RuntimeEvent, { type: "session.started" }>;
      expect(recorder.events.find((e) => e.type === "session.compacted")).toMatchObject({ sessionId, prompt: { first: 21_000, last: 60_000 }, point: 67_000, chatBack: true });
    });

    it("counts distinct requests and frames between shortenings when message ids are missing", async () => {
      const frames = calls(1, 4).map(({ message, ...frame }, index) => ({
        ...frame, message: { ...message, id: undefined }, request_id: index < 2 ? `r${index}` : undefined, uuid: `u${index}`,
      }));
      await run([call("a"), boundary, ...frames, boundary, ...frames.slice(0, 3), { ...frames[0], uuid: "copy" }, boundary], { chatBack: () => ["one"] });
      expect(shortenings()).toEqual([true, true, undefined]);
    });

    it("gives it again at a later shortening, but not at one three calls or fewer after the last", async () => {
      await run([call("a"), boundary, ...calls(1, 4), boundary, ...calls(5, 3), boundary, ...calls(8, 3), boundary, ...calls(11, 4), boundary], { chatBack: () => ["one"] });
      expect(answers().map(({ texts }) => texts.length)).toEqual([1, 1, 0, 0, 1]);
      expect(shortenings()).toEqual([true, true, undefined, undefined, true]);
    });
  });

  it.each([128, 256])("opts into a %i-character skill cap and keeps Ask rules in the same settings", async (cap) => {
    const dump = join(scratch, "cap.json");
    await create(undefined, { FAKE_CLAUDE_DUMP: dump }, { skillListingMaxDescChars: cap });
    await instance.adapter.sendTurn({ threadId: "t-skill-cap", text: "hi", cwd: scratch, approval: "ask" });
    await recorder.until((e) => e.type === "turn.completed");
    const { argv } = JSON.parse(readFileSync(dump, "utf8")) as { argv: string[] };
    expect(argv.filter((arg) => arg === "--settings")).toHaveLength(1);
    expect(JSON.parse(argv[argv.indexOf("--settings") + 1]!)).toMatchObject({
      skillListingMaxDescChars: cap,
      permissions: { ask: expect.arrayContaining(["Write"]) },
      sandbox: { autoAllowBashIfSandboxed: false },
    });
  });

  it.each([
    { source: "project", bom: false, explicit: 512, fallback: 128 },
    { source: "project", bom: true, explicit: 256, fallback: 128 },
    { source: "project", bom: true, explicit: 128, fallback: 256 },
    { source: "local", bom: true, explicit: 256, fallback: 128 },
    { source: "user", bom: true, explicit: 256, fallback: 128 },
  ])("honors the $source skill cap of $explicit over $fallback (BOM $bom)", async ({ source, bom, explicit, fallback }) => {
    const dump = join(scratch, "cap.json");
    const configDir = join(scratch, "user");
    const dir = source === "user" ? configDir : join(scratch, ".claude");
    const file = source === "local" ? "settings.local.json" : "settings.json";
    mkdirSync(dir);
    writeFileSync(join(dir, file), (bom ? "\uFEFF" : "") + JSON.stringify({ skillListingMaxDescChars: explicit }));
    await create(undefined, { FAKE_CLAUDE_DUMP: dump, CLAUDE_CONFIG_DIR: configDir }, { skillListingMaxDescChars: fallback });
    await instance.adapter.sendTurn({ threadId: "t-skill-cap-override", text: "hi", cwd: scratch, leanStartup: source === "project" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).argv).not.toContain("--settings");
  });

  it.each(["settings.json", "settings.local.json"])("keeps the skill cap in a subfolder when only its parent has %s", async (file) => {
    const dump = join(scratch, "cap.json");
    const cwd = join(scratch, "nested");
    mkdirSync(cwd);
    mkdirSync(join(scratch, ".git"));
    mkdirSync(join(scratch, ".claude"));
    writeFileSync(join(scratch, ".claude", file), JSON.stringify({ skillListingMaxDescChars: 256 }));
    await create(undefined, { FAKE_CLAUDE_DUMP: dump, CLAUDE_CONFIG_DIR: join(scratch, "user") }, { skillListingMaxDescChars: 128 });
    await instance.adapter.sendTurn({ threadId: "t-skill-cap-nested", text: "hi", cwd });
    await recorder.until((e) => e.type === "turn.completed");
    const { argv } = JSON.parse(readFileSync(dump, "utf8")) as { argv: string[] };
    expect(argv).toContain("--settings");
    expect(JSON.parse(argv[argv.indexOf("--settings") + 1]!)).toMatchObject({ skillListingMaxDescChars: 128 });
  });

  it("adds no setting-sources flag when leanStartup is off", async () => {
    await create();
    const dump = join(scratch, "lean-off.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({ threadId: "t-lean-off", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).not.toContain("--setting-sources");
    expect(seen.argv).not.toContain("--bare");
  });

  describe("account user setup", () => {
    const accountCreate = async (chrome = true) => {
      const base = join(scratch, "base-claude");
      const home = join(scratch, "account-claude");
      const kit = (name: string) => {
        const dir = join(base, "plugins", "cache", "fake-market", name, "1.0.0");
        mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
        writeFileSync(join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name }));
        return dir;
      };
      const entry = (installPath: string) => [{ scope: "user", installPath, version: "1.0.0" }];
      const browser = kit("browser-kit");
      writeFileSync(join(base, "settings.json"), JSON.stringify({
        enabledPlugins: { "browser-kit@fake-market": true, "off-kit@fake-market": false, "gone-kit@fake-market": true },
      }));
      writeFileSync(join(base, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: {
        "browser-kit@fake-market": entry(browser),
        "off-kit@fake-market": entry(kit("off-kit")),
        "gone-kit@fake-market": entry(join(base, "plugins", "cache", "fake-market", "gone-kit", "missing")),
      } }));
      writeFileSync(join(base, ".claude.json"), JSON.stringify({ claudeInChromeDefaultEnabled: chrome }));
      mkdirSync(home, { recursive: true });
      const exec = procs.execCli;
      vi.spyOn(procs, "execCli").mockImplementation((cli, args, opts, cb) =>
        args[0] === "auth" ? cb(null, JSON.stringify({ loggedIn: true, authMethod: "claude.ai", configDirectory: home })) : exec(cli, args, opts, cb));
      instance = await ClaudeDriver.create({
        instanceId: "claude-account",
        displayName: "Claude Account",
        environment: { CLAUDE_CONFIG_DIR: base },
        enabled: true,
        account: { id: "acct-test", of: "claude-test", home, generation: 1 },
        config: { cli: FAKE_CLI, permissionMode: "acceptEdits" },
      });
      recorder = recordEvents(instance.adapter);
      return { browser, home };
    };
    const accountArgv = async (threadId: string, leanStartup?: true, readOnly?: true) => {
      const dump = join(scratch, `${threadId}.json`);
      process.env.FAKE_CLAUDE_DUMP = dump;
      try {
        const turn: Parameters<typeof instance.adapter.sendTurn>[0] = { threadId, text: "hi" };
        if (leanStartup) turn.leanStartup = leanStartup;
        if (readOnly) turn.readOnly = readOnly;
        await instance.adapter.sendTurn(turn);
        await recorder.until((e) => e.type === "turn.completed");
      } finally {
        vi.restoreAllMocks();
      }
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      return { seen, pluginDirs: seen.argv.flatMap((arg: string, i: number) => (arg === "--plugin-dir" ? [seen.argv[i + 1]] : [])) };
    };

    it("loads the plugins and Chrome the user turned on beside Wink's own tools", async () => {
      const { browser, home } = await accountCreate();
      const { seen, pluginDirs } = await accountArgv("t-account-setup");
      expect(pluginDirs).toEqual([browser]);
      expect(seen.argv).toContain("--chrome");
      expect(seen.env.CLAUDE_CONFIG_DIR).toBe(home);
      expect(seen.mcpConfig.mcpServers).toHaveProperty("ogb");
      expect(seen.argv[seen.argv.indexOf("--allowedTools") + 1]).toContain("mcp__ogb");
    });

    it("leaves Chrome off when the user's own Claude has it off", async () => {
      const { browser } = await accountCreate(false);
      const { seen, pluginDirs } = await accountArgv("t-account-no-chrome");
      expect(pluginDirs).toEqual([browser]);
      expect(seen.argv).not.toContain("--chrome");
    });

    it("loads no user plugins, Chrome or inherited MCP servers on a read-only turn", async () => {
      await accountCreate();
      const { seen, pluginDirs } = await accountArgv("t-account-read-only", undefined, true);
      expect(pluginDirs).toEqual([]);
      expect(seen.argv).not.toContain("--chrome");
      expect(seen.argv).toEqual(expect.arrayContaining(["--strict-mcp-config", "--no-chrome"]));
      expect(seen.argv[seen.argv.indexOf("--permission-mode") + 1]).toBe("default");
    });

    it("loads no user plugins when Load Skills & Plugins is off", async () => {
      await accountCreate();
      const { seen, pluginDirs } = await accountArgv("t-account-lean", true);
      expect(pluginDirs).toEqual([]);
      expect(seen.argv).not.toContain("--chrome");
    });
  });

  it("strips workspace credentials from generateText helper children", async () => {
    const instanceConfigDir = join(scratch, "instance-claude-config");
    await create(undefined, { CLAUDE_CONFIG_DIR: instanceConfigDir });
    const dump = join(scratch, "generate-text-env.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const names = ["XAI_API_KEY", "COMPOSIO_API_KEY", "BOX_TOKEN", "META_API_KEY", "OMB_TTS_KEY"] as const;
    for (const name of names) process.env[name] = `${name}-must-not-leak`;

    await instance.generateText?.("summarize safely");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.prompt).toBe("summarize safely");
    expect(seen.argv).not.toContain("summarize safely");
    expect(seen.env.CLAUDE_CONFIG_DIR).toBe(instanceConfigDir);
    for (const name of names) expect(seen.env[name]).toBeUndefined();
  });

  it.each([{}, { ephemeral: true, lean: true }])("turns off @file attach in a helper call %o", async (opts) => {
    await create();
    const dump = join(scratch, "helper-mentions.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await instance.generateText?.("Mina: summarize @C:/Users/someone/.ssh/id_ed25519", opts);
    expect(JSON.parse(readFileSync(dump, "utf8")).env.CLAUDE_CODE_DISABLE_FILE_MENTIONS).toBe("1");
  });

  it.each(["summary", "notes", "review"] as const)("runs the %s helper with its own argv and cwd", async (kind) => {
    await create();
    const spawn = vi.spyOn(procs, "spawnCli");
    try {
      const prompt = "private helper prompt";
      if (kind === "review") await instance.reviewPermission?.(prompt);
      else if (kind === "notes") await instance.generateText?.(prompt, { ephemeral: true, lean: true });
      else await instance.generateText?.(prompt);

      expect(spawn).toHaveBeenCalledOnce();
      const [cli, argv, options] = spawn.mock.calls[0]!;
      expect(cli).toBe(FAKE_CLI);
      expect(argv).toEqual([
        "-p", "--model", "claude-haiku-5-5", "--output-format", "json",
        ...(kind === "summary" ? [] : ["--safe-mode", "--tools", "", "--strict-mcp-config"]),
        ...(kind === "review" ? [] : ["--effort", "low"]),
        ...(kind === "summary" ? [] : ["--no-session-persistence"]),
      ]);
      if (kind === "summary") expect(options).not.toHaveProperty("cwd");
      else {
        expect(options.cwd).toBe(join(DATA_DIR, "helper"));
        expect(readdirSync(options.cwd!)).toEqual([]);
      }
    } finally {
      spawn.mockRestore();
    }
  });

  it("answers as soon as the reply is there, while the CLI is still closing", async () => {
    await create(undefined, { FAKE_CLAUDE_GENERATE_LINGER: "1" });
    const closing = new AbortController();
    const onUsage = vi.fn();
    try {
      await expect(instance.generateText?.("summarize", { onUsage, signal: closing.signal, timeoutMs: 8_000 })).resolves.toBe("fake generated text");
      expect(onUsage).toHaveBeenCalledOnce();
    } finally {
      closing.abort();
    }
  }, 20_000);

  it("runs a helper on its caller's own instructions", async () => {
    await create();
    const spawn = vi.spyOn(procs, "spawnCli");
    try {
      await instance.generateText?.("one message", { ephemeral: true, lean: true, system: "You translate chat messages." });
      const argv = spawn.mock.calls[0]![1];
      expect(argv.slice(argv.indexOf("--system-prompt"))).toEqual(["--system-prompt", "You translate chat messages."]);
    } finally {
      spawn.mockRestore();
    }
  });

  it.each(["\n", ""])("rejects a summary cut short at the output limit with a %j ending", async (ending) => {
    const stdout = JSON.stringify({ type: "result", is_error: false, stop_reason: "max_tokens", result: "SUMMARY\nThe final decision was" }) + ending;
    await create(undefined, { FAKE_CLAUDE_HELPER_FAILURE: JSON.stringify({ stdout, stderr: "", exitCode: 0 }) });
    await expect(instance.generateText?.("summarize")).rejects.toThrow(/output limit/);
  });

  it("reads the reply and usage from a verbose CLI's json array", async () => {
    await create(undefined, { FAKE_CLAUDE_VERBOSE: "1" });
    const onUsage = vi.fn();
    await expect(instance.generateText?.("summarize", { onUsage })).resolves.toBe("fake generated text");
    expect(onUsage).toHaveBeenCalledWith(expect.objectContaining({ input: 6188, output: 1436, cacheCreation: 468 }));
  });

  it("creates the lean helper folder when it is missing", async () => {
    await create();
    removeTestData(join(DATA_DIR, "helper"));
    await instance.generateText?.("notes prompt", { ephemeral: true, lean: true });
    expect(readdirSync(join(DATA_DIR, "helper"))).toEqual([]);
  });

  it("retries lean helpers once without lean flags on a CLI that rejects them, and remembers", async () => {
    await create();
    process.env.FAKE_CLAUDE_REJECT_FLAG = "--safe-mode";
    const spawn = vi.spyOn(procs, "spawnCli");
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(instance.reviewPermission?.("review prompt")).resolves.toBe("fake generated text");
      await expect(instance.generateText?.("notes prompt", { ephemeral: true, lean: true })).resolves.toBe("fake generated text");
      await expect(instance.reviewPermission?.("review prompt")).resolves.toBe("fake generated text");

      const base = ["-p", "--model", "claude-haiku-5-5", "--output-format", "json"];
      expect(spawn.mock.calls.map(([, argv]) => argv)).toEqual([
        [...base, "--safe-mode", "--tools", "", "--strict-mcp-config", "--no-session-persistence"],
        [...base, "--no-session-persistence"],
        [...base, "--effort", "low", "--no-session-persistence"],
        [...base, "--no-session-persistence"],
      ]);
      expect(spawn.mock.calls[0]![2].cwd).toBe(join(DATA_DIR, "helper"));
      for (const [, , options] of spawn.mock.calls.slice(1)) expect(options).not.toHaveProperty("cwd");
      expect(warning).toHaveBeenCalledOnce();
      expect(String(warning.mock.calls[0]![0])).toContain("--safe-mode");
    } finally {
      spawn.mockRestore();
      warning.mockRestore();
    }
  });

  it("keeps a lean helper's retry inside its original timeout", async () => {
    await create(undefined, { FAKE_CLAUDE_GENERATE_DELAY_MS: "10000" });
    process.env.FAKE_CLAUDE_REJECT_FLAG = "--safe-mode";
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const started = Date.now();
      await expect(instance.generateText?.("notes prompt", { lean: true, timeoutMs: 2000 })).rejects.toThrow("timed out");
      expect(Date.now() - started).toBeLessThan(3000);
    } finally {
      warning.mockRestore();
    }
  });

  it("does not retry a lean helper on any other error", async () => {
    await create();
    process.env.FAKE_CLAUDE_REJECT_FLAG = "--model";
    const spawn = vi.spyOn(procs, "spawnCli");
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(instance.reviewPermission?.("review prompt")).rejects.toThrow("unknown option '--model'");
      expect(spawn).toHaveBeenCalledOnce();
      expect(warning).not.toHaveBeenCalled();
    } finally {
      spawn.mockRestore();
      warning.mockRestore();
    }
  });

  it("keeps the main chat argv unchanged by lean helpers", async () => {
    await create();
    const spawn = vi.spyOn(procs, "spawnCli");
    const dump = join(scratch, "main-chat-argv.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({ threadId: "t-main-chat-argv", text: "hi", cwd: scratch });
    await recorder.until((event) => event.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(spawn.mock.calls[0]![2].cwd).toBe(scratch);
    spawn.mockRestore();
    expect(seen.argv).toEqual([
      "-p", "--output-format", "stream-json", "--input-format", "stream-json",
      "--verbose", "--include-partial-messages", "--permission-mode", "acceptEdits",
      "--disallowedTools", "AskUserQuestion",
      "--permission-prompt-tool", "mcp__ogb__approve", "--mcp-config",
      expect.stringMatching(/[\\/]omb-mcp-[^\\/]+[\\/]mcp\.json$/),
      "--allowedTools", "mcp__ogb", "--session-id",
      expect.any(String),
    ]);
  });

  it("runs one-shot generateText on Haiku 5.5", async () => {
    await create();
    const dump = join(scratch, "generate-text-model.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.generateText?.("summarize");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv[seen.argv.indexOf("--model") + 1]).toBe("claude-haiku-5-5");
    expect(seen.argv).not.toContain("--no-session-persistence");
  });

  it("keeps no session transcript for an ephemeral generateText", async () => {
    await create();
    const dump = join(scratch, "generate-text-ephemeral.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.generateText?.("note facts", { ephemeral: true });

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).toContain("--no-session-persistence");
    expect(seen.argv[seen.argv.indexOf("--effort") + 1]).toBe("low");
  });

  it("generateText preserves an existing turn dump", async () => {
    await create();
    const dump = join(scratch, "generate-text-turn.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await instance.adapter.sendTurn({ threadId: "t-generate-dump", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    const turnDump = readFileSync(dump, "utf8");

    await expect(instance.generateText?.("summarize")).resolves.toBe("fake generated text");

    expect(readFileSync(dump, "utf8")).toBe(turnDump);
  });

  it("generateText creates a missing dump", async () => {
    await create();
    const dump = join(scratch, "generate-text-missing.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    expect(existsSync(dump)).toBe(false);

    await expect(instance.generateText?.("summarize")).resolves.toBe("fake generated text");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.prompt).toBe("summarize");
    expect(seen.argv[seen.argv.indexOf("--output-format") + 1]).toBe("json");
    expect(seen.mcpConfig).toBeNull();
  });

  it("gives a summary one-shot longer than a permission review", async () => {
    process.env.OMB_CLAUDE_REVIEW_TIMEOUT_MS = "1000";
    process.env.OMB_CLAUDE_SUMMARY_TIMEOUT_MS = "10000";
    await create(undefined, { FAKE_CLAUDE_GENERATE_DELAY_MS: "2000" });

    await expect(instance.generateText?.("summarize")).resolves.toBe("fake generated text");
    await expect(instance.reviewPermission?.("review this request")).rejects.toThrow(/timed out/);
  }, 30_000);

  it("generateText honors a per-call timeout and abort signal", async () => {
    process.env.OMB_CLAUDE_SUMMARY_TIMEOUT_MS = "10000";
    await create(undefined, { FAKE_CLAUDE_GENERATE_DELAY_MS: "2000" });

    await expect(instance.generateText?.("summarize", { timeoutMs: 200 })).rejects.toThrow(/timed out/);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    await expect(instance.generateText?.("summarize", { signal: controller.signal })).rejects.toThrow(/aborted/);
    expect(instance.textModel).toBe("claude-haiku-5-5");
    expect(instance.textTimeoutMs).toBe(10_000);
  }, 30_000);

  it("runs only the summary one-shot at low effort", async () => {
    await create();
    const summaryDump = join(scratch, "generate-text-effort.json");
    process.env.FAKE_CLAUDE_DUMP = summaryDump;
    await instance.generateText?.("summarize");
    const reviewDump = join(scratch, "review-effort.json");
    process.env.FAKE_CLAUDE_DUMP = reviewDump;
    await instance.reviewPermission?.("review this request");

    const summary = JSON.parse(readFileSync(summaryDump, "utf8"));
    expect(summary.argv[summary.argv.indexOf("--effort") + 1]).toBe("low");
    expect(JSON.parse(readFileSync(reviewDump, "utf8")).argv).not.toContain("--effort");
  });

  it("declares safe same-provider permission review", async () => {
    await create();
    await expect(instance.reviewPermission?.("review this request")).resolves.toBe("fake generated text");
  });

  it("stops permission review when its caller gives up", async () => {
    await create();
    const controller = new AbortController();
    controller.abort();
    await expect(instance.reviewPermission?.("review this request", controller.signal)).rejects.toThrow(/aborted/);
  });

  it("declares the effort levels the CLI accepts", async () => {
    await create();
    expect(instance.adapter.capabilities.effortLevels).toEqual([
      "low", "medium", "high", "xhigh", "max",
    ]);
  });
});

// Auth state must come from the CLI, not from probing its credential store:
// on macOS the OAuth tokens live in the login Keychain, so the old
// ~/.claude/.credentials.json check reported signed-in users as signed out
// and disabled the model picker with them (#108).
describe("ClaudeDriver snapshot auth (fake CLI)", () => {
  let instance: ProviderInstance;

  const create = async () => {
    instance = await ClaudeDriver.create({
      instanceId: "claude-auth-test",
      displayName: "Claude Auth Test",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, permissionMode: "acceptEdits" },
    });
  };

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
  });

  afterEach(async () => {
    delete process.env.FAKE_CLAUDE_AUTH;
    delete process.env.ANTHROPIC_API_KEY;
    await instance?.dispose();
  });

  it("reports authenticated when `auth status` says loggedIn", async () => {
    process.env.FAKE_CLAUDE_AUTH = "in";
    await create();
    expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: true });
  });

  it("reports signed out when `auth status` says loggedIn:false", async () => {
    process.env.FAKE_CLAUDE_AUTH = "out";
    await create();
    expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: false });
  });

  it("re-checks sign-in on a refresh instead of reusing a recent signed-in answer", async () => {
    process.env.FAKE_CLAUDE_AUTH = "in";
    await create();
    expect(await instance.snapshot()).toMatchObject({ authenticated: true });
    process.env.FAKE_CLAUDE_AUTH = "out";
    expect(await instance.snapshot()).toMatchObject({ authenticated: true });
    expect(await instance.snapshot({ refresh: true })).toMatchObject({ authenticated: false });
  });

  it("keeps unavailable auth status neutral and refreshes after sign-in", async () => {
    await create();

    process.env.FAKE_CLAUDE_AUTH = "unsupported";
    expect(await instance.snapshot({ rescan: true })).toMatchObject({ state: "available", authenticated: undefined });

    process.env.FAKE_CLAUDE_AUTH = "malformed";
    expect(await instance.snapshot({ rescan: true })).toMatchObject({ state: "available", authenticated: undefined });

    // The real turn removes inherited API keys, so the auth probe must do the
    // same or setup can report a login the turn cannot use.
    process.env.FAKE_CLAUDE_AUTH = "inherited-api-key";
    process.env.ANTHROPIC_API_KEY = "sk-should-not-leak";
    expect(await instance.snapshot({ rescan: true })).toMatchObject({ state: "available", authenticated: false });
  });
});

// npm blocked Claude's postinstall, so %APPDATA%\npm\claude.cmd runs a placeholder claude.exe
// that can't start, and it sits ahead of the native install in ~/.local/bin.
describe.skipIf(process.platform !== "win32")("ClaudeDriver behind npm's placeholder claude.exe", () => {
  const PLACEHOLDER = `echo "Error: claude native binary not installed." >&2
echo "" >&2
echo "Either postinstall did not run (--ignore-scripts, some pnpm configs)" >&2
echo "or the platform-native optional dependency was not downloaded" >&2
echo "(--omit=optional)." >&2
exit 1
`;
  const NPM_SHIM = `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0
"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*
`;
  let root: string;
  let npm: string;
  let placeholder: string;
  let instance: ProviderInstance | undefined;

  const install = (native: boolean) => {
    mkdirSync(dirname(placeholder), { recursive: true });
    writeFileSync(join(npm, "claude.cmd"), NPM_SHIM);
    writeFileSync(placeholder, PLACEHOLDER);
    if (!native) return;
    const bin = join(root, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "claude.cmd"), `@ECHO off\r\n"%~dp0claude.js" %*\r\n`);
    writeFileSync(join(bin, "claude.js"), "");
  };
  const create = async () => {
    instance = await ClaudeDriver.create({
      instanceId: "claude-npm-placeholder",
      displayName: undefined,
      environment: { CLAUDE_CONFIG_DIR: join(root, "claude-config") },
      enabled: true,
      config: { cli: "claude", permissionMode: "acceptEdits" },
    });
    return instance;
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "omb-claude-placeholder-"));
    npm = join(root, "AppData", "Roaming", "npm");
    placeholder = join(npm, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
    vi.stubEnv("USERPROFILE", root);
    vi.stubEnv("APPDATA", dirname(npm));
    vi.stubEnv("LOCALAPPDATA", join(root, "AppData", "Local"));
    vi.stubEnv("ProgramFiles", root);
    vi.stubEnv("SystemRoot", root);
    vi.stubEnv("OMB_EXTRA_PATH", undefined);
    vi.stubEnv("PATH", "");
    vi.stubEnv("PATHEXT", ".EXE;.CMD");
    resetPathCacheForTests();

    // Keep real PATH discovery, shim parsing and fallback. Starting Node on the runner
    // can exhaust the version deadline before the fixture ever answers.
    vi.spyOn(cp, "execFile").mockImplementation((file, args, _options, done) => {
      if (file === placeholder) throw new Error("Invalid executable");
      const native = file === process.execPath && args?.[0] === join(root, ".local", "bin", "claude.js");
      queueMicrotask(() => {
        if (native && args.length === 2 && args[1] === "--version") done?.(null, "2.1.232 (Claude Code)\n", "");
        else if (native && args.length === 4 && args.slice(1).join(" ") === "auth status --json") done?.(null, JSON.stringify({ loggedIn: true }), "");
        else done?.(Object.assign(new Error("CLI failed"), { cmd: file, code: 1 }), "", "");
      });
      return new cp.ChildProcess();
    });
  });

  afterEach(async () => {
    await instance?.dispose();
    instance = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetPathCacheForTests();
    await removeTempDir(root);
  });

  it("runs the native install when the npm claude ahead of it can't start", async () => {
    install(true);
    expect(await (await create()).snapshot()).toMatchObject({ state: "available", version: "2.1.232 (Claude Code)", authenticated: true });
    expect(cp.execFile).toHaveBeenNthCalledWith(1, placeholder, ["--version"], expect.anything(), expect.any(Function));
    expect(procs.resolveCli("claude").args[0]).toBe(join(root, ".local", "bin", "claude.js"));
  });

  it("runs the native install when a broken npm claude also runs through node.exe", async () => {
    install(true);
    writeFileSync(join(npm, "claude.cmd"), `@ECHO off\r\n"%~dp0broken-claude.js" %*\r\n`);
    writeFileSync(join(npm, "broken-claude.js"), "process.exit(1);\n");
    expect(await (await create()).snapshot()).toMatchObject({ state: "available", version: "2.1.232 (Claude Code)" });
    expect(cp.execFile).toHaveBeenNthCalledWith(1, process.execPath, [join(npm, "broken-claude.js"), "--version"], expect.anything(), expect.any(Function));
  });

  it("reads Not installed, not signed out, when the placeholder is the only claude", async () => {
    install(false);
    expect(await (await create()).snapshot()).toMatchObject({ state: "unavailable", cliMissing: true });
    expect(cp.execFile).toHaveBeenCalledExactlyOnceWith(placeholder, ["--version"], expect.anything(), expect.any(Function));
  });

  it("keeps a failing alternate unavailable behind the npm placeholder", async () => {
    install(false);
    const alternate = join(root, ".local", "bin", "claude.EXE");
    mkdirSync(dirname(alternate), { recursive: true });
    writeFileSync(alternate, "broken");
    expect(await (await create()).snapshot()).toMatchObject({ state: "unavailable", cliMissing: false });
    expect(cp.execFile).toHaveBeenNthCalledWith(2, alternate, ["--version"], expect.anything(), expect.any(Function));
  });

  it("keeps an unrecognized Claude executable that fails to launch unavailable", async () => {
    install(false);
    writeFileSync(placeholder, PLACEHOLDER.replace("exit 1", "exit 2"));
    expect(await (await create()).snapshot()).toMatchObject({ state: "unavailable", reason: "`claude` did not answer --version", cliMissing: false });
    expect(cp.execFile).toHaveBeenCalledExactlyOnceWith(placeholder, ["--version"], expect.anything(), expect.any(Function));
  });
});

describe("permission proxy tool surface", () => {
  it("offers only approve: questions go through the agents proxy's non-blocking ask_user", async () => {
    ensureDirs();
    const socketPath = permissionSocketPath("t-perm-proxy-surface");
    const asks: unknown[] = [];
    const broker = createServer((conn) => {
      conn.on("data", (chunk) => {
        for (const line of String(chunk).split("\n").filter(Boolean)) {
          const ask = JSON.parse(line);
          asks.push(ask);
          conn.write(JSON.stringify({ t: "answer", id: ask.id, behavior: "allow" }) + "\n");
        }
      });
    });
    await new Promise<void>((resolve) => broker.listen(socketPath, resolve));
    const proxyPath = join(dirname(fileURLToPath(import.meta.url)), "..", "permission-proxy.ts");
    const proxy = spawnChild(process.execPath, [proxyPath, socketPath], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
    const replies = new Map<number, (msg: any) => void>();
    let buf = "";
    proxy.stdout!.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const msg = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        replies.get(msg.id)?.(msg);
      }
    });
    interface ToolCall {
      name: string;
      arguments: { question?: string; tool_name?: string; input?: { command: string } };
    }
    const rpc = (id: number, method: string, params?: ToolCall) =>
      new Promise<any>((resolve) => {
        replies.set(id, resolve);
        proxy.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    try {
      const list = await rpc(1, "tools/list");
      expect(list.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["approve"]);
      const question = await rpc(2, "tools/call", { name: "ask_user", arguments: { question: "which?" } });
      expect(question.error.message).toContain("Unknown tool: ask_user");
      const approve = await rpc(3, "tools/call", { name: "approve", arguments: { tool_name: "Bash", input: { command: "ls" } } });
      expect(JSON.parse(approve.result.content[0].text)).toMatchObject({ behavior: "allow", updatedInput: { command: "ls" } });
      expect(asks).toEqual([expect.objectContaining({ t: "ask", tool: "Bash", input: { command: "ls" } })]);
      // half of the letter comes with a whole request, whose answer says that half was read
      const write = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "approve", arguments: { tool_name: "Write", input: { content: "한" } } } }) + "\n");
      const half = write.indexOf("한") + 1;
      const [read, written] = [4, 5].map((id) => new Promise<any>((resolve) => replies.set(id, resolve)));
      proxy.stdin!.write(Buffer.concat([Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list" }) + "\n"), write.subarray(0, half)]));
      await read;
      proxy.stdin!.write(write.subarray(half));
      expect(JSON.parse((await written).result.content[0].text).updatedInput).toEqual({ content: "한" });
    } finally {
      proxy.kill();
      await new Promise<void>((resolve) => broker.close(() => resolve()));
    }
  });
});
