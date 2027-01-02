import { mkdtempSync, rmSync, appendFileSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { listedRuns, rosterChip, workerRuns } from "../src/lib/worker-runs.ts";
import { turnOpen, workerActivity, workerModelEvent } from "./worker-activity.mjs";
import { capturedSession, captureWorkerSession, createWorkerSession } from "./worker-session.mjs";

const nativeId = "00000000-0000-4000-8000-000000000000";
const folders = [];
afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function stream(engine) {
  const dir = mkdtempSync(join(tmpdir(), "worker-activity-"));
  folders.push(dir);
  const transcriptPath = join(dir, (engine === "codex" ? "rollout-test-" : "") + nativeId + ".jsonl");
  const session = { workerSession: { run: { engine, nativeId, transcriptPath } }, spawnedAt: 1000, exitCode: null };
  const write = async (row, time = 2000) => {
    const record = { sessionId: nativeId, timestamp: new Date(time).toISOString(), ...row };
    appendFileSync(transcriptPath, JSON.stringify(record) + "\n");
    workerActivity(session);
    await session.workerSession.activity.reading;
    return session.workerSession.activity.value?.state;
  };
  return { session, write };
}

function listed(session, launched) {
  const sessionId = "aaaaaaaa-1";
  const label = "Build | " + session.engine;
  const messages = launched ? [{ id: "launch", at: 1000, role: "bot", kind: "launch", text: `Launched ${label}\nLabel: ${label}\nSession: ${sessionId}` }] : [];
  const pane = { sessionId, label, exited: session.exitCode !== null, workerActivity: workerActivity(session) };
  const chip = rosterChip(workerRuns(messages), [pane]);
  return listedRuns(chip.runs, chip.livePanes, chip.paneLabels, chip.endedPanes, chip.activities)[0]?.state;
}

it.each(["claude", "codex", "gemini", "grok", "muse", "script"])("shows a running %s command before session events and after adoption", engine => {
  const run = ["claude", "codex", "grok"].includes(engine) ? { engine } : null;
  const session = { botPane: true, engine, spawnedAt: 1000, exitCode: null, typed: true, shellExecuting: true, workerSession: run && { run } };
  expect.soft(listed(session, engine !== "script")).toBe(engine === "script" ? undefined : "working");
  expect.soft(listed({ ...session, workerSession: run && { run }, workerFinished: false }, false)).toBe(engine === "script" ? undefined : "working");
  expect(listed({ ...session, exitCode: 0 }, false)).toBe(engine === "script" ? undefined : "ended");
});

it.each(["codex", "claude", "claude with text blocks"])("keeps the card working at the end of the earlier %s turn", async (format) => {
  const engine = format.split(" ")[0];
  const content = format === engine ? "Read first" : [{ type: "text", text: "Read first" }];
  const { session, write } = stream(engine);
  const event = (start) => engine === "codex" ? { type: "event_msg", payload: { type: start ? "task_started" : "task_complete" } }
    : start ? { type: "user", message: { content } } : { type: "assistant", message: { content: [], stop_reason: "end_turn" } };
  await write(event(true));
  session.cardAt = 3000;
  expect(await write(event(false), 4000)).toBe("working");
  await write(event(true), 5000);
  expect(await write(event(false), 6000)).toBe("ended");
});

it("does not count an empty shell or a command back at its prompt as working", () => {
  const session = { botPane: true, spawnedAt: 1000, exitCode: null, shellExecuting: false, engine: "script" };
  expect(listed({ ...session, typed: false }, false)).toBeUndefined();
  expect(workerActivity({ ...session, typed: false }).state).toBe("waiting");
  expect(listed({ ...session, typed: true, workerFinished: true }, false)).toBeUndefined();
  expect(workerActivity({ ...session, typed: true, workerFinished: true }).state).toBe("ended");
});

it("marks Claude launches with file settings as unavailable for activity reads", () => {
  const worker = { args: ["--settings", "settings.json"], session: { engine: "claude" } };
  const workerSession = createWorkerSession(worker, "pane", tmpdir(), null);
  expect(workerSession).toBeNull();
  const session = { workerSession, botPane: true, engine: "claude", spawnedAt: 1000, exitCode: null };
  expect(workerActivity(session)).toEqual({ state: "working", at: 1000, unavailable: true });
  expect(workerActivity({ ...session, exitCode: 0 })).toBeUndefined();
  expect(workerActivity({ ...session, botPane: false })).toBeUndefined();
});

it("accepts permission prompts only for the confirmed resumed worker", () => {
  const run = { engine: "claude", nativeId: null, cwd: tmpdir(), launchGeneration: "generation" };
  const session = { workerSession: { auth: "fixture", run }, exitCode: null, spawnedAt: 1000 };
  const sessions = new Map([["pane", session]]);
  const ledger = { id: "pane", session: { ...run }, state: "running" };
  const runs = { capture: input => {
    const confirmed = capturedSession(ledger, input);
    if (!confirmed) return false;
    ledger.session = confirmed;
    return true;
  } };
  const hook = { pane: "pane", session_id: nativeId, launchGeneration: run.launchGeneration, cwd: run.cwd, transcript_path: null };
  const send = input => captureWorkerSession(sessions, runs, "Bearer fixture", input);
  const prompt = { ...hook, source: "permission_prompt", started: 2000 };
  expect(send(prompt)).toBe(false);
  expect(send({ ...hook, source: "resume" })).toBe(true);
  expect(send({ ...prompt, session_id: "10000000-0000-4000-8000-000000000000" })).toBe(false);
  expect(send(prompt)).toBe(true);
  expect(workerActivity(session)).toEqual({ state: "waiting", at: 2000 });
});

it("tracks a Codex turn and only waits for an outstanding helper call", async () => {
  const { write } = stream("codex");
  const event = type => write({ type: "event_msg", payload: { type } });
  const item = (type, call_id, name) => write({ type: "response_item", payload: { type, call_id, name } });
  expect(await event("task_started")).toBe("working");
  expect(await item("function_call", "spawn", "spawn_agent")).toBe("working");
  expect(await item("function_call", "wait", "wait_agent")).toBe("helpers");
  expect(await item("function_call_output", "spawn")).toBe("helpers");
  expect(await item("function_call_output", "wait")).toBe("working");
  expect(await event("task_complete")).toBe("ended");
});

it("ignores old turns and quoted events in the session stream", async () => {
  const { write } = stream("codex");
  expect(await write({ type: "event_msg", payload: { type: "task_started" } }, 999)).toBeUndefined();
  expect(await write({ type: "response_item", payload: { type: "message", text: "wait_agent" } })).toBeUndefined();
});

it.each([[true, "one"], [false, "one"], [true, undefined], [false, undefined]])("keeps a helper refusal across Stop, hook first %s, id %s", async (first, id) => {
  const { session, write } = stream("codex");
  const stop = () => workerModelEvent(session, { source: "Stop", turn: "one", started: 2001 });
  if (first) stop();
  await write({ type: "event_msg", payload: { type: "task_complete", turn_id: id, last_agent_message: null, error: { codex_error_info: "cyber_policy" } } });
  if (!first) stop();
  expect(session.workerSession.activity.value).toMatchObject({ state: "ended", safetyRefusal: "ChatGPT" });
  workerModelEvent(session, { source: "PreModelRequest", turn: "two", started: 3000 });
  expect(session.workerSession.activity.value).toEqual({ state: "working", at: 3000 });
});

it("uses model hook order without treating a permission hook as a user prompt", () => {
  const { session } = stream("codex");
  session.workerSession.run.transcriptPath = null;
  expect(workerActivity(session).state).toBe("working");
  workerModelEvent(session, { source: "PreModelRequest", started: 2000 });
  workerModelEvent(session, { source: "PermissionRequest", started: 2100 });
  expect(workerActivity(session).state).toBe("working");
  workerModelEvent(session, { source: "Interrupt", started: 2300 });
  workerModelEvent(session, { source: "PreModelRequest", started: 2200 });
  expect(workerActivity(session).state).toBe("ended");
});

it("keeps parallel foreground Claude agents distinct from background work", async () => {
  const { write } = stream("claude");
  const agent = (id, background = false) => ({ type: "tool_use", id, name: "Agent", input: { run_in_background: background } });
  const result = id => write({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id }] } });
  expect(await write({ type: "user", message: { content: "Check" } })).toBe("working");
  expect(await write({ type: "assistant", message: { content: [agent("a", true)] } })).toBe("working");
  expect(await write({ type: "assistant", message: { content: [agent("b"), agent("c")] } })).toBe("helpers");
  expect(await result("b")).toBe("helpers");
  expect(await result("c")).toBe("working");
  expect(await write({ type: "assistant", message: { content: [], stop_reason: "end_turn" } })).toBe("ended");
});

it("keeps a finished Claude turn ended when the idle session is compacted or was stopped by hand", async () => {
  const { write } = stream("claude");
  const end = () => write({ type: "assistant", message: { content: [], stop_reason: "end_turn" } });
  expect(await end()).toBe("ended");
  expect(await write({ type: "user", isCompactSummary: true, message: { content: "Summary" } }, 3000)).toBe("ended");
  expect(await write({ type: "user", message: { content: "Next" } }, 4000)).toBe("working");
  expect(await write({ type: "user", message: { content: [{ type: "text", text: "[Request interrupted by user]" }] } }, 5000)).toBe("ended");
});

it("ends a reported helper's turn that stops on an API error, not one that may be continued", async () => {
  const { session, write } = stream("claude");
  const limit = { type: "assistant", isApiErrorMessage: true, message: { content: [{ type: "text", text: "You've hit your weekly limit" }], stop_reason: "stop_sequence" } };
  expect(await write({ type: "user", message: { content: "Check" } })).toBe("working");
  expect(await write(limit, 3000)).toBe("working");
  session.doneReported = true;
  expect(await write({ type: "user", message: { content: "Next" } }, 4000)).toBe("working");
  expect(await write(limit, 5000)).toBe("ended");
});

it("keeps working through a record too large to read", async () => {
  const { session, write } = stream("claude");
  expect(await write({ type: "user", message: { content: "Check" } })).toBe("working");
  expect(await write({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", content: "x".repeat(300 * 1024) }] } })).toBe("working");
  expect(workerActivity(session)).toEqual({ state: "working", at: 2000 });
});

it("does not call its state the AI's own record after skipping or starting over, until the next row says so", async () => {
  for (const jump of ["skipped", "emptied"]) {
    const { session, write } = stream("claude");
    const shared = [];
    session.shareActivity = activity => shared.push([activity.state, activity.recorded]);
    await write({ type: "assistant", message: { content: [], stop_reason: "end_turn" } });
    if (jump === "emptied") truncateSync(session.workerSession.run.transcriptPath);
    await write({ type: "user", isCompactSummary: true, message: { content: "x".repeat(300 * 1024) } }, 3000);
    expect(shared).toEqual([["ended", true], ["working", false]]);
    expect(turnOpen(session)).toBe(false);
    await write({ type: "user", message: { content: "Next" } }, 4000);
    expect(shared.at(-1)).toEqual(["working", true]);
    expect(turnOpen(session)).toBe(true);
  }
});

it("does not call a guess the AI's own record while its session file is missing", async () => {
  const { session } = stream("claude");
  const shared = [];
  session.shareActivity = activity => shared.push(activity);
  session.workerSession.run.transcriptPath = join(tmpdir(), "missing", nativeId + ".jsonl");
  expect(workerActivity(session).state).toBe("working");
  await session.workerSession.activity.reading;
  expect(shared).toEqual([{ state: "working", at: 1000 }]);
});
