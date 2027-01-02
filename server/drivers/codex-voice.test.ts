import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";

import { CODEX_ASTRA, PREVIOUS_CODEX_ASTRA } from "../../shared/replaced-models.ts";
import type { ProviderInstance, SendTurnInput } from "../contracts.ts";
import * as procs from "../procs.ts";
import { recordEvents } from "../testing/events.ts";
import { astraRefusal } from "../testing/plan-failures.ts";
import { testHome } from "../testing/test-home.ts";
import { bindVoiceTurn, voiceTurn } from "../voice-answer.ts";
import { CodexDriver } from "./codex.ts";
import { awaitDyingAppServers } from "./codex-catalog.ts";

const cli = fileURLToPath(new URL("../testing/fake-codex-app-server.ts", import.meta.url));
const native = { threadId: "codex-thread-1", turnId: "native-turn-1" };
const turn = { id: native.turnId };
const started = { method: "turn/started", params: { threadId: native.threadId, turn } };
const done = { method: "turn/completed", params: { threadId: native.threadId, turn: { ...turn, status: "completed" } } };
const message = (phase: string, text: string) => ({
  method: "item/completed", params: { ...native, item: { type: "agentMessage", id: phase, phase, text } },
});
const progress = message("commentary", "Checking");
const final = message("final_answer", "Two passed");
const threadId = "thread";
let instance: ProviderInstance;

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await instance?.dispose();
  await awaitDyingAppServers();
});

async function ask({ start, steer, refused, overloaded }: {
  start?: (reply: { id: number; result: { turn: typeof turn } }) => object[];
  steer?: (id: number, clientId: string) => object[];
  refused?: boolean;
  overloaded?: boolean;
} = {}) {
  chmodSync(cli, 0o755);
  const refusal = join(testHome(), "refusal");
  if (refused) writeFileSync(refusal, astraRefusal);
  const state = join(testHome(), "overload");
  if (overloaded) {
    vi.stubEnv("FAKE_CODEX_RETRY_SCALE", "0.001");
    writeFileSync(state, "0");
  }
  instance = await CodexDriver.create({
    instanceId: "codex-test", displayName: "Codex", enabled: true, config: { cli, fullAuto: false },
    environment: {
      FAKE_CODEX_MODE: "steer-reject", ...(refused && { FAKE_CODEX_ASTRA_REJECTION: refusal, FAKE_CODEX_VERSION: "0.180.0" }),
      ...(overloaded && { FAKE_CODEX_TRANSIENTS: "1", FAKE_CODEX_STATE: state }),
    },
  });
  const { adapter } = instance;
  const recorder = recordEvents(adapter);
  const spawn = procs.spawnCli;
  let feed!: (...frames: object[]) => void;
  vi.spyOn(procs, "spawnCli").mockImplementation((...args) => {
    const child = spawn(...args);
    const stdin = child.stdin!;
    const write = stdin.write.bind(stdin);
    feed = (...frames) => child.stdout!.emit("data", frames.map(frame => JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n").join(""));
    vi.spyOn(stdin, "write").mockImplementation(chunk => {
      const { id, method, params } = JSON.parse(String(chunk));
      if (start && method === "turn/start") queueMicrotask(() => feed(...start({ id, result: { turn } })));
      else if (steer && method === "turn/steer") queueMicrotask(() => feed(...steer(id, params.clientUserMessageId)));
      else return write(chunk);
      return true;
    });
    return child;
  });
  const input: SendTurnInput = { threadId, text: "How many passed?", ...((refused || overloaded) && { model: CODEX_ASTRA.id }) };
  bindVoiceTurn(input, "bot", {
    id: "ask", at: 1, role: "user", kind: "text", text: input.text,
    sendId: "openai-1234567890", call: { id: "c-0123456789ab", order: true },
  }, input.text, () => true);
  await adapter.sendTurn(input);
  await recorder.until(e => e.type === "content.delta");
  const finish = async (eligible: boolean) => {
    feed(final, done);
    const end = await recorder.until(e => e.type === "turn.completed");
    recorder.stop();
    expect(end).toMatchObject({ ok: true });
    const items = recorder.events.filter(e => e.type === "item.completed" && e.itemType === "assistant_text");
    expect(items.at(-1)).toMatchObject({ text: "Two passed" });
    expect(items.filter(e => e[voiceTurn]).map(e => e.text)).toEqual(eligible ? ["Two passed"] : []);
    expect(Boolean(end[voiceTurn])).toBe(eligible);
  };
  return { adapter, feed, finish, recorder };
}

it.each(["invalid params", "method not found"])("keeps the answer after a separate typed message is rejected (%s)", async reason => {
  const { adapter, finish } = await ask(reason === "invalid params" ? {} : {
    steer: id => [{ id, error: { code: -32601, message: reason } }],
  });
  expect(await adapter.steer!(threadId, "Another question")).toBe(false);
  await finish(true);
});

it("speaks the answer of GPT-6.2 Astra when the account has no GPT-6.3 yet", async () => {
  const { finish, recorder } = await ask({ refused: true });
  await finish(true);
  expect(recorder.events.find(e => e.type === "turn.completed")).toMatchObject({ model: PREVIOUS_CODEX_ASTRA.id });
});

it.each([false, true])("speaks the answer once after a 503 on a call (6.3 refused %s)", async refused => {
  const { finish, recorder } = await ask({ refused, overloaded: true });
  expect(recorder.events.filter(e => e.type === "turn.retrying")).toHaveLength(1);
  await finish(true);
});

it.each(["before", "after"])("keeps the voice answer when matching commentary arrives %s the start reply", async order => {
  const { finish } = await ask({ start: reply => order === "before" ? [started, progress, reply] : [started, reply, progress] });
  await finish(true);
});

it.each([
  ["no start notification", [progress]],
  ["another thread", [{ ...started, params: { threadId: "other", turn } }, progress]],
  ["another turn", [{ ...started, params: { ...started.params, turn: { id: "other" } } },
    { ...progress, params: { ...progress.params, turnId: "other" } }]],
  ["an early final", [started, message("final_answer", "Earlier answer")]],
] as const)("withholds voice after %s before the start reply", async (_reason, frames) => {
  const { finish } = await ask({ start: reply => [...frames, reply] });
  await finish(false);
});

it("withholds voice and ignores another turn's commentary before the start reply", async () => {
  const foreign = { ...progress, params: { ...progress.params, turnId: "other" } };
  const { finish, recorder } = await ask({ start: reply => [started, foreign, progress, reply] });
  await finish(false);
  expect(recorder.events.filter(e => e.type === "content.delta" && e.delta === "Checking")).toHaveLength(1);
});

const rejected = { code: -32602, message: "turn mismatch" };

it.each([
  ["accepted", { result: { turnId: native.turnId } }, true],
  ["mismatched", { result: { turnId: "other" } }, false],
  ["uncertain", { error: { code: -32603, message: "internal error" } }, false],
  ["contradictory", { error: rejected, result: { turnId: native.turnId } }, false],
] as const)("withholds voice for a steer whose response is %s", async (_mode, response, accepted) => {
  const { adapter, finish } = await ask({ steer: id => [{ id, ...response }] });
  expect(await adapter.steer!(threadId, "Follow up")).toBe(accepted);
  await finish(false);
});

it.each(["before", "after"])("withholds voice when Codex reads the steer %s rejecting it", async order => {
  const { adapter, finish } = await ask({
    start: order === "after" ? reply => [started, reply, progress] : undefined,
    steer: (id, clientId) => {
      const read = { method: "item/started", params: { ...native, item: { type: "userMessage", clientId } } };
      const reject = { id, error: rejected };
      return order === "before" ? [read, reject] : [reject, read];
    },
  });
  expect(await adapter.steer!(threadId, "Follow up")).toBe(order === "before");
  await finish(false);
});

it("withholds voice when one steer is rejected and another is still pending", async () => {
  const { adapter, finish } = await ask({ steer: vi.fn().mockReturnValueOnce([]).mockImplementation(id => [{ id, error: rejected }]) });
  const pending = adapter.steer!(threadId, "First");
  expect(await adapter.steer!(threadId, "Second")).toBe(false);
  await finish(false);
  expect(await pending).toBe(false);
});

it("withholds completion when a steer is pending after the final item", async () => {
  const { adapter, feed, recorder } = await ask({ steer: () => [] });
  feed(final);
  const pending = adapter.steer!(threadId, "More");
  feed(done);
  const end = await recorder.until(e => e.type === "turn.completed");
  recorder.stop();
  expect(await pending).toBe(false);
  expect(end).toMatchObject({ ok: true });
  expect(end[voiceTurn]).toBeUndefined();
});

it("withholds completion when stopped after the final item", async () => {
  const { adapter, feed, recorder } = await ask();
  feed(final);
  await adapter.interruptTurn(threadId);
  feed(done);
  const end = await recorder.until(e => e.type === "turn.completed");
  recorder.stop();
  expect(end).toMatchObject({ ok: false, stopReason: "interrupted" });
  expect(end[voiceTurn]).toBeUndefined();
});

const named = (clientId?: string) => ({ method: "item/started", params: { ...native, item: { type: "userMessage", ...(clientId && { clientId }) } } });

it("tells a joined line as read when Codex names it, not when Codex takes it", async () => {
  let clientId = "";
  const { adapter, feed, recorder } = await ask({
    start: reply => [started, reply, named(), progress],
    steer: (id, sent) => { clientId = sent; return [{ id, result: { turnId: native.turnId } }]; },
  });
  const consumed = vi.fn();
  expect(await adapter.steer!(threadId, "Follow up", consumed)).toBe(true);
  expect(consumed).not.toHaveBeenCalled();
  feed(named(clientId));
  await vi.waitFor(() => expect(consumed.mock.calls).toEqual([[true]]));
  feed(final, done);
  await recorder.until(e => e.type === "turn.completed");
  recorder.stop();
});

it("marks a joined line as unproven when Codex names no reads", async () => {
  const { adapter, feed, recorder } = await ask({ start: reply => [started, reply, progress], steer: id => [{ id, result: { turnId: native.turnId } }] });
  const consumed = vi.fn();
  expect(await adapter.steer!(threadId, "Follow up", consumed)).toBe(true);
  expect(consumed).not.toHaveBeenCalled();
  feed(final, done);
  await recorder.until(e => e.type === "turn.completed");
  expect(consumed.mock.calls).toEqual([[true, undefined, true]]);
  recorder.stop();
});
