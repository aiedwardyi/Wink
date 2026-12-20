import { expect, it, vi } from "vitest";
import { createTerminalHost } from "../electron/terminal-host.mjs";
import { listedRuns, rosterLabels } from "../src/lib/worker-runs.ts";
import { openWorkerCount } from "../src/lib/worker-status.ts";
import { chatPanes, createPaneOwners } from "./pane-owners.ts";
import { createFixtureHome } from "./testing/test-home.ts";
import { createWorkerLaunch } from "./worker-launch.ts";
import { createWorkerTurns } from "./worker-turn.ts";

async function roster(command: string, accounts = false, turns = createWorkerTurns()) {
  const root = createFixtureHome("worker-roster-");
  const writes: string[] = [];
  const owner = { id: 1, isDestroyed: () => false, send() {} };
  const options = {
    authorize() {}, owner: () => owner, resolveCwd: async () => root,
    platform: "win32", freeMemory: () => 16 * 1024 ** 3, setPriority() {},
    workerAccountsEnabled: accounts,
    workerLaunch: vi.fn(createWorkerLaunch({
      enabled: () => accounts, bases: () => ({ claude: { driver: "claudeAgent" }, codex: { driver: "codex" } }),
      resolveWorkerTurn: turns.resolveWorkerTurn, available: () => true, usage: async () => ({}),
    })),
    loadPty: () => ({ spawn: () => ({
      onData() {}, onExit() {}, write(data: string) { writes.push(data); }, resize() {}, kill() {},
    }) }),
  };
  const host = createTerminalHost(options) as ReturnType<typeof createTerminalHost> & {
    paneLabels(ids: Record<string, string[]>, scripts: Record<string, boolean>): Record<string, string[]>;
  };
  try {
    const label = "Review";
    const { sessionId } = await host.openForBot("bot", { label, command });
    expect(writes.length).toBeGreaterThan(0);
    const launch = await options.workerLaunch.mock.results[0].value;
    if (command.includes("codex.cmd")) {
      const executable = String.raw`C:\Program Files\nodejs\codex.cmd`;
      const args = ["--model", "gpt-5", "Review", "-c", "approval_policy='on-request'", "-c", "approvals_reviewer='user'", "-c", "sandbox_mode='read-only'", "--no-daemon"];
      expect(launch).toMatchObject({ kind: "unrouted", executable, args, account: { id: "codex", generation: 0 },
        session: { engine: "codex", model: "gpt-5", auto: false, template: { executable: "codex" } } });
      expect(writes).toEqual([`& '${executable}' '--model' 'gpt-5' 'Review' '-c' 'approval_policy=''on-request''' '-c' 'approvals_reviewer=''user''' '-c' 'sandbox_mode=''read-only''' '--no-daemon'\r`]);
    } else if (accounts) {
      const executable = String.raw`C:\Users\x\AppData\Roaming\npm\claude.cmd`;
      expect(launch).toMatchObject({ kind: "managed", executable, account: { id: "claude" },
        session: { engine: "claude", model: "opus", template: { executable: "claude" } } });
      expect(writes[0]).toContain(`& '${executable}' '--model' 'opus' 'Review'`);
      expect(host.liveAccountRuns()).toMatchObject([{ paneId: sessionId, engine: "claude", accountId: "claude" }]);
    } else {
      expect(writes).toEqual([(command.startsWith('"') ? "& " : "") + command + "\r"]);
    }
    const owners = createPaneOwners({
      caller: () => ({ botId: "bot", threadId: "slot" }), room: () => "group",
      resolve: () => ({ driverKind: "claudeAgent", instanceId: "claude" }),
    });
    owners.claim({ mode: "pane", botId: "bot", paneId: sessionId, caller: "owner", opening: true });
    const sessions: Record<string, string[]> = {};
    const scripts: Record<string, boolean> = {};
    const panes = host.paneLabels(sessions, scripts);
    const mapped = chatPanes({ panes, sessions, scripts, counts: { bot: 1 } }, () => "personal", () => true);
    if (!("threads" in mapped)) throw new Error("Expected a mapped pane");
    expect(mapped.threads.personal).toBeUndefined();
    const group = mapped.threads.group!;
    const live = new Set(group.map(pane => pane.sessionId));
    const rows = listedRuns([], live, rosterLabels(group));
    return { owners: rows.map(row => row.run.botId), count: openWorkerCount(rows, live) };
  } finally {
    await host.dispose();
  }
}

it.each([
  String.raw`& "C:\Program Files\nodejs\codex.cmd" --model gpt-5 'Review'`,
  String.raw`&"C:\Program Files\nodejs\codex.cmd" --model gpt-5 'Review'`,
  String.raw`Set-Location .; & "C:\Program Files\nodejs\codex.cmd" --model gpt-5 'Review'`,
  String.raw`"C:\Users\x\AppData\Roaming\npm\claude.cmd" --model opus 'Review'`,
  String.raw`& "C:\Program Files\Claude\claude.exe" --model opus 'Review'`,
  String.raw`& "C:\Users\O'Neil\AppData\Roaming\npm\claude.cmd" --model opus 'Review'`,
])("lists one helper for its group bot with the launch service (%s)", async command => {
  expect(await roster(command)).toEqual({ owners: ["bot"], count: 1 });
});

it.fails("keeps the quoted Claude helper in the roster with another account", async () => {
  expect(await roster(String.raw`"C:\Users\x\AppData\Roaming\npm\claude.cmd" --model opus 'Review'`, true))
    .toEqual({ owners: ["bot"], count: 1 });
});

it("requires a captured turn and routes the quoted helper for that turn", async () => {
  const command = String.raw`"C:\Users\x\AppData\Roaming\npm\claude.cmd" --model opus 'Review'`;
  const turns = createWorkerTurns();
  await expect(roster(command, true, turns)).rejects.toThrow("No captured active turn");
  turns.capture("bot", "slot", { instanceId: "claude", driverKind: "claudeAgent" });
  expect(await roster(command, true, turns)).toEqual({ owners: ["bot"], count: 1 });
});

it.each([
  "bash run.sh",
  "while ($true) { npm test; Start-Sleep 2 }",
  String.raw`git grep -F '& "C:\Program Files\Claude\claude.exe" --model' -- '*.ps1'`,
])("never counts a script as a helper (%s)", async command => {
  expect(await roster(command)).toEqual({ owners: [], count: 0 });
});
