import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";

import { createTerminalHost } from "../electron/terminal-host.mjs";
import { hasAccountSelectorAssignment } from "../electron/worker-selector.mjs";
import { createAccountNames } from "./account-names.ts";
import { AccountService } from "./accounts.ts";
import { createFixtureHome } from "./testing/test-home.ts";
import { createWorkerLaunch } from "./worker-launch.ts";
import { createWorkerTurns } from "./worker-turn.ts";

async function pane(enabled: boolean, platform = "win32") {
  const root = createFixtureHome("review3-selector-");
  const bases = { antigravity: { driver: "antigravityAgent" } };
  const accounts = new AccountService(root, () => bases);
  const names = createAccountNames(root);
  if (enabled) {
    const studio = await accounts.identify((await accounts.add("antigravity")).id, "studio");
    names.sync(accounts.list());
    names.setNickname(studio.id, "Studio");
  }
  const turns = createWorkerTurns();
  turns.capture("bot", "thread", { instanceId: "codex", driverKind: "codex" });
  const workerLaunch = createWorkerLaunch({
    enabled: () => accounts.snapshot.length > 0, bases: () => bases, accounts: () => accounts.snapshot,
    resolveWorkerTurn: turns.resolveWorkerTurn, nameOf: names.nameOf, available: () => true, usage: async () => ({}),
  });
  const writes: string[] = [];
  const owner = { id: 1, isDestroyed: () => false, send() {} };
  const options = {
    authorize() {}, owner: () => owner, resolveCwd: async () => root, workerLaunch, workerAccountsEnabled: enabled,
    platform, setPriority() {}, freeMemory: () => 1024 ** 4,
    loadPty: () => ({ spawn: () => ({ onData() {}, onExit() {}, write(s: string) { writes.push(s); }, resize() {}, kill() {} }) }),
  };
  return { host: createTerminalHost(options), writes };
}

function powershell(command: string) {
  const stub = "function Show-LaunchInput { Write-Output ('[' + $env:AGY_HOME + ']' + $args[1]) }\n";
  const child = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    stub + command.replace("agy -i", "Show-LaunchInput -i")], {
    windowsHide: true, encoding: "utf8", timeout: 6_000, env: { ...process.env, AGY_HOME: "" },
  });
  expect(child.status, child.stderr).toBe(0);
  return child.stdout.trim().replaceAll("\r", "");
}

const file = "$env:AGY_CLI_FORCE_FILE_TOKEN_STORAGE='true'; ";
it("refuses the simple prefix, braced selector and quoted path in an existing pane", async () => {
  const { host, writes } = await pane(true);
  try {
    const id = await host.openForBot("bot", { label: "Shell" });
    for (const prefix of ["$env:AGY_HOME='Studio'", "${env:AGY_HOME} = 'Studio'", "Set-Item -Path 'Env:AGY_HOME' -Value Studio"]) {
      await expect(host.sendBot("bot", { ...id, text: file + prefix + "; agy -i task\r" })).rejects.toThrow();
    }
    expect(writes).toEqual([]);
  } finally { await host.dispose(); }
});

it.each([
  ["quoted cmdlet", "& 'Set-Item' -LiteralPath 'Env:AGY_HOME' -Value Studio; agy -i task"],
  ["parameter with colon", "Set-Item -Path:Env:AGY_HOME -Value Studio; agy -i task"],
  ["trailing backslash", '$dir="C:\\work\\"; $env:AGY_HOME="Studio"; agy -i task'],
  ["here-string", "$note=@'\nWhat's next?\n'@\n$env:AGY_HOME='Studio'; agy -i task"],
  ["continued line", "$env:AGY_HOME `\n = 'Studio'; agy -i task"],
  ["expandable string", '$note="$($env:AGY_HOME=\'Studio\')"; agy -i task'],
])("blocks an unresolved Studio launch after a storage prefix, %s", async (_name, suffix) => {
  const line = file + suffix;
  expect(powershell(line)).toBe("[Studio]task");
  const { host, writes } = await pane(true);
  try {
    const id = await host.openForBot("bot", { label: "Shell" });
    await host.sendBot("bot", { ...id, text: line + "\r" }).catch(() => {});
    expect(writes).toEqual([]);
  } finally { await host.dispose(); }
});

it.each([
  "env 'AGY_HOME=Studio' agy -i task",
  "export 'AGY_HOME=Studio'; agy -i task",
  "OTHER=ok env AGY_HOME=Studio agy -i task",
])("refuses unresolved POSIX selectors after removing the last account, %s", async line => {
  const child = spawnSync("C:/Program Files/Git/bin/bash.exe", ["--noprofile", "--norc", "-c",
    line.replace("agy -i task", "/usr/bin/printenv AGY_HOME")], { windowsHide: true, encoding: "utf8", timeout: 6_000 });
  expect(child.status, child.stderr).toBe(0);
  expect(child.stdout.trim()).toBe("Studio");
  const { host, writes } = await pane(false, "linux");
  try {
    await host.openForBot("bot", { label: "Task", command: line }).catch(() => {});
    expect(writes).toEqual([]);
  } finally { await host.dispose(); }
});

it.each([
  ["agy -i 'Explain AGY_HOME'", "Explain AGY_HOME"],
  ["agy -i 'Explain $env:AGY_HOME=Studio'", "Explain $env:AGY_HOME=Studio"],
  ["agy -i `$env:AGY_HOME=Studio", "$env:AGY_HOME=Studio"],
  ["agy -i @'\nWhat's wrong with this line?\n$env:AGY_HOME='Studio'\n'@", "What's wrong with this line?\n$env:AGY_HOME='Studio'"],
])("accepts a literal prompt on the first account, %s", async (command, expected) => {
  expect(powershell(command)).toBe("[]" + expected);
  const { host, writes } = await pane(false);
  try {
    await host.openForBot("bot", { label: "Prompt", command });
    expect(writes.join("").replaceAll("\r", "\n").trim()).toContain(command);
  } finally { await host.dispose(); }
});

it("recognizes simple POSIX prefixes", () => {
  for (const prefix of ["env AGY_HOME=Studio", "export AGY_HOME='Studio';", "OTHER=ok AGY_HOME=Studio"]) {
    expect(hasAccountSelectorAssignment(prefix + " agy -i task")).toBe(true);
  }
});

it.each([
  "$env:CODEX_HOME='x'; codex task",
  "CODEX_HOME=x codex task",
  "set CODEX_HOME=x&& codex",
  "rg 'CODEX_HOME' src; Set-Item Env:OTHER,Env:GROK_HOME x",
  "[Environment]::SetEnvironmentVariable('CODEX_HOME', 'x')",
])("recognizes a worker home assignment in %s", command => {
  expect(hasAccountSelectorAssignment(command)).toBe(true);
});

it.each([
  'rg "mentions AGY_HOME" src',
  "rg '$env:CODEX_HOME' src",
  "git grep -F CODEX_HOME",
  "git log | Select-String 'CLAUDE_CONFIG_DIR'",
  "&rg GROK_HOME src",
])("ignores a search argument in %s", command => {
  expect(hasAccountSelectorAssignment(command)).toBe(false);
});
