import { expect, it } from "vitest";
import type { Message } from "../state/store-types.ts";
import { chatWorkers } from "./t3-workers.ts";
import { listedRuns, listedSessionId, shownWorkers, workerAnchors } from "./worker-runs.ts";
import { openWorkerCount } from "./worker-status.ts";

it.each([
  ["claudeAgent", "claudeAgent", "claude-sonnet-5-5", "Claude Sonnet 5.5", "claudeAgent"],
  ["codex", "codex", "gpt-6.3-astra", "GPT-6.3 Astra", "codex"],
  ["gemini", "acpRegistry", "gemini-4-neon", "Gemini 4 Neon", "antigravityAgent"],
  ["grokAgent", "acpRegistry", "grok-4.7", "Grok 4.7", "grokAgent"],
  ["muse", "muse", "muse-ember-1.1", "Meta Muse Ember 1.1", "museAgent"],
])("uses the picker brand and model for current and older %s helpers", (instanceId, driver, model, label, driverKind) => {
  const option = instanceId === "gemini" ? { id: model + "-high", label: label + " (High)" } : { id: model, label };
  const instances = [{ instanceId, driverKind, models: { options: [option] } }];
  for (const providerInstanceId of [instanceId, undefined]) {
    const message: Message = { id: "h", at: 1, kind: "launch", role: "bot", helper: {
      title: "Review", state: "done", providerInstanceId, driver, model, prompt: null, progress: null, result: null,
    } };
    expect(chatWorkers([], [message], instances)[0]).toMatchObject({ provider: driverKind, model: label });
  }
});

it("clears finished helpers with their own reply, and failures with the next message", () => {
  const helper: Message = { id: "h", role: "bot", kind: "launch", at: 1, helper: {
    state: "done", title: "Hours", driver: "codex", model: null, childThreadId: "saved",
    prompt: null, progress: null, result: null, replyActive: true,
  } };
  const rows: Message[] = [];
  const list = () => listedRuns(shownWorkers(chatWorkers(rows, [helper]), null), null);
  expect(list()).toHaveLength(1);
  helper.helper!.replyActive = false;
  expect(list()).toHaveLength(0);
  expect(chatWorkers(rows, [helper])[0].helper?.childThreadId).toBe("saved");
  helper.helper!.state = "working";
  expect(list()).toHaveLength(1);
  helper.helper!.state = "failed";
  helper.helper!.failedAt = 4;
  rows.push({ id: "a", role: "bot", kind: "text", text: "Started", at: 3 });
  expect(list()).toHaveLength(1);
  rows.push({ id: "b", role: "user", kind: "text", text: "Retry", at: 5 });
  expect(list()).toHaveLength(0);
});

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
