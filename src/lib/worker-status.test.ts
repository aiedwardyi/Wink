import { expect, it } from "vitest";
import type { Message } from "@/state/store";
import { translate, type Translate } from "./i18n";
import { sidebarWorkerStatus } from "./worker-status";

const launch = (id: string, at: number, nick: string, pane?: string): Message => ({ id, at, role: "bot", kind: "launch", text: `Launched ${nick}${pane ? `\nSession: ${pane}-1` : ""}` });
const done = (id: string, at: number, pane: string, label = ""): Message => ({ id, at, role: "bot", kind: "note", text: `[pane ${pane}] ${label ? `[${label}] ` : ""}from Ada (ada): DONE branch=x sha=y dirty=no` });
const open = (...panes: [string, string][]) => panes.map(([sessionId, label]) => ({ sessionId, label }));
const t: Translate = (key, vars) => translate("en", key, vars);

it("does not hide a waiting worker behind a completed pane with the same prefix", () => {
  const first = launch("first", 1, "Check", "abc00001");
  const ask: Message = { id: "ask", at: 2, role: "bot", kind: "note", text: "[pane abc00001] PERMISSION: Review", workerPermission: "open" };
  const second = { ...launch("second", 3, "Build"), text: "Launched Build\nSession: abc00001-2" };
  const finished = { ...done("done", 4, "abc00001", "Build"), workerSessionId: "abc00001-2" };
  expect(sidebarWorkerStatus([first, ask, second, finished], open(["abc00001-1", "Check"], ["abc00001-2", "Build"]), t)).toBe("2 workers");
});

it.each([false, true])("uses the newest run across panes sharing a nickname with tied times=%s", (tied) => {
  const messages = [launch("old", 1, "REVIEW", "aaaaaaaa"), done("done", 2, "aaaaaaaa"), launch("current", tied ? 2 : 3, "REVIEW", "bbbbbbbb")];
  expect(sidebarWorkerStatus(messages, open(["bbbbbbbb-1", "REVIEW"]), t)).toBe("1 worker");
});

it("uses the newest note label across panes sharing a nickname", () => {
  const messages = [done("old", 1, "aaaaaaaa", "REVIEW"), { ...done("current", 2, "bbbbbbbb", "REVIEW"), text: "[pane bbbbbbbb] [REVIEW] from Ada (ada): BLOCKED branch=x sha=y dirty=no" }];
  expect(sidebarWorkerStatus(messages, open(["bbbbbbbb-1", "REVIEW"]), t)).toBe("");
});

it("keeps an unlabeled live pane independent of an unlabeled completed note", () => {
  expect(sidebarWorkerStatus([launch("old", 1, "REVIEW", "aaaaaaaa"), done("done", 2, "aaaaaaaa")], open(["cccccccc-1", ""]), t)).toBe("1 worker");
});

it("uses the latest job on the matched pane even after its nickname changes", () => {
  const messages = [launch("old", 1, "REVIEW", "aaaaaaaa"), launch("new", 2, "SHIP", "aaaaaaaa"), done("done", 3, "aaaaaaaa", "SHIP")];
  expect(sidebarWorkerStatus(messages, open(["aaaaaaaa-1", "REVIEW"]), t)).toBe("");
});

it("counts an unmatched live pane in the active badge", () => {
  expect(sidebarWorkerStatus([], open(["aaaaaaaa-1", "REVIEW"]), t)).toBe("1 worker");
  expect(sidebarWorkerStatus([], open(), t)).toBe("");
});

it("stops counting a helper whose launch row says it closed, until the pane opens again", () => {
  const start = (id: string, at: number, open: boolean): Message => ({ ...launch(id, at, "REVIEW", "aaaaaaaa"), workerActivity: { state: open ? "working" : "ended", at, open } });
  const panes = open(["aaaaaaaa-1", "REVIEW"]);
  const next: Message = { ...launch("next", 1, "BUILD", "bbbbbbbb"), workerActivity: { state: "working", at: 1, open: true } };
  expect(sidebarWorkerStatus([start("old", 1, false)], panes, t)).toBe("");
  expect(sidebarWorkerStatus([start("old", 1, false), next], open(["aaaaaaaa-1", "REVIEW"], ["bbbbbbbb-1", "BUILD"]), t)).toBe("1 worker");
  expect(sidebarWorkerStatus([start("old", 1, false), start("again", 2, true)], panes, t)).toBe("1 worker");
});

it("counts a reported helper while its turn goes on", () => {
  const start = (state: "working" | "ended", recorded = true): Message => ({ ...launch("start", 1, "REVIEW", "aaaaaaaa"), workerActivity: { state, at: 2, recorded } });
  const report = done("done", 3, "aaaaaaaa");
  expect(sidebarWorkerStatus([start("working"), report], open(["aaaaaaaa-1", "REVIEW"]), t)).toBe("1 worker");
  expect(sidebarWorkerStatus([start("ended"), report], open(["aaaaaaaa-1", "REVIEW"]), t)).toBe("");
  expect(sidebarWorkerStatus([start("working", false), report], open(["aaaaaaaa-1", "REVIEW"]), t)).toBe("");
  expect(sidebarWorkerStatus([{ ...start("working"), remoteWorker: true }, report], open(["aaaaaaaa-1", "REVIEW"]), t)).toBe("");
});
