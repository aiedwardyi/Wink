import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { createTerminalHost } from "../electron/terminal-host.mjs";
import { hasAccountSelectorAssignment } from "../electron/worker-selector.mjs";
import { listedRuns, rosterLabels } from "../src/lib/worker-runs.ts";
import { openWorkerCount } from "../src/lib/worker-status.ts";
import { createFixtureHome } from "./testing/test-home.ts";
import { createWorkerLaunch } from "./worker-launch.ts";

// Simulated Windows shell. Only inspect writes, with the real host and account selector.
function pane() {
  const root = createFixtureHome("worker-search-");
  const writes: string[] = [];
  const owner = { id: 1, isDestroyed: () => false, send() {} };
  const options = {
    authorize() {}, owner: () => owner, platform: "win32", resolveCwd: async () => root,
    freeMemory: () => 16 * 1024 ** 3, setPriority() {}, workerAccountsEnabled: false,
    workerLaunch: createWorkerLaunch({
      enabled: () => false, bases: () => ({ claude: { driver: "claudeAgent" }, codex: { driver: "codex" } }),
      resolveWorkerTurn: () => undefined, available: () => true, usage: async () => ({}),
    }),
    loadPty: () => ({ spawn: () => ({
      onData() {}, onExit() {}, write(text: string) { writes.push(text); }, resize() {}, kill() {},
    }) }),
  };
  const host = createTerminalHost(options) as ReturnType<typeof createTerminalHost> & {
    paneLabels(ids: Record<string, string[]>, scripts: Record<string, boolean>): Record<string, string[]>;
  };
  const open = (command: string) => host.openForBot("bot", { label: "Review", command });
  const roster = () => {
    const sessions: Record<string, string[]> = {};
    const scripts: Record<string, boolean> = {};
    const labels = host.paneLabels(sessions, scripts);
    const panes = (sessions.bot ?? []).map((sessionId, index) => ({
      sessionId, botId: "bot", script: scripts[sessionId], label: labels.bot?.[index],
    }));
    const live = new Set(panes.map(p => p.sessionId));
    const rows = listedRuns([], live, rosterLabels(panes));
    return { bots: rows.map(r => r.run.botId), count: openWorkerCount(rows, live) };
  };
  return { host, writes, open, roster };
}

it.each([
  "rg -F 'CODEX_HOME=' src",
  "git grep -F '$env:CLAUDE_CONFIG_DIR =' -- '*.ps1'",
  "Get-Content setup.ps1 | Select-String -SimpleMatch 'Set-Item Env:GROK_HOME'",
  "rg -F 'CODEX_HOME' src",
  'rg -e "GROK_HOME=x" src',
  "rg -F CODEX_HOME=x src",
  "&rg -e '$env:AGY_HOME = 1; Set-Item Env:GROK_HOME x' src",
  "Write-Output 'CODEX_HOME=x'",
  'Write-Output "Set-Item Env:CLAUDE_CONFIG_DIR x"',
  "Write-Output @'\nWhat's set?\n$env:AGY_HOME='x'\n'@",
  "env /usr/bin/rg 'CODEX_HOME=x' src",
  "Set-Content log.txt 'example -Path Env:CODEX_HOME'",
  "New-Item -Path Env: -Name REVIEW_NOTE -Value CODEX_HOME",
  "New-Item -Path src -Name CODEX_HOME -Value Env:",
  "git log | Select-String -SimpleMatch '[Environment]::SetEnvironmentVariable(\"CODEX_HOME\", 1)'",
])("passes a fixed string to the shell exactly once without a worker row: %s", async command => {
  const f = pane();
  try {
    await f.open(command);
    expect(f.writes).toEqual([command.replaceAll("\n", "\r") + "\r"]);
    expect(f.roster()).toEqual({ bots: [], count: 0 });
    expect(hasAccountSelectorAssignment(command)).toBe(false);
  } finally { await f.host.dispose(); }
});

it.each([
  "Set-Item Env:GROK_HOME x; grok",
  "$env:CLAUDE_CONFIG_DIR = 'x'",
  "rg -F 'CODEX_HOME=' src; $env:AGY_HOME='x'",
  "Write-Output @'\nCODEX_HOME=x\n'@\nset GROK_HOME=x",
  'Write-Output "$($env:CODEX_HOME=1)"',
  'set "CODEX_HOME=x" && codex',
  "env -u OTHER CODEX_HOME=x codex",
  "Set-Item -Force Env:OTHER, Env:GROK_HOME x",
  "[Environment]::SetEnvironmentVariable('CODEX_' + 'HOME', 'x')",
])("recognizes an assignment in %s", command => {
  expect(hasAccountSelectorAssignment(command)).toBe(true);
});

async function checkProviderAssignment(command: string) {
  if (process.platform === "win32") {
    // Check the two constant forms in a disposable child, with no worker or account.
    const child = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference = 'Stop'; " + command + " | Out-Null; Write-Output $env:AGY_HOME"], {
      windowsHide: true, encoding: "utf8", env: { ...process.env, AGY_HOME: undefined },
    });
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout.trim()).toBe("Studio");
  }
  const f = pane();
  try {
    const refused = await f.open(command).then(() => false, () => true);
    expect.soft(hasAccountSelectorAssignment(command)).toBe(true);
    expect.soft(refused).toBe(true);
    expect(f.writes).toEqual([]);
  } finally { await f.host.dispose(); }
}

it("recognizes a provider path", () => checkProviderAssignment("New-Item -Path Env:AGY_HOME -Value Studio"));
it.each([
  "New-Item -Path Env: -Name AGY_HOME -Value Studio",
  "New-Item -Name AGY_HOME -Path Env:\\ -Value Studio",
  "ni Env: -Value Studio -Name:AGY_HOME",
])("recognizes a separate provider name: %s", command => checkProviderAssignment(command));
