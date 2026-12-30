import { expect, it } from "vitest";
import type { Message } from "@/state/store";
import { translate, type Translate } from "./i18n";
import { activeWorker, type WorkerActivity } from "./worker-state";
import { sidebarWorkerStatus } from "./worker-status";
import { shownWorkers, workerRuns } from "./worker-runs";

const t: Translate = (key, vars) => translate("en", key, vars);
const PANE = "aaaaaaaa-1";
const launch = (workerActivity: WorkerActivity): Message => ({ id: "launch", at: 1, role: "bot", kind: "launch", text: `Launched REVIEW\nSession: ${PANE}`, workerActivity });
const note = (at: number, text: string): Message => ({ id: `note-${at}`, at, role: "bot", kind: "note", text: `[pane aaaaaaaa] [REVIEW] from Ada (ada): ${text}` });
const STALLED = "STALLED: no screen change for 2 min and no report. It may be stuck on a usage limit, a menu or an error.";
const LIMIT = "LIMIT: Claude hit its usage limit (resets 3pm). Its work so far stays in C:/work";

// One open helper, seen in the list and as the number under its bot's name.
it.each<[string, WorkerActivity, Message[], string]>([
  ["works", { state: "working", at: 2, recorded: true }, [], "1 worker"],
  ["reported", { state: "ended", at: 4, recorded: true }, [note(3, "DONE REVIEW branch=x sha=y dirty=no")], ""],
  ["reported and works on", { state: "working", at: 4, recorded: true }, [note(3, "DONE REVIEW branch=x sha=y dirty=no")], "1 worker"],
  ["ended its turn without a report", { state: "ended", at: 4, recorded: true }, [], ""],
  ["ended its turn and its last words came as a note", { state: "ended", at: 4, recorded: true }, [note(5, "I fixed the menu.")], ""],
  ["waits at a question", { state: "waiting", at: 4, recorded: true }, [], "1 worker"],
  ["stood still and works again", { state: "working", at: 6, recorded: true }, [note(5, STALLED)], "1 worker"],
  ["was at its limit and works again", { state: "working", at: 6, recorded: true }, [note(5, LIMIT)], "1 worker"],
])("the list and the number under the bot agree when a helper %s", (_when, activity, notes, number) => {
  const messages = [launch(activity), ...notes];
  const listed = shownWorkers(workerRuns(messages), new Set([PANE]), new Map([[PANE, activity]]));
  const list = listed.some(({ state }) => activeWorker(state)) ? "1 worker" : "";
  expect({ list, sidebar: sidebarWorkerStatus(messages, [{ sessionId: PANE, label: "REVIEW" }], t) }).toEqual({ list: number, sidebar: number });
});
