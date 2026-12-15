import test from "node:test";
import assert from "node:assert/strict";
import { stopForChat } from "./control.mjs";
import { threadProjection } from "./projection.mjs";

function setup() {
  const projection = threadProjection("native");
  const active = { threadId: "a", runId: "one", messageId: "draft" };
  const next = { threadId: "a", runId: "two", messageId: "later" };
  const runs = new Map([
    ["one", { delivery: "started", winkId: "draft", messageId: "m1" }],
    ["two", { delivery: "queued", winkId: "later", messageId: "m2" }],
  ]);
  const thread = { id: "native", winkId: "a", runs, projection };
  const calls = [];
  const update = (sequence, status, extra = {}) => projection.update([{
    kind: "event", sequence, event: { threadId: "native", type: "run.updated",
      payload: { threadId: "native", id: "two", userMessageId: "m2", status, ...extra } },
  }]);
  update(1, "queued");
  const stop = (step, target = active, pending = [next]) =>
    stopForChat(thread, target, pending, async (tid, id, type) => {
      calls.push([tid, id, type]);
      return step(type);
    });
  return { active, next, runs, calls, update, stop };
}

test("waits for both projections and returns one draft for duplicate candidate IDs", async () => {
  const { update, calls, stop, active, next } = setup();
  const result = await stop(type => {
    if (type === "run.interrupt") {
      setImmediate(() => update(2, "queued", { queueHeld: true }));
      return 2;
    }
    setImmediate(() => update(3, "cancelled"));
    return 3;
  }, active, [next, next]);
  assert.deepEqual(calls, [["native", "one", "run.interrupt"], ["native", "two", "queued-run.cancel"]]);
  assert.deepEqual(result, ["later"]);
});

test("promotion can cancel the queued row, but a refused cancellation is never a draft", async () => {
  const { update, calls, stop } = setup();
  assert.deepEqual(await stop(type => {
    if (type === "run.interrupt") {
      update(2, "queued", { queueHeld: true });
      return 2;
    }
    update(3, "cancelled");
    throw new Error("already promoted to steer");
  }), []);
  assert.equal(calls.length, 2);
});

test("a racing pickup, unheld queue, foreign row or replaced message cannot be cancelled", async () => {
  for (const value of [{ status: "running" }, { queueHeld: false }, { threadId: "other" }, { userMessageId: "new" }]) {
    const { update, calls, stop } = setup();
    assert.deepEqual(await stop(() => {
      update(2, "queued", { queueHeld: true, ...value });
      return 2;
    }), []);
    assert.equal(calls.length, 1);
  }
});

test("the command receipt alone cannot restore a draft, even if a different line was cancelled", async () => {
  for (const value of [{ status: "running" }, { threadId: "other" }, { userMessageId: "new" }]) {
    const { update, stop } = setup();
    assert.deepEqual(await stop(type => {
      if (type === "run.interrupt") {
        update(2, "queued", { queueHeld: true });
        return 2;
      }
      update(3, "cancelled", value);
      return 3;
    }), []);
  }
});

test("a stale queue-only cancel never turns into interrupt of a newly active run", async () => {
  for (const pickedUp of [true, false]) {
    const { next, runs, calls, stop, update } = setup();
    if (pickedUp) update(2, "running");
    else runs.get("two").delivery = "restarted";
    await assert.rejects(stop(() => 1, { ...next, cancelOnly: true }));
    assert.deepEqual(calls, []);
  }
});

test("rejects the wrong Wink thread and a stale owner before dispatch", async () => {
  const { active, calls, stop } = setup();
  for (const mismatch of [{ threadId: "b" }, { messageId: "old" }]) {
    await assert.rejects(stop(() => 1, { ...active, ...mismatch }, []));
  }
  assert.deepEqual(calls, []);
});
