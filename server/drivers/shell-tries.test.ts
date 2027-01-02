import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

import type { ProviderInstance } from "../contracts.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { removeTestData } from "../testing/test-home.ts";
import { createCommandTries } from "../tries-commands.ts";
import { triesPath, VERIFY_TRIES_DIR } from "../tries.ts";
import { GrokAgentDriver } from "./acp/grok.ts";
import { AntigravityDriver } from "./antigravity.ts";

const TESTING = join(dirname(fileURLToPath(import.meta.url)), "..", "testing");
const FAKE_AGY = join(TESTING, "fake-agy-cli.ts");
const FAKE_ACP = join(TESTING, "fake-acp-cli.ts");

let instance: ProviderInstance | undefined;
let recorder: EventRecorder | undefined;
let scratch: string | undefined;

const rows = () => existsSync(triesPath("bot-1")) ? readFileSync(triesPath("bot-1"), "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];

async function play(threadId: string) {
  const tries = createCommandTries({ context: id => id.startsWith("thread") ? { bot: "bot-1", chat: id, project: "c:\\work\\app", model: "m-test" } : undefined });
  await instance!.adapter.sendTurn({ threadId, text: "hi", cwd: scratch });
  await recorder!.until(e => e.type === "turn.completed");
  for (const event of recorder!.events.filter(e => e.threadId === threadId)) tries.event(event);
  await tries.settled();
  return rows();
}

beforeEach(() => {
  removeTestData(VERIFY_TRIES_DIR);
  scratch = mkdtempSync(join(tmpdir(), "omb-shell-tries-"));
  chmodSync(FAKE_AGY, 0o755);
  chmodSync(FAKE_ACP, 0o755);
});

afterEach(async () => {
  recorder?.stop();
  recorder = undefined;
  await instance?.dispose();
  instance = undefined;
  delete process.env.FAKE_AGY_REPLAY;
  if (scratch) await removeTempDir(scratch);
  scratch = undefined;
});

const completedTools = () => recorder!.events.filter(e => e.type === "item.completed" && e.itemType === "tool");

it.each([false, true])("ignores Gemini exit text without a numeric exit (edit between runs: %s)", async edit => {
  // Recorded agy stream, test/fixtures/recorded/antigravity/background-task-notice.json:49-81,99-131.
  const recorded = JSON.parse(readFileSync(new URL("../../test/fixtures/recorded/antigravity/background-task-notice.json", import.meta.url), "utf8"));
  const lines = recorded.reply.lines;
  for (const { step_update: step } of lines) {
    if (edit && step?.step_index === 3) {
      Object.assign(step, { step_type: "tool", tool_name: "write_to_file", tool_info: { name: "write_to_file", parameters: { TargetFile: "src/a.ts" } } });
    }
    if (step?.tool_name !== "run_command") continue;
    step.tool_info.parameters.CommandLine = "pnpm test";
    if (step.state !== "DONE") continue;
    if (step.step_index === 2) step.tool_info.output = "Command exited with code 1.";
    else if (edit) step.tool_info.output = "Command exited with code 0.5";
  }
  process.env.FAKE_AGY_REPLAY = JSON.stringify(lines);
  instance = await AntigravityDriver.create({
    instanceId: "agy-shell-test", displayName: "Gemini", enabled: true,
    config: { cli: FAKE_AGY, fullAuto: true }, environment: {},
  });
  recorder = recordEvents(instance.adapter);
  const saved = await play("thread-gemini");
  expect(completedTools()).toHaveLength(edit ? 3 : 2);
  expect(completedTools().filter(event => "shell" in event)).toEqual([]);
  expect(saved).toEqual([]);
});

// grok.exe embedded docs (LF lines 253694-5, 253759, 253773, 255839-44), Bash result in ACP rawOutput.
const acpRun = (id: string, code?: number, overrides: { type?: string; exit_code?: string; exitCode?: number } = {}) => [
  { sessionUpdate: "tool_call", toolCallId: id, title: "run_terminal_command", kind: "execute", status: "in_progress", rawInput: { command: "pnpm test" }, content: [], locations: [] },
  { sessionUpdate: "tool_call_update", toolCallId: id, status: "completed", content: [], locations: [],
    rawOutput: { type: "Bash", command: "pnpm test", exit_code: code, output_for_prompt: "exit: 0", ...overrides } },
];
const acpEdit = {
  sessionUpdate: "tool_call", toolCallId: "edit-1", title: "search_replace", kind: "edit", rawInput: { path: "src/a.ts" },
};

async function grok(updates: object[]) {
  const grokHome = join(scratch!, ".grok");
  mkdirSync(grokHome);
  writeFileSync(join(grokHome, "auth.json"), JSON.stringify({ xai: { key: "test-grok-login" } }));
  const fixture = join(scratch!, "acp.json");
  writeFileSync(fixture, JSON.stringify(updates));
  instance = await GrokAgentDriver.create({
    instanceId: "grok-shell-test", displayName: "Grok", enabled: true,
    config: { cli: FAKE_ACP, fullAuto: true },
    environment: { FAKE_ACP_TOOL_FIXTURE: fixture, GROK_HOME: grokHome },
  });
  recorder = recordEvents(instance.adapter);
}

it("saves a Grok rerun that passes after an edit as a HIT", async () => {
  await grok([
    ...acpRun("tc-1", 1),
    acpEdit,
    { sessionUpdate: "tool_call_update", toolCallId: "edit-1", status: "completed", content: [{ type: "diff", path: "src/a.ts", oldText: "a", newText: "b" }] },
    ...acpRun("tc-2", 0),
    { sessionUpdate: "agent_message_chunk", content: { text: "done" } },
  ]);
  const saved = await play("thread-grok");
  expect(saved).toMatchObject([{ check: "pnpm test", try: 1, result: "HIT", got: "pass", files: ["src/a.ts"], evidence: "pnpm test -> exit 0" }]);
});

it("saves a Grok flip with no edit between as NO-READING", async () => {
  await grok([
    ...acpRun("tc-1", 1),
    ...acpRun("tc-2", 0),
    { sessionUpdate: "agent_message_chunk", content: { text: "done" } },
  ]);
  const saved = await play("thread-grok-flip");
  expect(saved).toMatchObject([{ check: "pnpm test", try: 1, result: "NO-READING", fixed: false, got: "pass", files: [] }]);
});

it("ignores completed Grok results without a numeric Bash exit_code even with exit text", async () => {
  await grok([
    ...acpRun("missing"),
    ...acpRun("string", undefined, { exit_code: "0" }),
    ...acpRun("other-field", undefined, { exitCode: 0 }),
    ...acpRun("other-tool", 0, { type: "GrepSearch" }),
    { sessionUpdate: "agent_message_chunk", content: { text: "done" } },
  ]);
  const saved = await play("thread-grok-no-exit");
  expect(completedTools()).toHaveLength(4);
  expect(completedTools().filter(event => "shell" in event)).toEqual([]);
  expect(saved).toEqual([]);
});
