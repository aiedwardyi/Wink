import { mkdtempSync, rmSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { workerActivity, workerModelEvent } from "./worker-activity.mjs";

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
