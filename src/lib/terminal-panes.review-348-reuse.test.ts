// @vitest-environment happy-dom
import { createHash } from "node:crypto";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { createTerminalHost } from "../../electron/terminal-host.mjs";
import { chatPanes, createPaneOwners } from "../../server/pane-owners.ts";
import { createFixtureHome } from "../../server/testing/test-home.ts";
import { createWorkerLaunch } from "../../server/worker-launch.ts";
import type { Action } from "@/state/store";
import { useTerminalPanes } from "./terminal-panes";
import { listedRuns, rosterLabels } from "./worker-runs";
import { openWorkerCount } from "./worker-status";

afterEach(() => vi.unstubAllGlobals());
const helper = "claude Review";
const script = "bash run.sh";

function fixture() {
  const root = createFixtureHome("worker-reuse-");
  const writes: string[] = [];
  const listeners = new Map<string, () => void>();
  const listen = (name: string) => (callback: () => void) => {
    listeners.set(name, callback);
    return () => listeners.delete(name);
  };
  const sender = { id: 1, isDestroyed: () => false, send(channel: string) { listeners.get(channel)?.(); } };
  let output!: (data: string) => void;
  const options = {
    authorize() {}, owner: () => sender, platform: "win32", resolveCwd: async () => root,
    freeMemory: () => 16 * 1024 ** 3, setPriority() {}, workerAccountsEnabled: false,
    workerLaunch: createWorkerLaunch({
      enabled: () => false, bases: () => ({ claude: { driver: "claudeAgent" }, codex: { driver: "codex" } }),
      resolveWorkerTurn: () => undefined, available: () => true, usage: async () => ({}),
    }),
    loadPty: () => ({ spawn: () => ({
      onData(handler?: (data: string) => void) { if (handler) output = handler; },
      onExit() {}, write(data: string) { writes.push(data); }, resize() {}, kill() {},
    }) }),
  };
  const host = createTerminalHost(options) as ReturnType<typeof createTerminalHost> & {
    paneLabels(ids: Record<string, string[]>, scripts: Record<string, boolean>): Record<string, string[]>;
    write(event: { sender: typeof sender }, id: string, data: string): void;
    activeWorkerEngines(): string[];
  };
  const open = async (command: string) => {
    const pane = await host.openForBot("bot", { label: "Review", command });
    const owners = createPaneOwners({
      caller: () => ({ botId: "bot", threadId: "slot" }), room: () => "group",
      resolve: () => ({ driverKind: "claudeAgent", instanceId: "claude" }),
    });
    owners.claim({ mode: "pane", botId: "bot", paneId: pane.sessionId, caller: "owner", opening: true });
    return pane;
  };
  const read = () => {
    const sessions: Record<string, string[]> = {};
    const scripts: Record<string, boolean> = {};
    const panes = host.paneLabels(sessions, scripts);
    const mapped = chatPanes({ panes, sessions, scripts, counts: { bot: 1 } }, () => "personal", () => true);
    if (!("threads" in mapped)) throw new Error("Expected mapped panes");
    return mapped;
  };
  const start = (id: string, command: string) => {
    const hash = createHash("sha256").update(command).digest("base64");
    output("\x1b]133;C;" + id + ";" + hash + "\x07");
  };
  const finish = (id: string) => output("\x1b]133;D;" + id + ";1\x07");
  const terminal = { onOpened: listen("terminal:opened"), onClosed: listen("terminal:closed"), onExit: listen("terminal:exit") };
  return { host, open, read, writes, start, finish, sender, terminal };
}

type Threads = Extract<Action, { type: "setTerminalPanes" }>["threads"];
function roster(threads: Threads) {
  const group = threads?.group ?? [];
  expect(group).toHaveLength(1);
  const live = new Set(group.map(pane => pane.sessionId));
  const rows = listedRuns([], live, rosterLabels(group));
  return { owners: rows.map(row => row.run.botId), count: openWorkerCount(rows, live) };
}
const visible = { owners: ["bot"], count: 1 };
const hidden = { owners: [], count: 0 };

// Review #5 and #6 move to 1.0.349 because 1.0.347 listed scripts too.
it.fails.each([helper, script])("updates the mounted desktop roster on reuse after %s", async first => {
  const f = fixture();
  const root = createRoot(document.createElement("div"));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ogb", { platform: "win32", terminal: f.terminal });
  vi.stubGlobal("fetch", async () => Response.json(f.read()));
  let threads: Threads;
  const dispatch = (action: Action) => { if (action.type === "setTerminalPanes") threads = action.threads; };
  function Probe() {
    useTerminalPanes(dispatch, false, true);
    return null;
  }
  try {
    const pane = await f.open(first);
    f.start(pane.sessionId, first);
    await act(async () => root.render(createElement(Probe)));
    expect(roster(threads)).toEqual(first === helper ? visible : hidden);
    const next = first === helper ? script : helper;
    await act(async () => {
      f.finish(pane.sessionId);
      await f.host.sendBot("bot", { ...pane, text: next + "\r" });
      f.start(pane.sessionId, next);
    });
    expect(f.writes.at(-1)).toBe(next + "\r");
    const expected = next === helper ? visible : hidden;
    expect(roster(f.read().threads)).toEqual(expected);
    expect(roster(threads)).toEqual(expected);
  } finally {
    await act(async () => root.unmount());
    await f.host.dispose();
  }
});

it.fails.each([helper, script])("updates the host roster when a person types at the prompt after %s", async first => {
  const f = fixture();
  try {
    const pane = await f.open(first);
    f.start(pane.sessionId, first);
    expect(roster(f.read().threads)).toEqual(first === helper ? visible : hidden);
    f.finish(pane.sessionId);
    const next = first === helper ? script : helper;
    for (const key of next + "\r") await f.host.write({ sender: f.sender }, pane.sessionId, key);
    expect(f.writes.slice(1).join("")).toBe(next + "\r");
    f.start(pane.sessionId, next);
    if (next === script) expect(f.host.activeWorkerEngines()).toEqual([]);
    expect(roster(f.read().threads)).toEqual(next === helper ? visible : hidden);
  } finally {
    await f.host.dispose();
  }
});

it.each([
  "git grep -F 'CODEX_HOME' -- '*.ps1'",
  "rg -n 'CLAUDE_CONFIG_DIR' src | Select-Object -First 5",
  "&rg -n 'CODEX_HOME' src",
  "&rg -n 'codex' src | Select-Object -First 5",
])("runs a literal search without listing it (%s)", async command => {
  const f = fixture();
  try {
    await f.open(command);
    expect(f.writes).toEqual([command + "\r"]);
    expect(roster(f.read().threads)).toEqual(hidden);
  } finally {
    await f.host.dispose();
  }
});
