import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ensureDirs } from "../config.ts";
import type { AnyProviderDriver, ProviderInstance } from "../contracts.ts";
import { noteGenerator } from "../memory-pass.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { astraRefusal, diagnostics, engines } from "../testing/plan-failures.ts";
import { recordEvents } from "../testing/events.ts";
import { deferred } from "../testing/fragile.ts";
import { GrokAgentDriver } from "./acp/grok.ts";
import { AntigravityDriver } from "./antigravity.ts";
import { ClaudeDriver } from "./claude.ts";
import { CodexDriver } from "./codex.ts";
import { MspMuseAgentDriver } from "./msp/muse.ts";
import { agyFailure, claudeSignedOut, codexSignedOut, engineFailure, museLimit } from "./engine-errors.ts";
import { chatUsageLimit, usageLimitFromError } from "./rate-limits.ts";

const words = "Not logged in. HTTP 401 Unauthorized. Permission denied. Quota exceeded. 429 rate limit. 503 unavailable.";
let scratch: string;
let file: string;
let instance: ProviderInstance;

beforeEach(() => {
  ensureDirs();
  scratch = mkdtempSync(join(tmpdir(), "engine-errors-"));
  file = join(scratch, "not logged in - quota exceeded - 503 unavailable.txt");
  writeFileSync(file, words);
});

afterEach(async () => {
  await instance?.dispose();
  await removeTempDir(scratch);
});

function fixture(frames: unknown[]) {
  const path = join(scratch, "frames.json");
  writeFileSync(path, JSON.stringify(frames));
  return path;
}

async function start(driver: AnyProviderDriver, cli: string, environment: Record<string, string>) {
  const grok = join(scratch, ".grok");
  mkdirSync(grok);
  writeFileSync(join(grok, "auth.json"), JSON.stringify({ xai: { key: "test-grok-login" } }));
  instance = await driver.create({
    instanceId: "engine-errors", displayName: undefined, enabled: true,
    config: driver.decodeConfig({ cli: fileURLToPath(new URL(`../testing/${cli}.ts`, import.meta.url)), fullAuto: true }),
    environment: { GROK_HOME: grok, META_API_KEY: "test-meta-key", ...environment },
  });
}

async function turn() {
  const { events, until, stop } = recordEvents(instance.adapter);
  await instance.adapter.sendTurn({ threadId: "errors", text: "Read the file", cwd: scratch });
  await until((event) => event.type === "turn.completed" || event.type === "turn.retrying");
  stop();
  return events;
}

async function checkQuotes() {
  const events = await turn();
  expect(events.some((e) => e.type === "item.completed" && e.itemType === "tool")).toBe(true);
  expect(events.some((e) => e.type === "item.completed" && e.itemType === "assistant_text" && e.text.includes(words))).toBe(true);
  expect(events.filter((e) => e.type === "turn.retrying" || (e.type === "runtime.error" &&
    (e.signIn || e.signedOut || e.setup || e.accountRefused || e.usageLimit || e.planSpent)))).toEqual([]);
}

const flagged = "This content was flagged for possible cybersecurity risk.";

async function expectRefusal(engine: string) {
  const events = await turn();
  expect(events.filter(e => e.type === "turn.retrying" || e.type === "runtime.error")).toEqual([
    expect.objectContaining({ type: "runtime.error", safetyRefusal: engine }),
  ]);
  expect(events.find(e => e.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "refusal" });
}

for (const engine of engines) it(engine + " reports a missing plan model once on the provider wire", async () => {
  const play = {
    claude: () => start(ClaudeDriver, "fake-claude-cli", { FAKE_CLAUDE_REPLY_FIXTURE: fixture([diagnostics.claude["plan-model"].failure.result]) }),
    codex: () => start(CodexDriver, "fake-codex-app-server", { FAKE_CODEX_VERSION: "0.180.0", FAKE_CODEX_TOOL_FIXTURE: fixture([
      { method: "turn/completed", params: { turn: diagnostics.codex["plan-model"].failure } },
    ]) }),
    gemini: () => start(AntigravityDriver, "fake-agy-cli", { FAKE_AGY_RESULT_ERROR: diagnostics.gemini["plan-model"].failure.result.error }),
    grok: () => start(GrokAgentDriver, "fake-acp-cli", { FAKE_ACP_REJECTION: JSON.stringify(diagnostics.grok["plan-model"].failure.error) }),
    muse: () => start(MspMuseAgentDriver, "fake-msp-cli", { FAKE_MSP_ITEMS: JSON.stringify([
      { method: "turn/completed", params: { terminal: "failed", error: diagnostics.muse["plan-model"].failure.error } },
    ]) }),
  };
  await play[engine]();
  expect((await turn()).filter(event => event.type === "runtime.error")).toMatchObject([{ usageLimit: { planModel: true, resetsAt: null } }]);
});

it.each(["unauthorized", "usageLimitExceeded", "modelNotFound"])("lets the final %s decide the only failure", async code => {
  const early = { message: code === "modelNotFound" ? "Unexpected status 400" : astraRefusal };
  const error = { message: code === "modelNotFound" ? astraRefusal : code, codexErrorInfo: code };
  await start(CodexDriver, "fake-codex-app-server", { FAKE_CODEX_VERSION: "0.180.0", FAKE_CODEX_TOOL_FIXTURE: fixture([
    { method: "error", params: { error: early, willRetry: false } },
    { method: "turn/completed", params: { turn: { status: "failed", error } } },
  ]) });
  const failures = (await turn()).filter(event => event.type === "runtime.error");
  expect(failures).toHaveLength(1);
  expect(failures[0].usageLimit?.planModel === true).toBe(code === "modelNotFound");
  if (code === "usageLimitExceeded") expect(failures[0].usageLimit).toBeDefined();
});

it("ignores a delayed plan error from another turn", async () => {
  const error = { message: astraRefusal, codexErrorInfo: "modelNotFound" };
  await start(CodexDriver, "fake-codex-app-server", { FAKE_CODEX_TOOL_FIXTURE: fixture([
    { method: "error", params: { turnId: "old", error } },
    { method: "turn/completed", params: { turn: { id: "old", status: "failed", error } } },
    { method: "turn/completed", params: { turn: { status: "completed" } } },
  ]) });
  const events = await turn();
  expect(events.filter(event => event.type === "runtime.error")).toEqual([]);
  expect(events.find(event => event.type === "turn.completed")).toMatchObject({ ok: true });
});

const accessDenied = "Permission 'aiplatform.endpoints.predict' denied on resource '/publishers/google/models/gemini-4-neon-medium' (or it may not exist).";
it.each([accessDenied, "PERMISSION_DENIED (code 403): " + accessDenied])("routes a subscription model denial: %s", async error => {
  await start(AntigravityDriver, "fake-agy-cli", { FAKE_AGY_RESULT_ERROR: error });
  expect((await turn()).find(event => event.type === "runtime.error")).toMatchObject({ usageLimit: { planModel: true } });
});

it.each([
  [{ code: "usage_not_included", message: "Usage not included" }, "plan-model"],
  [{ code: "model_not_found", message: "The model does not exist or you do not have access to it." }, "plan-model"],
  [{ codexErrorInfo: "modelNotFound", message: "Model not found" }, "plan-model"],
  [{ codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 402 } }, message: "Your subscription is paused." }, "payment"],
  [{ codexErrorInfo: "badRequest", message: "To use Codex with your ChatGPT plan, upgrade to Plus: https://chatgpt.com/explore/plus." }, "payment"],
] as const)("keeps access refusals distinct from temporary failures: %j", (error, reason) => {
  expect(engineFailure("codex", { source: "rpc", error })).toBe(reason);
});

it("recognizes an expired trial and the exact unpaid message under a 403", () => {
  for (const result of ["Your Pro trial has expired.", "Claude Code can't use your Claude subscription, usually because your plan has ended or a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly)"]) {
    expect(engineFailure("claude", { source: "result", result: { is_error: true, api_error_status: 403, result } })).toBe("payment");
  }
});

it("keeps model access apart from spent credits", () => {
  const muse = (error: unknown) => engineFailure("muse", { source: "turn", status: "failed", error });
  expect.soft(muse({ message: "model_not_found" })).toBe("plan-model");
  expect.soft(muse({ message: "subscription_quota_exceeded" })).toBe("limit");
});

it("reads a task_complete refusal with no answer", async () => {
  const error = { codex_error_info: "cyber_policy", message: flagged };
  await start(CodexDriver, "fake-codex-app-server", { FAKE_CODEX_TOOL_FIXTURE: fixture([
    { type: "event_msg", payload: { type: "task_complete", turn_id: "native-turn-1", last_agent_message: null, error } },
  ]) });
  await expectRefusal("ChatGPT");
});

it.each(["cyberPolicy", "bioPolicy", "misalignmentPolicyViolation", "cyber_policy"])("Codex reports %s once despite a full window and misleading words", async codexErrorInfo => {
  const error = { codexErrorInfo, message: words };
  await start(CodexDriver, "fake-codex-app-server", { FAKE_CODEX_TOOL_FIXTURE: fixture([
    { method: "account/rateLimits/updated", params: { rateLimits: { primary: { usedPercent: 100 } } } },
    { method: "error", params: { willRetry: false, error } },
    { method: "turn/completed", params: { turn: { status: "failed", error } } },
  ]) });
  await expectRefusal("ChatGPT");
});

it.each([flagged, "unexpected status 401 Unauthorized"])("uses the terminal code after an untyped diagnostic %s", async message => {
  await start(CodexDriver, "fake-codex-app-server", { FAKE_CODEX_TOOL_FIXTURE: fixture([
    { method: "error", params: { message, willRetry: false } },
    { method: "turn/completed", params: { turn: { status: "failed", error: { codexErrorInfo: "cyberPolicy", message: flagged } } } },
  ]) });
  await expectRefusal("ChatGPT");
});

it.each([flagged, "unexpected status 401 Unauthorized"])("ignores an early generic Codex error %s when the turn ends in a refusal", async message => {
  await start(CodexDriver, "fake-codex-app-server", { FAKE_CODEX_TOOL_FIXTURE: fixture([
    { method: "error", params: { willRetry: false, error: { codexErrorInfo: "other", message } } },
    { method: "turn/completed", params: { turn: { status: "failed", error: { codexErrorInfo: "cyberPolicy", message: flagged } } } },
  ]) });
  await expectRefusal("ChatGPT");
});

it.each(["error", "turn/completed"])("ignores a policy %s for another Codex turn", async method => {
  const error = { codexErrorInfo: "cyberPolicy", message: flagged };
  const params = method === "error" ? { threadId: "elsewhere", turnId: "other", willRetry: false, error }
    : { threadId: "codex-thread-1", turn: { id: "other", status: "failed", error } };
  await start(CodexDriver, "fake-codex-app-server", { FAKE_CODEX_TOOL_FIXTURE: fixture([{ method, params }]) });
  const events = await turn();
  expect(events.some(e => e.type === "runtime.error")).toBe(false);
  expect(events.find(e => e.type === "turn.completed")).toMatchObject({ ok: true });
});

it("does not let a late turn/started replace the acknowledged turn", async () => {
  const error = { codex_error_info: "cyber_policy", message: flagged };
  await start(CodexDriver, "fake-codex-app-server", { FAKE_CODEX_TOOL_FIXTURE: fixture([
    { method: "turn/started", params: { threadId: "elsewhere", turn: { id: "old" } } },
    { method: "turn/started", params: { threadId: "codex-thread-1", turn: { id: "old" } } },
    { type: "event_msg", payload: { type: "task_complete", turn_id: "native-turn-1", last_agent_message: null, error } },
  ]) });
  await expectRefusal("ChatGPT");
});

it("reads a refusal delivered in the same chunk as the turn/start reply", async () => {
  await start(CodexDriver, "fake-codex-app-server", { FAKE_CODEX_MODE: "refusal-with-start" });
  await expectRefusal("ChatGPT");
});

it("Codex needs only the failed turn's error code", async () => {
  await start(CodexDriver, "fake-codex-app-server", { FAKE_CODEX_TOOL_FIXTURE: fixture([
    { method: "turn/completed", params: { turn: { status: "failed", error: { codexErrorInfo: "cyberPolicy" } } } },
  ]) });
  await expectRefusal("ChatGPT");
});

it("keeps Claude's own refusal reason when only the assistant frame has it", async () => {
  await start(ClaudeDriver, "fake-claude-cli", { FAKE_CLAUDE_REPLY_FIXTURE: fixture([
    { type: "assistant", message: { content: [], stop_reason: "refusal" } },
    { type: "result", is_error: false, result: "" },
  ]) });
  await expectRefusal("Claude");
});

it.each([true, false])("Claude stops on refusal even with is_error %s", async is_error => {
  await start(ClaudeDriver, "fake-claude-cli", { FAKE_CLAUDE_REPLY_FIXTURE: fixture([
    { type: "result", is_error, result: words, stop_reason: "refusal" },
  ]) });
  await expectRefusal("Claude");
});

it.each(["SAFETY", "PROHIBITED_CONTENT", "SPII"])("Gemini stops on %s before checking the account", async finished_reason => {
  await start(AntigravityDriver, "fake-agy-cli", { FAKE_AGY_REPLAY: JSON.stringify([
    { event: "init", conversation_id: "test" },
    { event: "result", result: { status: "ERROR", finished_reason, error: "PERMISSION_DENIED", response: "" } },
  ]) });
  await expectRefusal("Gemini");
});

it("Grok ends a refusal immediately after its partial text without a billing lookup", async () => {
  const dump = join(scratch, "grok");
  await start(GrokAgentDriver, "fake-acp-cli", { FAKE_ACP_MODE: "refusal", FAKE_ACP_DUMP: dump,
    FAKE_ACP_TOOL_FIXTURE: fixture([{ sessionUpdate: "agent_message_chunk", content: { text: "Checking" } }]),
  });
  const events = await turn();
  expect(events.find(e => e.type === "runtime.error")).toMatchObject({ safetyRefusal: "Grok" });
  expect(events.find(e => e.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "refusal" });
  expect.soft(existsSync(dump + ".billing")).toBe(false);
  expect(events.slice(events.findIndex(e => e.type === "runtime.error") + 1).map(e => e.type)).toEqual(["turn.completed"]);
});

it("Muse reports the filter even on a completed turn", async () => {
  await start(MspMuseAgentDriver, "fake-msp-cli", { FAKE_MSP_ITEMS: JSON.stringify([
    { method: "turn/completed", params: { terminal: "completed", finishReason: "content_filter" } },
  ]) });
  await expectRefusal("Muse");
});

it("leaves lookalike errors, tool output and ordinary answers alone", () => {
  expect(engineFailure("codex", { source: "turn", status: "completed", error: { codexErrorInfo: "cyberPolicy" } })).toBeNull();
  expect(engineFailure("codex", { source: "rpc", error: { message: flagged } })).toBeNull();
  expect(engineFailure("codex", { source: "rpc", error: { codexErrorInfo: "badRequest", message: flagged } })).toBeNull();
  expect(engineFailure("claude", { source: "result", result: { type: "result", parent_tool_use_id: "child", stop_reason: "refusal" } })).toBeNull();
  expect(engineFailure("gemini", { source: "result", result: { status: "ERROR", error: "PERMISSION_DENIED" } })).toBe("refused");
});

it.each([
  ["Notice: You've hit your 5-hour limit. Resets tomorrow.", "usageLimit"],
  ["Account: Not logged in. Run /login again.", "signedOut"],
  ["Account: Claude Code can't use your Claude subscription, usually because a payment is past due. Renew it.", "paymentDue"],
])("Claude handles a changed failure from the result field: %s", async (result, field) => {
  await start(ClaudeDriver, "fake-claude-cli", { FAKE_CLAUDE_REPLY_FIXTURE: fixture([
    { type: "result", is_error: true, result },
  ]) });
  expect((await turn()).find((e) => e.type === "runtime.error")).toHaveProperty(field);
});

it("logs the CLI build even when a chat fails before the first snapshot", async () => {
  const result = "First chat: weekly limit reached. Try tomorrow.";
  await start(ClaudeDriver, "fake-claude-cli", { FAKE_CLAUDE_REPLY_FIXTURE: fixture([
    { type: "result", is_error: true, result },
  ]) });
  const logged = deferred<string>();
  const print = console.warn;
  const warn = vi.spyOn(console, "warn").mockImplementation((row, ...rest) => {
    print(row, ...rest);
    if (String(row).includes(result)) logged.resolve(String(row));
  });
  try {
    expect((await turn()).find((e) => e.type === "runtime.error")).toHaveProperty("usageLimit");
    expect(await logged.promise).toContain('"version":"2.1.232"');
    expect(warn.mock.calls.filter(([row]) => String(row).includes(result))).toHaveLength(1);
  } finally {
    warn.mockRestore();
  }
});

it("Codex reports an untyped usage rejection with a new reset format", async () => {
  const error = { message: "Usage limit reached. Try again in 32 minutes." };
  await start(CodexDriver, "fake-codex-app-server", { FAKE_CODEX_TOOL_FIXTURE: fixture([
    { method: "error", params: { willRetry: false, error } },
  ]) });
  expect((await turn()).find((e) => e.type === "runtime.error")).toMatchObject({ usageLimit: { resetsAt: expect.any(Number) } });
});

it("Grok reads the provider diagnostic beneath a generic RPC failure", async () => {
  const data = { error: { message: "Current plan: monthly quota exhausted" }, retryAfter: 100 };
  await start(GrokAgentDriver, "fake-acp-cli", { FAKE_ACP_REJECTION: JSON.stringify({ code: -32603, message: "Internal error", data }) });
  expect((await turn()).find((e) => e.type === "runtime.error")).toMatchObject({ usageLimit: { resetsAt: expect.any(Number) } });
});

it("Muse recognizes an expired login without an authRequired marker", async () => {
  const error = { kind: "modelError", message: "Login expired. Run `muse login` once more." };
  await start(MspMuseAgentDriver, "fake-msp-cli", { FAKE_MSP_ITEMS: JSON.stringify([
    { method: "turn/completed", params: { terminal: "failed", error } },
  ]) });
  expect((await turn()).find((e) => e.type === "runtime.error")).toMatchObject({ signIn: true });
});

it("Gemini handles a new version of the individual quota notice", async () => {
  await start(AntigravityDriver, "fake-agy-cli", { FAKE_AGY_RESULT_ERROR: "Request failed: Individual quota reached. Resets in 2 hours." });
  expect((await turn()).find((e) => e.type === "runtime.error")).toMatchObject({ planSpent: true, usageLimit: { resetsAt: expect.any(Number) } });
});

it("holds a note helper on the failed engine's own new limit diagnostic", async () => {
  const reply = { type: "result", is_error: true, result: "Subscription usage limit reached. Resets tomorrow." };
  await start(ClaudeDriver, "fake-claude-cli", { FAKE_CLAUDE_HELPER_FAILURE: JSON.stringify({ stdout: JSON.stringify(reply), stderr: "", exitCode: 1 }) });
  const usage = { limits: new Map(), signedOut: new Set<string>(), save: vi.fn() };
  await expect(noteGenerator([], undefined, instance, usage)!("notes", new AbortController().signal)).rejects.toThrow();
  expect(usage.limits.has(instance.instanceId)).toBe(true);
});

it("Claude ignores a reply, tool output and file name repeated in the diagnostics", async () => {
  await start(ClaudeDriver, "fake-claude-cli", { FAKE_CLAUDE_REPLY_FIXTURE: fixture([
    { type: "assistant", message: { content: [{ type: "tool_use", id: "read", name: "Read", input: { file_path: file } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "read", content: readFileSync(file, "utf8") }] } },
    { type: "assistant", message: { content: [{ type: "text", text: words }] } },
    { type: "result", is_error: true, result: "Hook failed", errors: [words, file] },
  ]) });
  await checkQuotes();
});

it("Codex ignores a reply, tool output and file name in a failed command", async () => {
  const item = { type: "commandExecution", id: "read", command: `cat "${file}"`, aggregatedOutput: readFileSync(file, "utf8"), exitCode: 1 };
  await start(CodexDriver, "fake-codex-app-server", { FAKE_CODEX_TOOL_FIXTURE: fixture([
    { method: "item/started", params: { item } },
    { method: "item/completed", params: { item: { ...item, status: "failed" } } },
    { method: "item/completed", params: { item: { type: "agentMessage", id: "reply", text: words } } },
    { method: "error", params: { willRetry: false, error: { codexErrorInfo: "badRequest", message: `Cannot read ${file}: ${words}` } } },
  ]) });
  await checkQuotes();
});

it("Grok ignores a reply, tool output and file name in the rejection data", async () => {
  await start(GrokAgentDriver, "fake-acp-cli", {
    FAKE_ACP_TOOL_FIXTURE: fixture([
      { sessionUpdate: "tool_call", toolCallId: "read", title: "Read", kind: "read", rawInput: { path: file } },
      { sessionUpdate: "tool_call_update", toolCallId: "read", status: "completed", content: [{ type: "content", content: { type: "text", text: readFileSync(file, "utf8") } }] },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: words } },
    ]),
    FAKE_ACP_REJECTION: JSON.stringify({ code: -32603, message: "Internal error", data: { path: file, output: words } }),
  });
  await checkQuotes();
});

it("Muse ignores a reply, tool output and file name", async () => {
  const item = { itemId: "read", kind: "toolCall", tool: "read_file", input: { path: file } };
  await start(MspMuseAgentDriver, "fake-msp-cli", { FAKE_MSP_ITEMS: JSON.stringify([
    { method: "item/started", params: { item } },
    { method: "item/delta", params: { itemId: "read", field: "text", delta: readFileSync(file, "utf8") } },
    { method: "item/completed", params: { item: { ...item, status: "completed" } } },
    { method: "item/started", params: { item: { id: "reply", kind: "agentMessage" } } },
    { method: "item/delta", params: { itemId: "reply", delta: words } },
    { method: "item/completed", params: { item: { id: "reply", kind: "agentMessage", text: words } } },
  ]) });
  await checkQuotes();
});

it.each(["permission denied", "503 unavailable", "sign in", "Individual quota reached."])("Gemini ignores a reply, tool output and file named %s", async (name) => {
  const tool = { step_index: 1, step_type: "tool", tool_name: "read_file", tool_info: { parameters: { path: file }, output: readFileSync(file, "utf8") } };
  await start(AntigravityDriver, "fake-agy-cli", { FAKE_AGY_REPLAY: JSON.stringify([
    { event: "init", conversation_id: "test" },
    { event: "step_update", step_update: { step_index: 0, step_type: "agent_response", state: "DONE", text_delta: words } },
    { event: "step_update", step_update: { ...tool, state: "ACTIVE" } },
    { event: "step_update", step_update: { ...tool, state: "ERROR" } },
    { event: "result", result: { status: "ERROR", error: `File refused: cannot read '${name}.txt'`, response: words } },
  ]) });
  await checkQuotes();
});

it.each([{ api_error: "no_credential" }, { api_error_status: 401 }, { error: "authentication_failed" }])("Claude reports a sign-out even with new words for %j", async (code) => {
  const assistant = "error" in code;
  await start(ClaudeDriver, "fake-claude-cli", { FAKE_CLAUDE_REPLY_FIXTURE: fixture([
    ...(assistant ? [{ type: "assistant", ...code, is_api_error_message: true, message: { content: [{ type: "text", text: "changed" }] } }] : []),
    { type: "result", terminal_reason: "api_error", is_error: true, result: "changed", ...(!assistant && code) },
  ]) });
  expect((await turn()).filter((e) => e.type === "runtime.error")).toEqual([
    expect.objectContaining({ message: "Claude is not signed in.", setup: true, signIn: true, signedOut: true }),
  ]);
});

it("reads the Claude helper's signed-out JSON even with empty stderr and exit 1", async () => {
  const { reply } = JSON.parse(readFileSync(new URL("../../test/fixtures/recorded/claude/review-signed-out.json", import.meta.url), "utf8"));
  await start(ClaudeDriver, "fake-claude-cli", { FAKE_CLAUDE_HELPER_FAILURE: JSON.stringify(reply) });
  const usage = { limits: new Map(), signedOut: new Set<string>(), save: vi.fn() };
  await expect(noteGenerator([], undefined, instance, usage)!("notes", new AbortController().signal)).rejects.toThrow();
  expect([...usage.signedOut]).toEqual([instance.instanceId]);
});

it.each(["login failed", "API key.txt", "ENOENT", "not logged in", "quota exceeded", "429 rate limit"])("keeps note helpers available after a file error mentioning %s", async (name) => {
  const usage = { limits: new Map(), signedOut: new Set<string>(), save: vi.fn() };
  const helper = { enabled: true, instanceId: "own", driverKind: "claudeAgent", generateText: async () => { throw new Error(`Cannot read '${name}'`); } };
  await expect(noteGenerator([], undefined, helper, usage)!("notes", new AbortController().signal)).rejects.toThrow("Cannot read");
  expect(noteGenerator([], undefined, helper, usage)).not.toBeNull();
  expect(usage.save).not.toHaveBeenCalled();
});

it("reads the missing command code even on a PC with a different language", async () => {
  const usage = { limits: new Map(), signedOut: new Set<string>(), save: vi.fn() };
  const helper = { enabled: true, instanceId: "own", driverKind: "claudeAgent", generateText: async () => { throw Object.assign(new Error("지정된 파일을 찾을 수 없습니다"), { code: "ENOENT" }); } };
  await expect(noteGenerator([], undefined, helper, usage)!("notes", new AbortController().signal)).rejects.toThrow();
  expect([...usage.signedOut]).toEqual(["own"]);
});

it("observes the engine status even if the rest of the diagnostic changes", () => {
  expect(agyFailure("UNAUTHENTICATED (code 401): changed")).toBe("signed-out");
  expect(agyFailure("PERMISSION_DENIED (code 403): changed")).toBe("refused");
  expect(agyFailure("Error 503, Message: changed, Status: UNAVAILABLE, Details: []")).toBe("server_error");
  expect(agyFailure("Error 429, Message: changed, Status: RESOURCE_EXHAUSTED, Details: []")).toBe("rate_limited");
  expect(codexSignedOut({ codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } } })).toBe(true);
  expect(codexSignedOut({ codexErrorInfo: "unauthorized" })).toBe(true);
  expect(museLimit({ quota: { limitKind: "tierLimit", resetsAtMs: 1800000000000 } })).toEqual({ resetsAt: 1800000000000 });
});

it("does not treat a file permission error as a refused account", () => {
  expect(agyFailure("permission denied")).toBeNull();
  expect(agyFailure("forbidden")).toBeNull();
});

it("keeps specific codes ahead of conflicting words", () => {
  expect(claudeSignedOut({ api_error_status: 500, result: "Not logged in · Please run /login" })).toBe(false);
  expect(codexSignedOut({ codexErrorInfo: "badRequest", message: "unexpected status 401 Unauthorized" })).toBe(false);
  expect(chatUsageLimit("claude", { type: "result", is_error: true, api_error_status: 500, result: "You've hit your limit" })).toBeNull();
  expect(chatUsageLimit("claude", { type: "result", is_error: false, result: "You've hit your limit" })).toBeNull();
  expect(chatUsageLimit("codex", { codexErrorInfo: "badRequest", message: "You've hit your usage limit" })).toBeNull();
});

it("reads a 429 from the RPC code and ignores quoted limit messages", () => {
  expect(usageLimitFromError(Object.assign(new Error("changed"), { code: 429 }), true)).toEqual({ resetsAt: null });
  expect(usageLimitFromError(Object.assign(new Error("changed"), { code: 429 }), false)).toBeNull();
  expect(usageLimitFromError(new Error("tool output: rate limit exceeded"), true)).toBeNull();
});
