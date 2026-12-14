import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { withConnected } from "./connected.mjs";
import { bubble, interrupt, settled, stop, submit } from "./proof.ts";
import { bindConsent } from "../live/bind-consent.mjs";
import { connectActivities } from "../live/connect-activities.mjs";
import { activeSnapshot, scopeFor } from "../live/route.mjs";
import { observe } from "../runtime/projection.mjs";

const hash = text => createHash("sha256").update(text).digest("hex");
const names = new Map(["hold", "Check approval.", "Check the outline."].map(text => [hash(text), text]));

function provider(root) {
  return readFileSync(join(root, "fixture.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line))
    .filter(row => ["turn/start", "turn/steer", "turn/interrupt"].includes(row.method))
    .map(({ method, threadId, turnId, requestHash }) => ({ method, threadId, turnId, text: names.get(requestHash) }));
}

function host(root) {
  const db = new DatabaseSync(join(root, "t3/userdata/statev2.sqlite"), { readOnly: true });
  try {
    const rows = sql => db.prepare(sql).all().map(row => ({ ...row }));
    return {
      runs: rows("SELECT run_id, thread_id, ordinal, status FROM orchestration_v2_projection_runs ORDER BY thread_id, ordinal"),
      attempts: rows("SELECT attempt_id, run_id, attempt_ordinal, provider_turn_id, status FROM orchestration_v2_projection_run_attempts"),
      requests: rows("SELECT runtime_request_id, provider_turn_id, kind, status FROM orchestration_v2_projection_runtime_requests ORDER BY created_at"),
    };
  } catch (error) {
    return { error: error.message };
  } finally {
    db.close();
  }
}

test("an in-place steer on the Wink page takes one approval answer and keeps Stop", { timeout: 175000 }, async t => {
  const seen = [];
  const facts = {};
  try {
    await withConnected({
      source: "scripted", audit: event => seen.push(event),
      inspectFixture(root) {
        facts.provider = provider(root);
        facts.host = host(root);
      },
      async drive({ wink }) {
        const card = wink.locator("[data-pending-approval]");
        async function send(text) {
          const [res] = await Promise.all([
            wink.waitForResponse(r => r.url().endsWith("/messages") && r.request().method() === "POST"),
            submit(wink, text),
          ]);
          return (await res.json()).message;
        }
        async function decide(label) {
          const action = wink.waitForResponse(res => res.url().endsWith("/respond"));
          await card.getByRole("button", { name: label, exact: true }).click();
          const res = await action;
          const request = res.request();
          return { status: res.status(), body: await res.text(), url: request.url(),
            type: request.headers()["content-type"], data: request.postData() };
        }
        function replay({ url, type }, data) {
          return wink.evaluate(async ({ url, type, data }) => {
            const res = await fetch(url, { method: "POST", headers: { "content-type": type }, body: data });
            return { status: res.status, body: await res.text() };
          }, { url, type, data });
        }
        async function steer() {
          const partials = await bubble(wink, "bot", "reply").count();
          await send("hold");
          await bubble(wink, "bot", "reply").nth(partials).waitFor();
          await wink.locator(stop).waitFor();
          const message = await send("Check approval.");
          await card.waitFor();
          return { continued: message?.trialContinuesStream === true,
            midTurn: await bubble(wink, "user", "Check approval.").last().getByText("sent mid-turn").count() };
        }

        await send("Check approval.");
        await card.waitFor();
        const earlier = await decide("Deny");
        facts.earlier = { status: earlier.status, body: earlier.body };
        assert.equal(earlier.status, 200);
        await settled(wink, "Declined.");

        facts.steer = await steer();
        const answer = await decide("Allow once");
        facts.answer = { status: answer.status, body: answer.body, data: answer.data };
        if (answer.status === 200) {
          await card.waitFor({ state: "hidden" });
          await settled(wink, "Approved.");
        }
        facts.afterAnswer = { card: await card.count(), busy: await wink.locator(stop).isVisible() };
        facts.replays = {
          earlier: await replay(earlier, earlier.data),
          same: await replay(answer, answer.data),
          opposite: await replay(answer, JSON.stringify({ ...JSON.parse(answer.data), behavior: "deny" })),
        };

        if (answer.status === 200) {
          await steer();
          const denied = await decide("Deny");
          facts.denied = { status: denied.status, body: denied.body };
          await bubble(wink, "bot", "Declined.").nth(1).waitFor();
          await wink.locator(stop).waitFor({ state: "hidden" });
          facts.stopSteer = await steer();
        }
        facts.beforeStop = { card: await card.count(), busy: await wink.locator(stop).isVisible() };
        facts.stop = await interrupt(wink);
        await wink.locator(stop).waitFor({ state: "hidden" });
        facts.afterStop = { card: await card.count(), stale: await replay(answer, answer.data) };
        await send("Check the outline.");
        await settled(wink, "reply Check the outline.");
        facts.approved = await bubble(wink, "bot", "Approved.").count();
        facts.declined = await bubble(wink, "bot", "Declined.").count();
      },
    });
  } catch (error) {
    console.log("facts", JSON.stringify(facts), "events", seen.slice(-22));
    throw error;
  }
  const steers = facts.provider.filter(row => row.method === "turn/steer");

  await t.test("the steer stayed in place on the running provider turn and T3 attempt", () => {
    assert.equal(facts.steer.continued, true);
    assert.ok(steers.length >= 1);
    for (const row of steers) {
      const before = facts.provider[facts.provider.indexOf(row) - 1];
      assert.deepEqual([row.text, before.method, before.text], ["Check approval.", "turn/start", "hold"]);
      assert.ok(row.turnId);
    }
    assert.equal(facts.host.error, undefined);
    assert.ok(facts.host.attempts.length >= 2);
    assert.ok(facts.host.attempts.every(row => row.attempt_ordinal === 1));
    assert.equal(new Set(facts.host.attempts.map(row => row.run_id)).size, facts.host.attempts.length);
  });

  await t.test("one Allow once after the steer reaches the provider", () => {
    assert.equal(facts.answer.status, 200, facts.answer.body);
    assert.match(facts.answer.body, /allowed-once/);
    assert.equal(facts.approved, 1);
  });

  await t.test("one Deny after the steer reaches the provider", () => {
    assert.equal(facts.denied?.status, 200, facts.denied?.body);
    assert.match(facts.denied.body, /rejected/);
    assert.equal(facts.declined, 2);
  });

  await t.test("earlier and answered requests stay invalid", () => {
    for (const reply of [...Object.values(facts.replays), facts.afterStop.stale]) {
      assert.equal(reply.status, 409, reply.body);
    }
    assert.equal(facts.approved, facts.answer.status === 200 ? 1 : 0);
  });

  await t.test("Stop ends the steered run that waits on approval", () => {
    const stopped = facts.provider.filter(row => row.method === "turn/interrupt");
    assert.equal(stopped.length, 1);
    assert.equal(stopped[0].turnId, steers.at(-1).turnId);
    assert.equal(facts.afterStop.card, 0);
    assert.deepEqual([facts.provider.at(-1).method, facts.provider.at(-1).text], ["turn/start", "Check the outline."]);
  });
});

const run = { id: "run-1", threadId: "t3", rootNodeId: "node-1", activeAttemptId: "attempt-1",
  providerInstanceId: "codex", status: "running", userMessageId: "t3-hold" };
const attempt = { id: "attempt-1", runId: "run-1", attemptOrdinal: 1, rootNodeId: "node-1", providerInstanceId: "codex",
  providerTurnId: "turn-1", status: "running", startedModes: { runtimeMode: "approval-required" } };
const item = { threadId: "t3", runId: "run-1", nodeId: "node-1", rootNodeId: "node-1", status: "completed" };
const held = { ...item, type: "user_message", id: "item-hold", messageId: "t3-hold", inputIntent: "turn_start", ordinal: 1 };
const before = { run, attempt, items: [held] };
const after = { run, attempt, items: [held,
  { ...item, type: "user_message", id: "item-steer", messageId: "t3-steer", inputIntent: "steer", ordinal: 2 },
  { ...item, type: "approval_request", id: "item-ask", requestId: "request-1", providerTurnId: "turn-1",
    status: "waiting", requestKind: "command", title: "scripted-check", ordinal: 3 }] };
const accept = () => ({ type: "runtime-request.respond", commandId: randomUUID(), threadId: "t3",
  requestId: "request-1", decision: "accept" });

// Mirrors runtime.mjs dispatch and publish for one in-place steer.
function steered() {
  const sent = [];
  const handed = [];
  let current = before;
  const thread = { id: "t3", winkId: "wink", runs: new Map(), steering: false,
    scope: Object.freeze({ threadId: "wink", projectId: "project", t3ThreadId: "t3" }),
    projection: { read: id => id === run.id ? structuredClone(current) : undefined, async through() {} } };
  const server = { async control(use) {
    const socket = { close() {}, send(data) {
      const { id, payload } = JSON.parse(data);
      sent.push(payload);
      queueMicrotask(() => socket.onmessage({ data: JSON.stringify({
        _tag: "Exit", requestId: id, exit: { _tag: "Success", value: { sequence: 9 } } }) }));
    } };
    const result = use(socket);
    socket.onopen();
    return result;
  } };
  const consent = bindConsent(thread, server, undefined, () => {});
  const activities = connectActivities({ command(payload, scope) {
    handed.push(scope);
    return consent.approve(payload, scope);
  } });
  const activity = state => Object.freeze({ ...scopeFor(thread, state), turnId: "wink-hold", botId: "bot",
    requesterId: "desk", provider: "codex", providerInstanceId: "codex" });
  function publish(state) {
    observe(state, thread.projection.read(run.id));
    const active = activeSnapshot(state, thread.projection.read(run.id));
    consent.observe(state, active);
    activities.observe(active, activity(state), () => {});
  }
  const hold = { threadId: "t3", runId: run.id, delivery: "started", messageId: "t3-hold", winkId: "wink-hold",
    instanceId: "codex", requesterId: "desk" };
  thread.runs.set(run.id, hold);
  publish(hold);
  const steer = { threadId: "t3", runId: run.id, delivery: "steered", messageId: "t3-steer", winkId: "wink-steer",
    attemptId: hold.attemptId, ordinal: hold.ordinal, instanceId: "codex", requesterId: "desk" };
  thread.runs.set(run.id, steer);
  current = after;
  publish(steer);
  return { sent, handed, consent, activities, stale: activity(hold), fresh: activity(steer) };
}

test("doubles: after the runtime's in-place steer order the post-steer scope can answer", async () => {
  const trial = steered();
  assert.equal(await trial.consent.approve(accept(), trial.fresh), 9);
  assert.equal(trial.sent.length, 1);
});

test("doubles: Wink hands the post-steer scope to the approval command", async () => {
  const trial = steered();
  await trial.activities.respond("desk", { requestId: "request-1", behavior: "allow" });
  assert.equal(trial.stale.attemptId, trial.fresh.attemptId);
  assert.deepEqual(trial.handed, [trial.fresh]);
});

test("doubles: without finishing the steered attempt only the post-steer scope reaches dispatch", async () => {
  const trial = steered();
  await assert.rejects(trial.consent.approve(accept(), trial.stale), /T3 approval unavailable/);
  assert.deepEqual(trial.sent, []);
  assert.equal(await trial.consent.approve(accept(), trial.fresh), 9);
  assert.deepEqual(trial.sent.map(({ type, threadId, requestId, decision }) => [type, threadId, requestId, decision]),
    [["runtime-request.respond", "t3", "request-1", "accept"]]);
});
