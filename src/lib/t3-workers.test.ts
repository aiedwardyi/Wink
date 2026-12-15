import { expect, it } from "vitest";
import type { Message } from "../state/store-types.ts";
import { chatWorkers } from "./t3-workers.ts";
import { listedRuns, listedSessionId, shownWorkers, workerAnchors } from "./worker-runs.ts";
import { openWorkerCount } from "./worker-status.ts";

it("keeps native helpers independent of a same-named live terminal and its reports across pages", () => {
  const workerSessionId = "abc12345-1";
  const helper: Message = { id: "h", role: "bot", kind: "launch", at: 1, helper: {
    state: "waiting", title: "Designer", driver: "codex", model: null,
    prompt: "Session: abc12345-1", progress: "Working", result: null,
  } };
  const pane: Message = { id: "p", role: "bot", kind: "launch", at: 2,
    text: "Launched Designer\nSession: " + workerSessionId };
  const done: Message = { id: "d", role: "bot", kind: "note", at: 3, workerSessionId,
    text: "[pane abc12345] from Wink (bot): DONE Designer branch=x sha=y dirty=no" };
  for (const panes of [null, new Set([workerSessionId]), new Set<string>()]) {
    const runs = chatWorkers([pane, done], [helper, pane]);
    const shown = shownWorkers(runs, panes);
    const listed = listedRuns(shown, panes);
    expect(listed.map(row => row.state)).toEqual(["waiting", "done"]);
    expect(openWorkerCount(listed, panes)).toBe(2);
    expect(listedSessionId(listed[0].run, panes)).toBeNull();
    expect(listedSessionId(listed[1].run, panes)).toBe(panes?.size ? workerSessionId : null);
    expect(workerAnchors(shown, [helper, pane]).get("p")?.state).toBe("done");
  }
});
