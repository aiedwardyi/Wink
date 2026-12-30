import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";

import { listedRuns, shownWorkers, WORKER_STATUS_LIMIT, workerProjection, workerRuns } from "../src/lib/worker-runs.ts";
import { Store } from "./store.ts";
import { workerPermissions } from "./worker-permissions.ts";

it("a failed pane left open keeps its result after other helpers fill history", () => {
  const store = new Store(() => ({ instanceId: "fixture", model: "m" }));
  const { threadId } = store.createBot();
  const session = randomUUID();
  const live = new Set([session]);
  store.appendMessage(threadId, { role: "bot", kind: "launch", at: 1, text: `Launched Review\nLabel: Review | Astra | high\nSession: ${session}`,
    workerActivity: { state: "ended", at: 3, open: true } });
  const report = (pane: string, status: string, at: number) => store.appendMessage(threadId, {
    role: "bot", kind: "note", at, workerSessionId: pane, text: `[pane ${pane.slice(0, 8)}] from Ada (ada): ${status} Review branch=x sha=y dirty=no`,
  });
  report(session, "FAIL", 2);
  for (let i = 0; i < 200; i++) {
    const pane = randomUUID();
    const at = 10 + i * 3;
    store.appendMessage(threadId, { role: "bot", kind: "launch", at, text: `Launched Review\nLabel: Review | Astra | high\nSession: ${pane}`,
      workerActivity: { state: "ended", at: at + 2, open: false } });
    report(pane, "DONE", at + 1);
  }
  const rows = store.activePath(threadId);
  const states = (runs: ReturnType<typeof workerRuns>) => listedRuns(shownWorkers(runs, live), live).map(row => row.state);
  expect(states(workerRuns(rows))).toEqual(["failed"]);
  expect(states(workerRuns(rows.slice(-200), workerPermissions(threadId, store.activeLeaf(threadId))))).toEqual(["failed"]);
});

it.each(["direct", "with an open request"])("keeps an open pane's result through the cut of a page: %s", (kind) => {
  const store = new Store(() => ({ instanceId: "fixture", model: "m" }));
  const { threadId } = store.createBot();
  const session = randomUUID();
  const live = new Set([session]);
  const launch = (pane: string, at: number, open: boolean) => store.appendMessage(threadId, { role: "bot", kind: "launch", at,
    text: `Launched Review\nLabel: Review | Astra | high\nSession: ${pane}`, workerActivity: { state: "ended", at: at + 2, open } });
  const note = (pane: string, text: string, at: number, extra = {}) => store.appendMessage(threadId, { role: "bot", kind: "note", at, workerSessionId: pane, text: `[pane ${pane.slice(0, 8)}] ${text}`, ...extra });
  launch(session, 1, true);
  note(session, "from Ada (ada): FAIL Review branch=x sha=y dirty=no", 2);
  if (kind !== "direct") note(randomUUID(), "waiting for permission: Bash", 3, { workerPermission: "open" });
  for (let i = 0; i <= WORKER_STATUS_LIMIT; i++) {
    const pane = randomUUID();
    launch(pane, 10 + i * 3, false);
    note(pane, "from Ada (ada): DONE Review branch=x sha=y dirty=no", 11 + i * 3);
  }
  const rows = store.activePath(threadId);
  for (const older of [workerProjection(rows), workerPermissions(threadId, store.activeLeaf(threadId))]) {
    expect(older.filter(row => row.kind === "note" && row.workerSessionId === session)).toHaveLength(1);
    const runs = listedRuns(shownWorkers(workerRuns(rows.slice(-50), older), live), live);
    expect(runs.filter(({ run }) => run.sessionId === session).map(row => row.state)).toEqual(["failed"]);
  }
});

it("lets a new start win over the open pane's old result", () => {
  const store = new Store(() => ({ instanceId: "fixture", model: "m" }));
  const { threadId } = store.createBot();
  const session = randomUUID();
  const append = (pane: string, status: string, at: number, open = false) => {
    store.appendMessage(threadId, { role: "bot", kind: "launch", at, text: `Launched Review\nLabel: Review | Astra | high\nSession: ${pane}`, workerActivity: { state: "working", at, open } });
    store.appendMessage(threadId, { role: "bot", kind: "note", at: at + 1, workerSessionId: pane, text: `[pane ${pane.slice(0, 8)}] from Ada (ada): ${status} Review branch=x sha=y dirty=no` });
  };
  append(session, "FAIL", 1, true);
  store.appendMessage(threadId, { role: "bot", kind: "launch", at: 3, text: `Resumed Review | Astra | high\nSession: ${session}` });
  for (let i = 0; i < WORKER_STATUS_LIMIT; i++) append(randomUUID(), "DONE", 10 + i * 3);
  expect(workerPermissions(threadId, store.activeLeaf(threadId)).filter(row => row.kind === "note" && row.workerSessionId === session)).toEqual([]);
});
