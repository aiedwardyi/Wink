import { mkdtempSync, rmSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { workerActivity, workerModelEvent } from "./worker-activity.mjs";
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

it("marks Claude launches with file settings as unavailable for activity reads", () => {
  const worker = { args: ["--settings", "settings.json"], session: { engine: "claude" } };
  const workerSession = createWorkerSession(worker, "pane", tmpdir(), null);
  expect(workerSession).toBeNull();
  const session = { workerSession, botPane: true, engine: "claude", spawnedAt: 1000, exitCode: null };
  expect(workerActivity(session)).toEqual({ state: "unknown", at: 1000, unavailable: true });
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
  expect(await event("task_complete")).toBe("unknown");
});

it("ignores old turns and quoted events in the session stream", async () => {
  const { write } = stream("codex");
  expect(await write({ type: "event_msg", payload: { type: "task_started" } }, 999)).toBeUndefined();
  expect(await write({ type: "response_item", payload: { type: "message", text: "wait_agent" } })).toBeUndefined();
});

it("uses model hook order without treating a permission hook as a user prompt", () => {
  const { session } = stream("codex");
  session.workerSession.run.transcriptPath = null;
  expect(workerActivity(session).state).toBe("starting");
  workerModelEvent(session, { source: "PreModelRequest", started: 2000 });
  workerModelEvent(session, { source: "PermissionRequest", started: 2100 });
  expect(workerActivity(session).state).toBe("working");
  workerModelEvent(session, { source: "Interrupt", started: 2300 });
  workerModelEvent(session, { source: "PreModelRequest", started: 2200 });
  expect(workerActivity(session).state).toBe("unknown");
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
  expect(await write({ type: "assistant", message: { content: [], stop_reason: "end_turn" } })).toBe("unknown");
});
