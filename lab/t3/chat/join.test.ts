import assert from "node:assert/strict";
import test from "node:test";
import { startBridge } from "./bridge.ts";
import { botId, instance, openChat, threadId } from "./chat.ts";
import { eventFixture } from "./fixture.ts";

const selection = { instanceId: instance.instanceId, model: instance.models.default };
const live = { instances: [instance], selection };

test("the start event and replay keep the dispatch time across a delayed receipt", async t => {
  const fixture = eventFixture();
  const frames: Array<{ kind?: string; createdAt?: string; event?: { type: string; createdAt: string } }> = [];
  const chat = await openChat(fixture.open, "synthetic", frame => frames.push(frame), { live });
  t.after(() => chat.close());
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  fixture.send = async () => {
    t.mock.timers.tick(400);
    return { runId: "delayed", delivery: "started" };
  };
  await chat.send({ threadId, sendId: "one", text: "Check the draft" });
  t.mock.timers.tick(2000);
  chat.replay(frame => frames.push(frame));
  const dispatch = frames.find(frame => frame.kind === "turn.dispatch")?.createdAt;
  assert.ok(dispatch);
  assert.deepEqual(frames.filter(frame => frame.event?.type === "turn.started").map(frame => frame.event?.createdAt), [dispatch, dispatch]);
  assert.equal(chat.snapshot().bots[0].turnStartedAt, Date.parse(dispatch));
});

test("the bridge passes only its authenticated page to both Send and Retry", async t => {
  const pages: (string | undefined)[] = [];
  const bridge = await startBridge(async ({ onEvent }) => ({
    async send(input, page) {
      pages.push(page);
      const runId = "r" + pages.length;
      onEvent({ threadId, messageId: input.messageId, runId, type: "done", text: "answer" });
      return { runId, delivery: "started" };
    },
    async stop() {},
    async close() {},
  }), new Map(), { live });
  t.after(() => bridge.close());
  const { origin, token } = bridge;
  async function post(suffix: string, page: string, body: object) {
    const response = await fetch(origin + "/api/bots/" + botId + "/messages" + suffix, {
      method: "POST", headers: { origin, "x-trial": token, "x-trial-page": page, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 200);
  }
  await post("", "original", { threadId, sendId: "first", text: "read" });
  await post("/first/edit", "retry", { text: "read" });
  assert.deepEqual(pages, ["original", "retry"]);
});

for (const delivery of ["steered", "restarted"] as const) {
  test("keep streamed text once after " + delivery + " and a replacement attempt, including reload", async t => {
    const fixture = eventFixture();
    const states: boolean[] = [];
    const chat = await openChat(fixture.open, "synthetic", frame => {
      if ("kind" in frame && frame.kind === "bot" && "bot" in frame) states.push((frame.bot as { busy: boolean }).busy);
    }, { live });
    t.after(() => chat.close());
    const first = { runId: "fixture-1", attemptId: "a", attemptOrdinal: 1 };
    const next = { runId: "fixture-1", attemptId: "b", attemptOrdinal: 2 };
    const part = "### Workflow\n1. Read the draft.\n2. Verify the";
    await chat.send({ threadId, sendId: "one", text: "Give the workflow" });
    fixture.event(0, "delta", part, first);
    fixture.send = async () => ({ runId: first.runId, delivery });
    await chat.send({ threadId, sendId: "two", text: "Also cover folders" });
    fixture.event(1, "delta", "Use", next);
    assert.ok(states.length && states.every(Boolean), "Replacement must not hide Stop");
    fixture.event(0, "done", "stale", first);
    fixture.event(1, "done", "Use folders.", next);
    const history = chat.snapshot().bots[0].messages;
    const reload = await openChat(eventFixture().open, "synthetic", () => {}, { live: { ...live, history } });
    t.after(() => reload.close());
    const replies = reload.snapshot().bots[0].messages.filter(row => row.role === "bot");
    assert.deepEqual(replies.map(row => row.text), [part, "Use folders."]);
    assert.equal(replies[0].stopped, true);
  });
}
