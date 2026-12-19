import { expect, test } from "vitest";
import type { Message } from "@/state/store";
import { listedRuns, rosterChip, workerRuns } from "./worker-runs";
import { activeWorker, type WorkerActivity } from "./worker-state";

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
