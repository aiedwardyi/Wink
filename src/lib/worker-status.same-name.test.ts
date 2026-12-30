import { expect, it } from "vitest";
import type { Message } from "@/state/store";
import { translate, type Translate } from "./i18n";
import { listedRuns, shownWorkers, workerRuns } from "./worker-runs";
import { sidebarWorkerStatus } from "./worker-status";

const t: Translate = (key, vars) => translate("en", key, vars);
const a = "aaaaaaaa-1111-4222-8333-444444444444";
const b = "bbbbbbbb-1111-4222-8333-444444444444";
const label = "Review | Astra | high";
const open = (...panes: string[]) => panes.map((sessionId) => ({ sessionId, label }));
const launch = (pane: string, at: number): Message => ({
  id: pane, at, role: "bot", kind: "launch", text: `Launched ${label}\nLabel: ${label}\nSession: ${pane}`,
});
const report = (pane: string, at: number): Message => ({
  id: "done", at, role: "bot", kind: "note", workerSessionId: pane,
  text: `[pane ${pane.slice(0, 8)}] [${label}] from Ada (ada): DONE Review branch=x sha=y dirty=no`,
});

it("counts both open panes when the second Review finishes before the first", () => {
  const rows = [launch(a, 1), launch(b, 2), report(b, 3)];
  const live = new Set([a, b]);
  const list = listedRuns(shownWorkers(workerRuns(rows), live), live);
  expect(list.map(row => row.state)).toEqual(["working", "done"]);
  const olderDone = [launch(a, 1), report(a, 2), launch(b, 3)];
  expect(sidebarWorkerStatus(olderDone, open(a, b), t)).toBe("2 workers");
  expect(sidebarWorkerStatus(rows, open(a, b), t)).toBe("2 workers");
});

it("counts the open pane that still works when a closed one of the same name reported last", () => {
  const c = "cccccccc-1111-4222-8333-444444444444";
  const rows = [launch(a, 1), launch(b, 2), launch(c, 3), report(b, 4), { ...report(c, 5), id: "last" }];
  const live = new Set([a, b]);
  expect(listedRuns(shownWorkers(workerRuns(rows), live), live).map(row => row.state)).toEqual(["working", "done"]);
  expect(sidebarWorkerStatus(rows, open(a, b), t)).toBe("2 workers");
  expect(sidebarWorkerStatus(rows, open(b), t)).toBe("");
});
