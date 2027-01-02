import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { helperJobs } from "../server/helper-jobs.ts";
import { messageDatabase } from "../server/message-db.ts";
import { createPaneOwners } from "../server/pane-owners.ts";
import { Store } from "../server/store.ts";
import { workerLaunchResponse } from "../server/worker-panes.ts";
import { workerModelEvent } from "./worker-activity.mjs";

/** A chat whose panes' rows report each change as [name, state, open]. */
function chat(deps = {}) {
  const store = new Store(() => ({ instanceId: "test", model: "test" }));
  const { id: botId, threadId } = store.createBot({}, { seedMessages: false });
  const panes = createPaneOwners({ store, caller: () => ({ botId, threadId }), room: id => id, resolve: () => ({}),
    launchedHere: id => row => id === threadId && !row.text.startsWith("Launched Away"), ...deps });
  const changes = [];
  store.onChange(change => {
    if (change.type !== "message.patch") return;
    const { text, workerActivity } = change.message;
    changes.push([/^Launched (\w+)/.exec(text)[1], workerActivity.state, workerActivity.open]);
  });
  const post = input => workerLaunchResponse({ url: "http://localhost", token: "host" }, "host", input, async () => ({}), panes.claim, panes.started);
  return {
    changes,
    launch(name, fields) {
      const paneId = randomUUID();
      panes.claim({ mode: "pane", botId, paneId, caller: "test", opening: true });
      store.appendMessage(threadId, { role: "bot", kind: "launch", text: `Launched ${name}\nSession: ${paneId}`, ...fields });
      return { paneId, send: activity => post({ mode: "pane", botId, paneId, activity }) };
    },
    stalled: (paneId, name) => store.appendMessage(threadId, { role: "bot", kind: "note", workerSessionId: paneId, text: `[pane ${paneId.slice(0, 8)}] [${name}] STALLED: no screen change for 2 min and no report.` }),
    recovered(recoveredFrom, caller) {
      const paneId = randomUUID();
      panes.claim({ mode: "pane", botId, paneId, recoveredFrom, caller, opening: true });
      return paneId;
    },
    started: (...open) => post({ mode: "panes", at: Date.now() + 1, open }),
  };
}

it("ends the row of a pane that closes after its turn had ended, once and for good", async () => {
  const { changes, launch } = chat();
  const at = Date.now();
  const { send } = launch("Build", { workerActivity: { state: "working", at, open: true } });
  await send({ state: "ended", at: at + 1 });
  await send({ state: "ended", at: at + 2, open: false });
  await send({ state: "ended", at: at + 3, open: false });
  await send({ state: "working", at: at + 4 });
  expect(changes).toEqual([["Build", "ended", true], ["Build", "ended", false]]);
});

it("puts a pane that a restart opened again in the chat, but not one that a line opened", async () => {
  const opened = [];
  const { launch, recovered, started } = chat({ launched: async (_bot, _thread, pane) => { opened.push(pane); } });
  const [back, sent, lost] = [recovered(launch("Back").paneId), recovered(launch("Sent").paneId, "test"), recovered(launch("Lost").paneId)];
  await started(back, sent);
  await started(back, sent, lost);
  expect(opened).toEqual([back]);
});

it("ends the rows of old panes on the first start and leaves the running and the other PC's alone", async () => {
  messageDatabase().exec("DROP TABLE IF EXISTS unmarked_chats");
  const { changes, launch, stalled, started } = chat();
  for (let i = 1; i <= 12; i++) stalled(launch(`Old${i}`).paneId, `Old${i}`);
  launch("Away");
  const live = launch("Live");
  await started(live.paneId);
  expect(changes).toEqual([...Array.from({ length: 12 }, (_, i) => [`Old${i + 1}`, "ended", false]), ["Live", "working", true]]);
  changes.length = 0;
  await started(live.paneId);
  expect(changes).toEqual([]);
  await started();
  expect(changes).toEqual([["Live", "ended", false]]);
});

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
