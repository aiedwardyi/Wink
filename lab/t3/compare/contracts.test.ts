import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { instance, openChat, threadId } from "../chat/chat.ts";
import { eventFixture } from "../chat/fixture.ts";
import { openT3 } from "../runtime.mjs";

test("first Wink send reaches the scripted Codex provider with the selected model", async (t) => {
  const root = await mkdtemp(resolve(".omb-scratch/T3-COMPARE-1214-first-"));
  const chat = await openChat(openT3, root, () => {});
  t.after(() => chat.close());
  await chat.send({ threadId, sendId: "first", text: "trial" });
  const end = Date.now() + 12000;
  const bot = () => chat.snapshot().bots[0]!;
  while (bot().busy && Date.now() < end) await delay(20);
  assert.deepEqual(bot().messages.map(m => m.text), ["trial", "reply trial"]);
  assert.deepEqual(instance.models.options.map(m => [m.id, m.label]), [
    ["gpt-5.4", "gpt-5.4"], ["gpt-5.5", "gpt-5.5"],
  ]);
  assert.throws(() => chat.patch({ modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" } }));
  const lines = await readFile(join(root, "fixture.ndjson"), "utf8");
  const starts = lines.trim().split("\n").map(line => JSON.parse(line)).filter(row => row.method === "turn/start");
  assert.deepEqual(starts.map(row => row.model), [bot().modelSelection.model]);
  assert.equal(starts[0].model, "gpt-5.4");
  assert.equal(starts[0].effort, "medium");
});

async function manual() {
  const fixture = eventFixture();
  const chat = await openChat(fixture.open, "", () => {});
  const send = (id: string) => chat.send({ threadId, sendId: id, text: id });
  const bot = () => chat.snapshot().bots[0]!;
  const stream = () => {
    let partial = "";
    chat.replay((frame: { event?: { delta?: string } }) => { partial += frame.event?.delta ?? ""; });
    return partial;
  };
  const runId = "fixture-1";
  await send("first");
  fixture.event(0, "delta", "pending", { attemptId: "a", attemptOrdinal: 1 });
  fixture.send = async () => ({ runId, delivery: "steered" });
  return { fixture, chat, bot, stream, send, runId };
}

test("simulated steered restart resets once and ignores delayed older text and completion", async () => {
  const { chat, fixture, bot, stream, send, runId } = await manual();
  await send("second");
  const current = { runId, attemptId: "b", attemptOrdinal: 2 };
  fixture.event(1, "delta", "new", current);
  assert.equal(stream(), "new");
  fixture.event(0, "done", "late", { attemptId: "a", attemptOrdinal: 1 });
  fixture.event(1, "delta", "late", { runId, attemptId: "a", attemptOrdinal: 1 });
  fixture.event(1, "done", "late", { runId, attemptId: "a", attemptOrdinal: 1 });
  assert.equal(bot().busy, true);
  fixture.event(1, "delta", " text", current);
  assert.equal(stream(), "new text");
  fixture.event(1, "done", "new text", current);
  const history = bot().messages;
  assert.deepEqual(history.map(row => row.text), ["first", "second", "pending", "new text"]);
  assert.equal(history[2]?.stopped, true);
  assert.ok(!history[3]?.stopped);
  await chat.close();
});

test("an unconfirmed steer stays visible as text and Stop never resends it", async () => {
  const { chat, fixture, bot, send, runId } = await manual();
  await send("second");
  const row = () => bot().messages.find(m => m.id === "second");
  assert.equal(row()?.text, "second");
  assert.ok(!row()?.steered, "the send receipt cannot confirm a steer");
  const stopped = await chat.stop("second", {});
  assert.deepEqual(stopped.returned, []);
  assert.ok(!row()?.steered);
  assert.equal(fixture.calls.length, 2);
  assert.equal(fixture.stops[0]?.runId, runId);
  await chat.close();
});

test("simulated in-place steer retains its partial", async () => {
  const { chat, fixture, stream, send, runId } = await manual();
  await send("second");
  fixture.event(1, "delta", " more", { runId, attemptId: "a", attemptOrdinal: 1 });
  assert.equal(stream(), "pending more");
  await chat.close();
});

for (const outcome of ["interrupted", "accepted", "rejected"] as const) {
  test("simulated " + outcome + " Stop with a terminal before its receipt", async () => {
    const { chat, fixture, bot, send } = await manual();
    fixture.stop = async () => {
      fixture.event(0, outcome === "interrupted" ? "interrupted" : "done", "race");
      if (outcome === "rejected") throw new Error("finished");
    };
    const request = chat.stop("first", {});
    if (outcome === "rejected") await assert.rejects(request, /finished/);
    else await request;
    assert.equal(bot().busy, false);
    const last = bot().messages.at(-1)!;
    assert.equal(last.text, outcome === "rejected" ? "race" : "pending");
    assert.equal(Boolean(last.stopped), outcome !== "rejected");
    fixture.send = async () => ({ runId: "fixture-2", delivery: "started" });
    await send("fresh");
    fixture.event(0, "done", "delayed");
    assert.equal(bot().busy, true);
    assert.equal(bot().messages.at(-1)?.text, "fresh");
    await chat.close();
  });
}
