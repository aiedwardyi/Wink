import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { helperJobs } from "../server/helper-jobs.ts";
import { createPaneOwners } from "../server/pane-owners.ts";
import { Store } from "../server/store.ts";
import { workerLaunchResponse } from "../server/worker-panes.ts";
import { workerModelEvent } from "./worker-activity.mjs";

it("shares only changes to the owning pane's activity, including the final helper receipt", async () => {
  const store = new Store(() => ({ instanceId: "test", model: "test" }));
  const { id: botId, threadId } = store.createBot({}, { seedMessages: false });
  const panes = createPaneOwners({ store, caller: () => ({ botId, threadId }), room: id => id, resolve: () => ({}) });
  const paneId = randomUUID();
  const pane = { mode: "pane", botId, paneId };
  panes.claim({ ...pane, caller: "test", opening: true });
  const launch = store.appendMessage(threadId, { role: "bot", kind: "launch", text: `Launched Build\nSession: ${paneId}` });
  const changes = [];
  store.onChange(change => {
    if (change.type === "message.patch") changes.push([change.message.id, change.message.workerActivity?.state]);
  });
  const bridge = { url: "http://localhost", token: "host" };
  const send = (activity, token = "host") => workerLaunchResponse(bridge, token, { ...pane, activity }, async () => ({}), panes.claim);
  const session = { spawnedAt: launch.at, workerSession: { run: { engine: "claude" } }, shareActivity: send };
  const at = launch.at + 1;
  await send({ state: "ended", at }, "wrong");
  workerModelEvent(session, { source: "permission_prompt", started: at });
  workerModelEvent(session, { source: "permission_prompt", started: at + 1 });
  workerModelEvent(session, { source: "PreModelRequest", started: at + 2 });
  await send({ state: "waiting", at });
  expect(changes).toEqual([[launch.id, "waiting"], [launch.id, "working"]]);
  const db = new DatabaseSync(":memory:");
  try {
    const owner = { roomId: "room", personId: "host", botId };
    const jobs = helperJobs(db, { member: () => true, owns: () => true }, () => at + 3, panes.activity);
    jobs.reserve(owner, "job", "Home");
    jobs.take(owner, "job", "run");
    jobs.receipt(botId, paneId, "run", "start");
    jobs.disconnected(owner, "job");
    expect(jobs.read(owner)[0].state).toBe("unreachable");
    expect(changes).toHaveLength(2);
    jobs.receipt(botId, paneId, "run", "exit", 1);
    await send({ state: "ended", at: at + 4 });
    expect(changes).toEqual([[launch.id, "waiting"], [launch.id, "working"], [launch.id, "failed"]]);
  } finally {
    db.close();
  }
});

it("puts the first state from the AI's own record on the launch row, once", async () => {
  const store = new Store(() => ({ instanceId: "test", model: "test" }));
  const { id: botId, threadId } = store.createBot({}, { seedMessages: false });
  const panes = createPaneOwners({ store, caller: () => ({ botId, threadId }), room: id => id, resolve: () => ({}) });
  const pane = { mode: "pane", botId, paneId: randomUUID() };
  panes.claim({ ...pane, caller: "test", opening: true });
  const launch = store.appendMessage(threadId, { role: "bot", kind: "launch", text: `Launched Build\nSession: ${pane.paneId}`, workerActivity: { state: "working", at: 1 } });
  const changes = [];
  store.onChange(change => { if (change.type === "message.patch") changes.push(change.message.workerActivity); });
  const send = activity => workerLaunchResponse({ url: "http://localhost", token: "host" }, "host", { ...pane, activity }, async () => ({}), panes.claim);
  await send({ state: "working", at: launch.at + 1, recorded: true });
  await send({ state: "working", at: launch.at + 2, recorded: true });
  await send({ state: "working", at: launch.at + 3 });
  await send({ state: "ended", at: launch.at + 4, recorded: true });
  expect(changes).toEqual([{ state: "working", at: launch.at + 1, recorded: true }, { state: "ended", at: launch.at + 4, recorded: true }]);
});
