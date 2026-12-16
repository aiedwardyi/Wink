import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { RuntimeEvent } from "../../../server/contracts.ts";
import type { InstanceInfo, Message, ModelSelection } from "../../../src/state/store-types.ts";
import { botId, openChat, Refusal, threadId, type OpenT3 } from "./chat.ts";
import { eventFixture } from "./fixture.ts";

const primary: InstanceInfo = {
  instanceId: "codex-local", driverKind: "codex", displayName: "Local Codex",
  snapshot: { state: "available", authenticated: true },
  models: { default: "gpt-5.4", options: [
    { id: "gpt-5.4", label: "GPT-5.4" }, { id: "gpt-5.4-mini", label: "GPT-5.4 mini" },
  ] },
  capabilities: { queueing: true, effortLevels: ["low", "medium", "high"] },
};
const selection: ModelSelection = { instanceId: primary.instanceId, model: "gpt-5.4-mini", effort: "high" };
const secondary: InstanceInfo = {
  instanceId: "lab-acp", driverKind: "acp", displayName: "Lab ACP",
  snapshot: { state: "available" },
  models: { default: "local/model", options: [{ id: "local/model", label: "Local model" }] },
};
const other = { instanceId: secondary.instanceId, model: secondary.models.default };
const line = (sendId: string) => ({ threadId, sendId, text: sendId });

async function setup(t: TestContext, history: Message[] = []) {
  const fixture = eventFixture();
  const updates: Message[][] = [];
  const events: RuntimeEvent[] = [];
  const live = { instances: [secondary, primary], selection, history, onMessages: (rows: Message[]) => updates.push(rows) };
  const chat = await openChat(fixture.open, "synthetic", (frame: { event?: RuntimeEvent }) => {
    if (frame.event) events.push(frame.event);
  }, { live });
  t.after(() => chat.close());
  const bot = () => chat.snapshot().bots[0];
  const choose = (modelSelection: ModelSelection) => chat.patch({ modelSelection }).bot;
  return { chat, fixture, bot, choose, updates, events };
}

test("live sends use the selected instance, model and effort", async (t) => {
  const fixture = eventFixture();
  const live = { instances: [primary], selection };
  const chat = await openChat(fixture.open, "synthetic", () => {}, { live });
  t.after(() => chat.close());
  await chat.send(line("first"));
  assert.deepEqual(fixture.calls, [{
    threadId, messageId: "first", text: "first", mode: "queue",
    engine: primary.instanceId, model: selection.model, effort: selection.effort,
  }]);
});

test("an unknown live selection cannot open the scripted default", async () => {
  const fixture = eventFixture();
  const live = { instances: [primary], selection: { instanceId: "codex", model: "gpt-5.4" } };
  await assert.rejects(openChat(fixture.open, "synthetic", () => {}, { live }), Refusal);
  assert.equal(fixture.root, "");
});

test("the scripted ACP profile stays effort-free without live options", async t => {
  const fixture = eventFixture();
  const chat = await openChat(fixture.open, "synthetic", () => {}, { engine: "acp" });
  t.after(() => chat.close());
  assert.deepEqual(chat.profiles, [chat.profile]);
  assert.throws(() => chat.patch({ modelSelection: { instanceId: "acp", model: "scripted", effort: "low" } }), Refusal);
  await chat.send(line("control"));
  assert.deepEqual(fixture.calls, [{
    threadId, messageId: "control", text: "control", mode: "queue", engine: "acp", model: "scripted",
  }]);
});

test("only available models and advertised effort levels can be selected", async t => {
  const { chat, choose, bot, fixture } = await setup(t);
  assert.deepEqual(chat.profiles, [secondary, primary]);
  assert.deepEqual(chat.profile, primary);
  assert.equal(bot().id, botId);
  assert.equal(bot().threadId, threadId);
  for (const choice of [
    { ...selection, effort: "max" }, { ...selection, mode: "automatic" }, { ...selection, model: "gpt-5.5" },
    { ...other, effort: "high" }, { ...selection, instanceId: secondary.instanceId }, { ...selection, fallback: true },
  ]) assert.throws(() => chat.patch({ modelSelection: choice }), Refusal);
  assert.deepEqual(bot().modelSelection, selection);
  const unavailable = { ...primary, snapshot: { state: "unavailable" as const } };
  for (const instances of [[], [unavailable], [primary, primary], [{ ...primary, snapshot: {
    state: "available" as const, authenticated: false,
  } }]]) {
    await assert.rejects(openChat(fixture.open, "invalid", () => {}, { live: { instances, selection } }), Refusal);
  }
  assert.equal(fixture.root, "synthetic");
  choose(other);
  assert.deepEqual(chat.profile, secondary);
  await chat.send(line("second"));
  assert.deepEqual(fixture.calls[0], {
    threadId, messageId: "second", text: "second", engine: other.instanceId, model: other.model, mode: "queue",
  });
});

test("a queued turn keeps its provider while the picker moves again", async t => {
  const { chat, fixture, bot, choose, events } = await setup(t);
  await chat.send(line("one"));
  assert.deepEqual(choose(other).pendingModelSelection, other);
  assert.deepEqual(bot().modelSelection, selection);
  await assert.rejects(chat.send(line("wrong-steer")), Refusal);
  fixture.send = async () => ({ runId: "fixture-2", delivery: "queued" });
  await chat.send({ ...line("two"), deliver: "after" });
  const next: ModelSelection = { ...selection, model: "gpt-5.4", effort: "low" };
  choose(next);
  fixture.event(0, "done", "first");
  fixture.event(1, "waiting");
  assert.equal(bot().activity, "waiting-on-you");
  assert.deepEqual(bot().modelSelection, other);
  assert.deepEqual(bot().pendingModelSelection, next);
  fixture.event(1, "delta", "new");
  fixture.event(0, "done", "stale");
  assert.equal(events.at(-1)?.provider, secondary.driverKind);
  assert.equal(events.at(-1)?.providerInstanceId, other.instanceId);
  assert.partialDeepStrictEqual(bot().messages.at(-1), { trialSelection: other });
  fixture.event(1, "done", "new result");
  assert.deepEqual(bot().messages.map(row => row.text), ["one", "first", "two", "new result"]);
  assert.deepEqual(bot().modelSelection, next);
  assert.equal(bot().pendingModelSelection, null);
  assert.deepEqual(fixture.calls.map(call => [call.engine, call.mode]), [[selection.instanceId, "queue"], [other.instanceId, "queue"]]);
});

test("Stop saves the partial and Retry checks effort as well as model", async t => {
  const { chat, fixture, bot, choose } = await setup(t);
  await chat.send(line("original"));
  fixture.event(0, "delta", "partial");
  const next: ModelSelection = { ...selection, effort: "low" };
  choose(next);
  await assert.rejects(chat.send(line("steer")), Refusal);
  await chat.stop("original", {});
  fixture.event(0, "done", "late");
  assert.equal(bot().messages.at(-1)?.stopped, true);
  assert.equal(bot().messages.at(-1)?.text, "partial");
  assert.throws(() => chat.retry("original", { text: "original", expectedSelection: selection }), { status: 409 });
  await chat.retry("original", { text: "original", expectedSelection: { ...next, mode: "pinned" } });
  assert.equal(fixture.calls.length, 2);
  assert.notEqual(fixture.calls[1].messageId, "original");
  assert.equal(fixture.calls[1].effort, "low");
  assert.equal(bot().messages.at(-1)?.parentId, null);
});

test("lost acknowledgements cannot retarget effort and an explicit replay settles only once", async t => {
  const { chat, fixture, bot, choose } = await setup(t);
  fixture.send = async () => {
    fixture.event(0, "delta", "early");
    throw new Error("lost receipt");
  };
  await assert.rejects(chat.send(line("lost")), /lost receipt/);
  fixture.event(0, "done", "wrong run", { runId: "unrelated" });
  fixture.event(0, "done", "once");
  choose({ ...selection, effort: "medium" });
  await assert.rejects(chat.send(line("lost")), { status: 409 });
  assert.equal(fixture.calls.length, 1);
  assert.equal(bot().messages.length, 0);
  choose(selection);
  fixture.send = async () => ({ runId: "fixture-1", delivery: "started" });
  await chat.send(line("lost"));
  await chat.send(line("lost"));
  assert.equal(fixture.calls.length, 2);
  assert.deepEqual(fixture.calls[1], fixture.calls[0]);
  assert.deepEqual(bot().messages.map(row => row.text), ["lost", "once"]);
});

test("a confirmed steer persists once and a newer attempt rejects stale text and completion", async t => {
  const { chat, fixture, bot, updates } = await setup(t);
  const old = { runId: "fixture-1", attemptId: "a", attemptOrdinal: 1 };
  const current = { ...old, attemptId: "b", attemptOrdinal: 2 };
  const partial = () => {
    let text = "";
    chat.replay((frame: { event?: { delta?: string } }) => { text += frame.event?.delta ?? ""; });
    return text;
  };
  await chat.send(line("first"));
  fixture.event(0, "delta", "one", old);
  fixture.event(0, "steer-confirmed", "", old);
  assert.equal(bot().messages[0].steered, undefined);
  fixture.send = async () => ({ runId: old.runId, delivery: "steered" });
  await chat.send(line("correct"));
  fixture.event(1, "steer-confirmed", "", old);
  fixture.event(1, "steer-confirmed", "", old);
  fixture.event(1, "delta", " two", old);
  assert.equal(partial(), "one two");
  assert.equal(updates.length, 3);
  assert.equal(updates[1].at(-1)?.steered, undefined);
  assert.equal(updates[2].at(-1)?.steered, true);
  await chat.send(line("restart"));
  fixture.event(2, "delta", "new", current);
  fixture.event(2, "delta", "out of order", { ...current, attemptOrdinal: 1 });
  fixture.event(2, "done", "old", old);
  fixture.event(1, "done", "late", current);
  fixture.event(2, "steer-confirmed", "", old);
  assert.equal(partial(), "new");
  assert.equal(bot().messages.at(-1)?.steered, undefined);
  fixture.event(2, "done", "new answer", current);
  assert.equal(bot().busy, false);
  assert.equal(updates.at(-1)?.at(-1)?.text, "new answer");
});

test("restored history supports Retry without reusing a historical send ID", async t => {
  const history: Message[] = [
    { id: "saved", sendId: "original", role: "user", kind: "text", text: "before", at: 1, parentId: null },
    { id: "reply", role: "bot", kind: "text", text: "answer", at: 2, parentId: "saved" },
  ];
  const { chat, bot, updates } = await setup(t, history);
  assert.equal(bot().activeLeafId, "reply");
  await assert.rejects(chat.send(line("original")), { status: 409 });
  await chat.retry("saved", { text: "before" });
  assert.equal(history.length, 2);
  assert.equal(updates[0].length, 3);
  updates[0][0].text = "changed";
  assert.equal(bot().messages[0].text, "before");
  assert.equal(bot().messages.at(-1)?.parentId, null);
});

test("only the bridge can pass a requester to the injected runtime", async t => {
  const seen: (string | undefined)[] = [];
  const open: OpenT3 = async () => ({
    async send(_input, requester) { seen.push(requester); return { runId: "r", delivery: "started" }; },
    async stop(_target, requester) { seen.push(requester); },
    async close() {},
  });
  const chat = await openChat(open, "synthetic", () => {}, { live: { instances: [primary], selection } });
  t.after(() => chat.close());
  await assert.rejects(chat.send({ ...line("bad"), requester: "spoof" }), Refusal);
  await chat.send(line("one"), "first-page");
  await chat.stop("one", {}, false, "second-page");
  assert.deepEqual(seen, ["first-page", "second-page"]);
});

test("editing a saved prompt sends the new text from the same parent and keeps the original", async t => {
  const fixture = eventFixture();
  const history: Message[] = [
    { id: "first", parentId: null, role: "user", kind: "text", text: "Monday", at: 1 },
    { id: "second", parentId: "first", role: "user", kind: "text", text: "Tuesday", at: 2 },
  ];
  const chat = await openChat(fixture.open, "synthetic", () => {}, {
    live: { instances: [primary], selection, history }, editPrompts: true,
  });
  t.after(() => chat.close());
  await chat.retry("first", { text: "Friday" });
  const rows = chat.snapshot().bots[0].messages;
  assert.equal(rows[0].text, "Monday");
  assert.equal(rows.at(-1)?.parentId, null);
  assert.equal(fixture.calls[0].text, "Friday");
  assert.throws(() => chat.retry("second", { text: "Another day" }), { status: 409 });
});
