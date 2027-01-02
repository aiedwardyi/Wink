import { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { closeMessageDb } from "../message-db.ts";
import * as procs from "../procs.ts";
import { stoppedReplies } from "../stopped-reply.ts";
import { Store } from "../store.ts";
import { recordEvents } from "../testing/events.ts";
import { createFixtureHome } from "../testing/test-home.ts";
import { CodexDriver } from "./codex.ts";

afterEach(() => { vi.restoreAllMocks(); });

async function streamingTurn(itemId?: string) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdio: ReturnType<typeof procs.spawnCli>["stdio"] = [stdin, stdout, stderr, null, null];
  const child = Object.assign(new ChildProcess(), { stdin, stdout, stderr, stdio });
  vi.spyOn(procs, "spawnCli").mockReturnValue(child);
  const retire = vi.spyOn(procs, "killCliTree").mockImplementation(() => {});
  const write = (...frames: object[]) => stdout.write(frames.map(frame => JSON.stringify(frame) + "\n").join(""));
  const interrupts: number[] = [];
  stdin.on("data", chunk => {
    const { id, method } = JSON.parse(String(chunk));
    if (id === undefined) return;
    if (method === "turn/interrupt") return interrupts.push(id);
    const result = method === "thread/start" ? { thread: { id: "native" } }
      : method === "turn/start" ? { turn: { id: "turn" } } : {};
    queueMicrotask(() => {
      write({ id, result });
      if (method === "turn/start") write({ method: "item/agentMessage/delta", params: { itemId, delta: "Visible fragment" } });
    });
  });
  const selection = () => ({ instanceId: "codex", model: "gpt-6.2-sol" });
  const store = new Store(selection);
  const { threadId } = store.createBot();
  const instance = await CodexDriver.create({
    instanceId: "codex", displayName: "Codex", enabled: true, environment: { CODEX_HOME: createFixtureHome("codex-") },
    config: { cli: "fake", fullAuto: true }, deferCatalog: new Promise(() => {}),
  });
  const { adapter } = instance;
  const recorder = recordEvents(adapter);
  const partial = stoppedReplies((thread, row) => store.appendMessage(thread, { ...row, role: "bot", kind: "text", stopped: true }));
  adapter.onEvent(event => {
    partial.observe(event, () => event.type === "turn.completed" && !event.ok ? "failed" : undefined);
    if (event.type === "item.completed" && event.itemType === "assistant_text") {
      store.appendMessage(threadId, { role: "bot", kind: "text", text: event.text });
    }
  });
  await adapter.sendTurn({ threadId, text: "work" });
  await recorder.until(event => event.type === "content.delta");
  const interrupt = () => adapter.interruptTurn(threadId, undefined, "sendNow");
  const close = () => {
    Object.assign(child, { exitCode: 0 });
    child.emit("close", 0);
  };
  const rows = () => {
    closeMessageDb();
    return new Store(selection).messagesFor(threadId).map(row => [row.text, !!row.stopped]);
  };
  const ends = () => recorder.events.filter(event => event.type === "turn.completed");
  return { child, write, interrupts, retire, interrupt, close, rows, ends, busy: () => adapter.hasSession(threadId), instance, events: recorder.events };
}

const item = { method: "item/completed", params: { item: { type: "agentMessage", text: "Visible fragment" } } };
const terminal = (status: string) => ({ method: "turn/completed", params: { turn: { id: "turn", status } } });
const read = { method: "item/started", params: { threadId: "native", turnId: "turn", item: { type: "userMessage" } } };

it.each(["sealed", "splitSealed", "packet", "split", "read"])("saves only the visible fragment on Send now (%s)", async mode => {
  const turn = await streamingTurn();
  await turn.interrupt();
  await turn.interrupt();
  expect(turn.interrupts).toHaveLength(1);
  const ack = { id: turn.interrupts[0], result: {} };
  const tail = mode === "read" ? [read, terminal("interrupted")] : mode === "sealed" || mode === "splitSealed" ? [item, terminal("interrupted")] : [
    { method: "item/agentMessage/delta", params: { delta: " LATE" } },
    { method: item.method, params: { item: { ...item.params.item, text: "Visible fragment LATE" } } },
    terminal("completed"),
  ];
  if (mode.startsWith("split")) {
    turn.write(ack);
    await setImmediate();
    expect.soft(turn.busy()).toBe(true);
    turn.write(...tail);
  } else turn.write(ack, ...tail);
  expect.soft(turn.busy()).toBe(false);
  expect.soft(turn.events.filter(event => event.type === "content.delta")).toMatchObject([{ delta: "Visible fragment" }]);
  turn.close();
  await turn.instance.dispose();
  expect.soft(turn.rows()).toEqual([["Visible fragment", true]]);
  expect(turn.ends()).toMatchObject([{ ok: false, stopReason: "interrupted" }]);
});

it.each([1, 2])("keeps the words on screen that codex drops for the lines it reads (%i)", async lines => {
  const turn = await streamingTurn();
  turn.write(...Array.from({ length: lines }, () => read),
    { method: "item/agentMessage/delta", params: { itemId: "next", delta: "The answer" } },
    { method: "item/completed", params: { item: { id: "next", type: "agentMessage", phase: "final_answer", text: "The answer" } } },
    terminal("completed"));
  turn.close();
  await turn.instance.dispose();
  expect.soft(turn.rows()).toEqual([["Visible fragment", false], ["The answer", false]]);
  expect(turn.events.filter(event => event.type === "item.completed")).toMatchObject([{ phase: "commentary", beforeLine: true }, { phase: "final_answer" }]);
});

it.each(["same", "streamed", "on completion", "two lines"])("saves the whole message when the same item finishes after a line (%s)", async mode => {
  const turn = await streamingTurn("a");
  const tail = mode === "same" ? "" : " grows";
  turn.write(read,
    ...(tail && mode !== "on completion" ? [{ method: "item/agentMessage/delta", params: { itemId: "a", delta: tail } }] : []),
    ...(mode === "two lines" ? [read, read] : []),
    { method: item.method, params: { item: { ...item.params.item, id: "a", text: "Visible fragment" + tail } } },
    terminal("completed"));
  turn.close();
  await turn.instance.dispose();
  const whole = "Visible fragment" + tail;
  expect(turn.events.flatMap(e => e.type === "item.completed" && e.itemType === "assistant_text" ? [[e.text, "beforeLine" in e]] : []))
    .toEqual([["Visible fragment", true], ...(mode === "two lines" ? [[whole, true]] : []), [whole, false]]);
});

it.each([false, true])("waits for close without a terminal frame (rejected %s)", async rejected => {
  const turn = await streamingTurn();
  await turn.interrupt();
  const id = turn.interrupts[0];
  turn.write(rejected ? { id, error: { message: "turn mismatch" } } : { id, result: {} });
  await setImmediate();
  expect.soft(turn.busy()).toBe(true);
  expect.soft(turn.ends()).toEqual([]);
  expect.soft(turn.retire).toHaveBeenCalledOnce();
  turn.close();
  expect(turn.busy()).toBe(false);
  expect(turn.ends()).toMatchObject([{ ok: false, stopReason: "interrupted" }]);
  expect(turn.rows()).toEqual([["Visible fragment", true]]);
  await turn.instance.dispose();
});

it("keeps a reply completed before Send now", async () => {
  const turn = await streamingTurn();
  turn.write(item, terminal("completed"));
  await turn.interrupt();
  turn.close();
  expect(turn.interrupts).toEqual([]);
  expect(turn.ends()).toMatchObject([{ ok: true, stopReason: null }]);
  expect(turn.rows()).toEqual([["Visible fragment", false]]);
  await turn.instance.dispose();
});

it("does not release a running turn on a child error or a different turn's completion", async () => {
  const turn = await streamingTurn();
  await turn.interrupt();
  turn.write({ method: "turn/completed", params: { turn: { id: "previous", status: "completed" } } });
  turn.child.emit("error", new Error("fixture error"));
  expect.soft(turn.busy()).toBe(true);
  expect.soft(turn.events.filter(event => event.type === "runtime.error")).toHaveLength(1);
  turn.close();
  expect(turn.ends()).toMatchObject([{ ok: false, stopReason: "interrupted" }]);
  await turn.instance.dispose();
});

it("reports a native failure after the interrupt acknowledgement", async () => {
  const turn = await streamingTurn();
  await turn.interrupt();
  turn.write({ id: turn.interrupts[0], result: {} });
  await setImmediate();
  const error = { message: "stream failed" };
  turn.write({ method: "error", params: { error } },
    { method: "turn/completed", params: { turn: { id: "turn", status: "failed", error } } });
  turn.close();
  expect(turn.events.filter(event => event.type === "runtime.error")).toMatchObject([error]);
  expect(turn.ends()).toMatchObject([{ ok: false, stopReason: error.message }]);
  expect(turn.busy()).toBe(false);
  expect(turn.rows()).toEqual([["Visible fragment", true]]);
  await turn.instance.dispose();
});

it.each([
  ["usage_limit", { message: "Plan spent", codexErrorInfo: "usageLimitExceeded" }],
  ["api_credit_promo", { message: "codex_byok_restricted_by_api_credit_promo" }],
] as const)("preserves %s while waiting for close", async (stopReason, error) => {
  const turn = await streamingTurn();
  await turn.interrupt();
  turn.write({ method: "error", params: { error } }, { id: turn.interrupts[0], result: {} });
  await setImmediate();
  expect.soft(turn.busy()).toBe(true);
  turn.close();
  expect(turn.events.filter(event => event.type === "runtime.error")).toHaveLength(1);
  expect(turn.ends()).toMatchObject([{ ok: false, stopReason }]);
  await turn.instance.dispose();
});
