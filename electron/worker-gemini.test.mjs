import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { geminiKeyInstance } from "../server/gemini-key-mode.ts";
import { createWorkerLaunch } from "../server/worker-launch.ts";
import { terminalEnvironment } from "./terminal-host.mjs";
import { managedWorkerCommand } from "./terminal-worker.mjs";

it.each([true, false])("scopes the selected Gemini key to agy with account routing %s", async enabled => {
  const turn = { instanceId: "claude", driverKind: "claudeAgent" };
  const apiKey = "fixture-studio-key";
  for (const chatAuth of ["login", "key"]) {
    const base = geminiKeyInstance({ gemini: { chatAuth, apiKey } }, {});
    const launch = createWorkerLaunch({ enabled: () => enabled, geminiKeyMode: () => chatAuth === "key", resolveWorkerTurn: () => turn,
      bases: () => ({ antigravity: { driver: "antigravityAgent", ...base } }), available: () => true, usage: async () => ({}) });
    const environment = { GEMINI_API_KEY: "unrelated", OTHER_API_KEY: "other" };
    const prepared = await launch({ botId: "bot", command: "agy -i task", unrouted: !enabled, environment });
    if (enabled || chatAuth === "key") expect(prepared?.kind).toBe("managed");
    const worker = prepared ?? { args: ["-i", "task"], environment: terminalEnvironment(environment) };
    const win = process.platform === "win32";
    const probe = "console.log(JSON.stringify([process.argv.slice(1),process.env.GEMINI_API_KEY,process.env.OTHER_API_KEY]))";
    const line = managedWorkerCommand({ ...worker, executable: process.execPath, args: ["-e", probe, "--", ...worker.args] }, {}, process.platform);
    expect(JSON.stringify([line, worker.line, worker.session])).not.toContain(apiKey);
    const output = execFileSync(win ? "powershell.exe" : "/bin/sh", win
      ? ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from("$ProgressPreference = 'SilentlyContinue'; " + line + "; if ($env:GEMINI_API_KEY) { throw 'key left in shell' }", "utf16le").toString("base64")]
      : ["-c", line + '; test -z "$GEMINI_API_KEY"'], { env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, PATHEXT: process.env.PATHEXT, PSModuleAnalysisCachePath: process.env.PSModuleAnalysisCachePath, ...worker.environment }, encoding: "utf8", windowsHide: true });
    const [args, key, other] = JSON.parse(output);
    expect(key).toBe(chatAuth === "key" ? apiKey : null);
    expect(other).toBeNull();
    expect(args).toEqual(chatAuth === "key" ? ["--settings", '{"modelProvider":"gemini"}', "-i", "task"] : ["-i", "task"]);
  }
});
