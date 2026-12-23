import { expect, it } from "vitest";
import { createTerminalHost } from "../electron/terminal-host.mjs";
import { listedRuns, rosterLabels } from "../src/lib/worker-runs.ts";
import { createFixtureHome } from "./testing/test-home.ts";
import { createWorkerLaunch } from "./worker-launch.ts";

it("lists a Windows Claude helper launched from Program Files and hides a script", async () => {
  const root = createFixtureHome("worker-roster-");
  const writes: string[] = [];
  const owner = { id: 1, isDestroyed: () => false, send() {} };
  const options = {
    authorize() {}, owner: () => owner, resolveCwd: async () => root,
    platform: "win32", freeMemory: () => 16 * 1024 ** 3, setPriority() {},
    workerAccountsEnabled: false,
    workerLaunch: createWorkerLaunch({
      enabled: () => false, bases: () => ({ claude: { driver: "claudeAgent" } }),
      resolveWorkerTurn: () => undefined, available: () => true, usage: async () => ({}),
    }),
    loadPty: () => ({ spawn: () => ({
      onData() {}, onExit() {}, write(data: string) { writes.push(data); }, resize() {}, kill() {},
    }) }),
  };
  const host = createTerminalHost(options) as ReturnType<typeof createTerminalHost> & {
    paneLabels(ids: Record<string, string[]>, scripts: Record<string, boolean>): Record<string, string[]>;
  };
  try {
    const open = (label: string, command: string) => host.openForBot("bot", { label, command });
    const direct = await open("Review | Opus 5.5 | high", "claude --model opus 'Review the change'");
    const script = await open("Check | script", "Write-Output 'ready'");
    const command = String.raw`& "C:\Program Files\Claude\claude.exe" --model opus 'Check the change'`;
    const quoted = await open("Verify | Opus 5.5 | high", command);
    expect(writes.join("")).toContain(command);

    const ids: Record<string, string[]> = {};
    const scripts: Record<string, boolean> = {};
    const labels = host.paneLabels(ids, scripts);
    expect(ids.bot).toEqual([direct.sessionId, script.sessionId, quoted.sessionId]);
    expect(labels.bot[2]).toBe("Verify | Opus 5.5 | high");
    const panes = ids.bot.map((sessionId, i) => ({ sessionId, label: labels.bot[i], script: scripts[sessionId] }));
    const shown = listedRuns([], new Set(ids.bot), rosterLabels(panes)).map(({ run }) => run.sessionId);
    expect(shown.filter(id => id === direct.sessionId)).toHaveLength(1);
    expect(shown).not.toContain(script.sessionId);
    expect(shown.filter(id => id === quoted.sessionId)).toHaveLength(1);
  } finally {
    await host.dispose();
  }
});
