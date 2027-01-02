import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it, vi } from "vitest";
import { webhookWake } from "./webhook-work.ts";
import { paneWakeStart } from "./pane-wake.ts";

const source = ts.createSourceFile("index.ts", readFileSync(new URL("./index.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
const compact = (text: string) => text.replace(/\s+/g, " ").trim();
const nodes = <T extends ts.Node>(guard: (node: ts.Node) => node is T, root: ts.Node = source): T[] => {
  const found: T[] = [];
  const visit = (node: ts.Node) => {
    if (guard(node)) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
};
const js = (code: string) => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;

it("hands the wake's own admission to startTurn and re-arms a busy wake", async () => {
  const scheduler = nodes(ts.isNewExpression).find((node) => node.expression.getText(source) === "PaneWakeScheduler")!;
  const options = scheduler.arguments![0] as ts.ObjectLiteralExpression;
  const property = (name: string) => options.properties.find((prop) => prop.name?.getText(source) === name) as ts.PropertyAssignment;
  expect(compact(property("admit").initializer.getText(source))).toBe("(_botId, threadId) => store.groupByThread(threadId) || joinedRoomThreads.has(threadId) ? { rootId: null } : admitPaneWake(store, threadId)");
  const startTurn = vi.fn(async (..._args: unknown[]) => undefined);
  const defer = vi.fn();
  const activePathBack = vi.fn(() => [{ id: "note-1", role: "bot", kind: "note", text: "done" }]);
  const store = { taskByThread: () => undefined, groupByThread: () => undefined, activePathBack };
  const wake = new Function("startTurn", "PANE_WAKE_PROMPT", "paneWake", "isBusyRejection", "console", "teamSnags", "paneWakeStart", "store", "joinedRoomThreads", "webhookWake", "reportWake",
    `return ${js(property("wake").initializer.getText(source))}`)(startTurn, "wake prompt", { defer }, (error: { busy?: boolean }) => error.busy === true, console, undefined, paneWakeStart, store, new Set(), webhookWake, () => false);
  const rootStart = { kind: "scheduled", fireKey: "pane:note-1" };
  wake("bot", "t", { rootId: "root-a", reply: true });
  // no note need ever have come here: the look for one would read the whole chat
  expect(activePathBack).not.toHaveBeenCalled();
  wake("bot", "t", { rootId: null });
  expect(startTurn.mock.calls.map((call) => call[2])).toEqual([
    { threadId: "t", webhook: false, cardContinuation: true, paneNoteWake: true, asOwner: false, onDispatchError: expect.any(Function), commsRoot: "root-a" },
    { threadId: "t", webhook: false, cardContinuation: true, paneNoteWake: true, asOwner: true, onDispatchError: expect.any(Function), rootStart },
  ]);
  startTurn.mockRejectedValueOnce(Object.assign(new Error("busy"), { busy: true }));
  wake("bot", "t", { rootId: "root-a", reply: true });
  await vi.waitFor(() => expect(defer).toHaveBeenCalledExactlyOnceWith("bot", "t"));
});
