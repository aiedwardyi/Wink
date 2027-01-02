import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { createTerminalHost } from "../electron/terminal-host.mjs";
import { listedRuns, rosterLabels } from "../src/lib/worker-runs.ts";
import { openWorkerCount } from "../src/lib/worker-status.ts";
import { chatPanes, createPaneOwners } from "./pane-owners.ts";
import { createFixtureHome } from "./testing/test-home.ts";
import { createWorkerLaunch } from "./worker-launch.ts";

function fixture() {
  const root = createFixtureHome("worker-script-");
  const writes: string[] = [];
  let output!: (data: string) => void;
  const options = {
    authorize() {}, owner: () => ({ id: 1, isDestroyed: () => false, send() {} }),
    platform: "win32", resolveCwd: async () => root, freeMemory: () => 16 * 1024 ** 3, setPriority() {},
    workerAccountsEnabled: false,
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
  const roster = () => {
    const sessions: Record<string, string[]> = {};
    const scripts: Record<string, boolean> = {};
    const panes = host.paneLabels(sessions, scripts);
    const mapped = chatPanes({ panes, sessions, scripts, counts: { bot: 1 } }, () => "personal", () => true);
    if (!("threads" in mapped)) throw new Error("Missing pane map");
    const group = mapped.threads.group!;
    expect(group).toHaveLength(1);
    const live = new Set(group.map(pane => pane.sessionId));
    const rows = listedRuns([], live, rosterLabels(group));
    return { owners: rows.map(row => row.run.botId), count: openWorkerCount(rows, live) };
  };
  const start = (id: string) => {
    const hash = createHash("sha256").update(writes.at(-1)!.trim()).digest("base64");
    output("\x1b]133;C;" + id + ";" + hash + "\x07");
  };
  const finish = (id: string) => output("\x1b]133;D;" + id + ";1\x07");
  return { host, open, roster, writes, start, finish };
}

it.each([
  "git grep -F 'codex' -- '*.ps1'",
  String.raw`&"C:\Program Files\Git\cmd\git.exe" grep -F 'codex' -- '*.ps1'`,
  String.raw`&"C:\Tools\rg.exe" -n 'codex' src`,
  String.raw`& "C:\Program Files\Git\cmd\git.exe" grep -F 'codex' -- '*.ps1'`,
  String.raw`&'C:\Tools\rg.exe' -n codex src`,
  String.raw`& 'C:\Tools\rg.exe' -n codex src`,
  String.raw`&"C:\Tools\node.exe" script-with-codex-in-name.js`,
  String.raw`&"C:\Tools\codex bin\node.exe" script.js`,
  "& git grep -F 'codex'",
  "git grep -F 'codex'",
  "rg claude src",
  String.raw`&"C:\Tools\rg.exe" -n 'codex' src | Select-Object -First 5`,
  String.raw`&"C:\Program Files\Git\cmd\git.exe" log --oneline | Select-String codex`,
  String.raw`&"C:\Tools\rg.exe" -n codex src; Write-Output done`,
  "rg -n codex src | Select-Object -First 5",
  "git grep -n codex; echo done",
  "cmd /c dir | Select-String codex",
  String.raw`&'C:\Tools\rg.exe' 'codex; cmd /c codex | pwsh' | cmd /c dir`,
  "rg codex src; pwsh -Command 'Get-Date'",
])("allows a search for an engine name without listing the search (%s)", async command => {
  const f = fixture();
  try {
    await f.open(command);
    expect(f.writes).toEqual([command + "\r"]);
    expect(f.roster()).toEqual({ owners: [], count: 0 });
  } finally {
    await f.host.dispose();
  }
});

it.each([
  String.raw`&"C:\Tools\pwsh.exe" -Command 'codex task'`,
  String.raw`&'C:\Tools\npm.cmd' exec codex task`,
  String.raw`&"C:\Tools\git.exe" status; pwsh -Command 'codex task'`,
  "cmd /c codex",
  "powershell -c codex",
  "npm exec codex",
  String.raw`&"C:\Tools\rg.exe" x | cmd /c codex`,
  "git status; cmd /c codex",
  "git status | & $shell -c codex",
  String.raw`git status; &"C:\Tools\pwsh.exe" -Command 'codex task'`,
  "git status; npm exec codex",
  "git status; cmd /c codex | rg text",
])("keeps ambiguous wrappers out of the shell (%s)", async command => {
  const f = fixture();
  try {
    await expect(f.open(command)).rejects.toThrow("Ambiguous worker launch");
    expect(f.writes).toEqual([]);
  } finally {
    await f.host.dispose();
  }
});

it("hides a script running at the prompt after a helper finishes", async () => {
  const f = fixture();
  try {
    const pane = await f.open(String.raw`& "C:\Users\O'Neil\AppData\Roaming\npm\claude.cmd" --model opus 'Review'`);
    f.start(pane.sessionId);
    expect(f.roster()).toEqual({ owners: ["bot"], count: 1 });
    f.finish(pane.sessionId);
    expect(f.host.activeWorkerEngines()).toEqual([]);
    await f.host.sendBot("bot", { ...pane, text: "bash run.sh\r" });
    expect(f.writes.at(-1)).toBe("bash run.sh\r");
    f.start(pane.sessionId);
    expect(f.host.activeWorkerEngines()).toEqual([]);
    expect(f.roster()).toEqual({ owners: [], count: 0 });
    f.finish(pane.sessionId);
    await f.host.sendBot("bot", { ...pane, text: "claude Review\r" });
    f.start(pane.sessionId);
    expect(f.host.activeWorkerEngines()).toEqual(["claude"]);
    expect(f.roster()).toEqual({ owners: ["bot"], count: 1 });
  } finally {
    await f.host.dispose();
  }
});

const claude = String.raw`& "C:\Users\O'Neil\AppData\Roaming\npm\claude.cmd" --model opus 'Review'`;
const codex = String.raw`&"C:\Program Files\nodejs\codex.cmd" --model gpt-6.3-astra 'Review'`;

it.each([
  [claude, "claude"],
  [codex, "codex"],
])("lists one group helper through completion of %s", async (command, engine) => {
  const f = fixture();
  try {
    const pane = await f.open(command);
    expect(f.writes).toHaveLength(1);
    if (engine === "codex") {
      expect(f.writes[0]).toContain(String.raw`& 'C:\Program Files\nodejs\codex.cmd' '--model' 'gpt-6.3-astra' 'Review'`);
      expect(f.writes[0]).toContain("approval_policy=''on-request''");
      expect(f.writes[0]).toContain("sandbox_mode=''read-only''");
    } else {
      expect(f.writes[0]).toBe(command + "\r");
    }
    f.start(pane.sessionId);
    expect(f.host.activeWorkerEngines()).toEqual([engine]);
    expect(f.roster()).toEqual({ owners: ["bot"], count: 1 });
    f.finish(pane.sessionId);
    expect(f.host.activeWorkerEngines()).toEqual([]);
    expect(f.roster()).toEqual({ owners: ["bot"], count: 1 });
    await f.host.sendBot("bot", { ...pane, text: "\r" });
    expect(f.roster()).toEqual({ owners: ["bot"], count: 1 });
  } finally {
    await f.host.dispose();
  }
});

it.each(["bash run.sh", codex])("lists a helper in the same pane after %s", async command => {
  const f = fixture();
  try {
    const pane = await f.open(command);
    f.start(pane.sessionId);
    f.finish(pane.sessionId);
    await f.host.sendBot("bot", { ...pane, text: claude + "\r" });
    expect(f.writes.at(-1)).toBe(claude + "\r");
    f.start(pane.sessionId);
    expect(f.host.activeWorkerEngines()).toEqual(["claude"]);
    expect(f.roster()).toEqual({ owners: ["bot"], count: 1 });
    await f.host.sendBot("bot", { ...pane, text: "continue\r" });
    expect(f.roster()).toEqual({ owners: ["bot"], count: 1 });
  } finally {
    await f.host.dispose();
  }
});
