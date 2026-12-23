import { expect, test } from "vitest";
import type { Message } from "@/state/store";
import { listedRuns, rosterChip, shownWorkers, workerRuns } from "./worker-runs";
import { activeWorker, watchWorker, type WorkerActivity } from "./worker-state";

test("an open pane with no matched run is working", () => {
  const [pane] = listedRuns([], new Set(["aaaaaaaa-main"]));
  expect(pane).toMatchObject({ state: "working", run: { state: "working" } });
});

const sessionId = "aaaaaaaa-main";
const launch: Message = { id: "launch", role: "bot", kind: "launch", at: 1, text: "Launched Build | Astra\nSession: " + sessionId };
const open: Message = { id: "open", role: "bot", kind: "note", at: 3, workerSessionId: sessionId, workerPermission: "open", text: "[pane aaaaaaaa] [Build | Astra] PERMISSION: Review" };
const close: Message = { ...open, id: "close", at: 4, workerPermission: "closed" };
const view = (messages: Message[], state: WorkerActivity["state"], at = 2) => {
  const chip = rosterChip(workerRuns(messages), [{ sessionId, workerActivity: { state, at } }]);
  return listedRuns(chip.runs, chip.livePanes, chip.paneLabels, chip.endedPanes, chip.activities)[0]!.state;
};

test("a launch is working before the first engine event", () => {
  expect(workerRuns([launch])[0]?.state).toBe("working");
  expect(view([launch], "working")).toBe("working");
});

test("an unanswered request takes precedence until closed", () => {
  expect(view([launch, open], "working")).toBe("waiting");
  expect(view([launch, open, close], "working", 5)).toBe("working");
});

test("a Claude notification carries the wait independently of its plain note", () => {
  const note: Message = { id: "plain", at: 3, role: "bot", kind: "note", text: "[pane aaaaaaaa] WAITING: this worker is stuck on an on-screen prompt" };
  expect(view([launch, note], "waiting", 2)).toBe("waiting");
  expect(view([launch, note], "working", 4)).toBe("working");
});

test("a helper wait resumes after approval and ends with the helper result", () => {
  expect(view([launch], "helpers")).toBe("helpers");
  expect(view([launch, open], "helpers")).toBe("waiting");
  expect(view([launch, open, close], "helpers", 5)).toBe("helpers");
  expect(view([launch, open, close], "working", 6)).toBe("working");
});

test.each([["DONE", "done"], ["FAIL", "failed"], ["BLOCKED", "blocked"]])("%s stays inactive until a real follow-up", (status, expected) => {
  const report: Message = { id: "result", at: 6, role: "bot", kind: "note", workerSessionId: sessionId, text: `[pane aaaaaaaa] ${status} Build branch=x sha=y dirty=no` };
  const state = view([launch, report], "working", 7);
  expect(state).toBe(expected);
  expect(activeWorker(state)).toBe(false);
  expect(view([launch, open, report], "helpers", 7)).toBe(expected);
  expect(view([launch, report, { ...open, at: 7 }], "working", 8)).toBe("waiting");
  expect(view([launch, report, { ...launch, id: "next", text: launch.text!.replace("Launched", "Resumed"), at: 8 }], "working", 9)).toBe("working");
});

test("a live pane without a launch counts as active", () => {
  expect(view([], "working")).toBe("working");
  expect(activeWorker("working")).toBe(true);
  expect(view([], "helpers")).toBe("helpers");
  expect(view([], "ended")).toBe("ended");
});

test("a finished command stays ended while its shell is open", () => {
  const note: Message = { id: "end", at: 3, role: "bot", kind: "note", text: "[pane aaaaaaaa] FINISHED: command ended without a report." };
  expect(view([launch], "ended")).toBe("ended");
  expect(view([launch, note], "working")).toBe("ended");
  expect(view([launch, note, { ...launch, id: "again", at: 4, text: launch.text!.replace("Launched", "Resumed") }], "ended", 3)).toBe("working");
});

test("a resumed job ignores the previous turn's unresolved helper call", () => {
  const next = { ...launch, id: "next", at: 5, text: launch.text!.replace("Launched", "Resumed") };
  expect(view([launch, next], "helpers", 4)).toBe("working");
  expect(view([launch, next], "helpers", 6)).toBe("helpers");
});

const reported = (status = "DONE", at = 6): Message => ({ id: "result", at, role: "bot", kind: "note", workerSessionId: sessionId, text: `[pane aaaaaaaa] ${status} Build branch=x sha=y dirty=no` });
/** The list as a terminal read shows it, with a state from the AI's own session record. */
const recorded = (messages: Message[], state: WorkerActivity["state"], at: number) => {
  const chip = rosterChip(workerRuns(messages), [{ sessionId, workerRecorded: true, workerActivity: { state, at } }]);
  return listedRuns(chip.runs, chip.livePanes, chip.paneLabels, chip.endedPanes, chip.activities)[0]!.state;
};
const row = (state: WorkerActivity["state"], at: number, from: Message = launch): Message => ({ ...from, workerActivity: { state, at, recorded: true } });
/** A group's list: open terminals and the launch rows, with no terminal read. */
const inGroup = (messages: Message[], open = [sessionId]) => shownWorkers(workerRuns(messages), new Set(open)).map(({ state }) => state);

test.each(["working", "waiting", "helpers"] as const)("a reported helper still in its turn shows %s until the turn ends", (state) => {
  // The live state is older than the report while the turn's next step has not come yet.
  for (const at of [5, 6, 7]) expect(recorded([launch, reported()], state, at)).toBe(state);
  expect(recorded([launch, reported()], "ended", 8)).toBe("done");
  // A turn that starts later without a follow-up row.
  expect(recorded([launch, reported()], state, 20)).toBe(state);
});

test("a second part typed into the same turn keeps the helper working after its first report", () => {
  const time = (clock: string) => Date.parse(`2026-12-22T${clock}+09:00`);
  const start = { ...launch, at: time("18:36:38"), workerActivity: { state: "working" as const, at: time("18:36:37") } };
  const rows = [start, reported("DONE", time("20:16:41"))];
  expect(recorded(rows, "working", time("21:06:00"))).toBe("working");
  expect(recorded(rows, "ended", time("21:31:00"))).toBe("done");
  expect(inGroup([row("working", time("18:36:52"), start), rows[1]!])).toEqual(["working"]);
  expect(inGroup([row("ended", time("21:31:00"), start), rows[1]!])).toEqual(["done"]);
});

test("a report and its last words go from Working to Done once, whichever arrives first", () => {
  const changes = (steps: [Message[], WorkerActivity["state"], number][]) => steps.map((step) => recorded(...step)).filter((state, i, all) => state !== all[i - 1]);
  const before = [launch], after = [launch, reported()];
  expect(changes([[before, "working", 5], [after, "working", 5], [after, "working", 7], [after, "ended", 8]])).toEqual(["working", "done"]);
  expect(changes([[before, "working", 5], [before, "working", 7], [after, "working", 7], [after, "ended", 8]])).toEqual(["working", "done"]);
});

test.each([["FAIL", "failed"], ["BLOCKED", "blocked"]])("%s stays for the person's eye while the turn goes on", (status, expected) => {
  expect(recorded([launch, reported(status)], "working", 7)).toBe(expected);
  expect(inGroup([row("working", 5), reported(status)])).toEqual([expected]);
});

test("the report counts when nobody can tell whether the turn goes on", () => {
  expect(inGroup([launch, reported()])).toEqual(["done"]);
  expect(inGroup([{ ...launch, workerActivity: { state: "working", at: 5 } }, reported()])).toEqual(["done"]);
  expect(inGroup([row("working", 5), reported()], [])).toEqual(["done"]);
  expect(shownWorkers(workerRuns([row("working", 5), reported()]), null)[0]?.state).toBe("done");
  const away = [row("working", 5), reported()].map((message) => ({ ...message, remoteWorker: true }));
  expect(inGroup(away, [])).toEqual(["done"]);
});

test("the newer of a terminal read and the launch row says whether the turn goes on", () => {
  expect(recorded([row("working", 9), reported()], "ended", 8)).toBe("working");
  expect(recorded([row("working", 5), reported()], "ended", 8)).toBe("done");
  // The AI left its shell without ending the turn.
  const left: Message = { ...launch, workerActivity: { state: "ended", at: 9 } };
  expect(recorded([left, reported()], "working", 7)).toBe("done");
});

test("only the pane's newest job shows its live turn", () => {
  const next: Message = { ...row("working", 9), id: "next", at: 8, text: `Launched Test | Astra\nSession: ${sessionId}` };
  expect(inGroup([launch, reported(), next])).toEqual(["done", "working"]);
  expect(inGroup([launch, reported(), next, { ...reported("DONE", 10), id: "last", text: "[pane aaaaaaaa] DONE Test branch=x sha=y dirty=no" }])).toEqual(["done", "working"]);
});

test("live states are read after a report only until its turn ends", () => {
  const [run] = workerRuns([launch, reported()]);
  const live = (state: WorkerActivity["state"]): WorkerActivity => ({ state, at: 7, recorded: true });
  expect(watchWorker(run, live("working"))).toBe(true);
  expect(watchWorker(run, live("ended"))).toBe(false);
  expect(watchWorker(run, { state: "working", at: 7 })).toBe(false);
  expect(watchWorker(run)).toBe(false);
  expect(watchWorker(workerRuns([row("working", 9), reported()])[0], live("ended"))).toBe(true);
  expect(watchWorker(workerRuns([launch, reported("FAIL")])[0], live("working"))).toBe(false);
});
