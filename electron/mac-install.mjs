import { spawn as nodeSpawn } from "node:child_process";
import { homedir } from "node:os";

const SYSTEM_PATH = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];

export function runMacInstall({ command, driverKind }, { spawn = nodeSpawn, env = process.env, shell = "/bin/bash" } = {}) {
  const path = [...new Set([...(env.PATH ?? "").split(":"), ...SYSTEM_PATH].filter(Boolean))].join(":");
  const childEnv = { ...env, HOME: env.HOME || homedir(), PATH: path };
  if (driverKind === "codex") childEnv.CODEX_NON_INTERACTIVE = "1";
  const script = `set -o pipefail
export PATH="$HOME/.local/bin:$HOME/.grok/bin:$PATH"
${command}`;
  return new Promise((resolve) => {
    // A separate session keeps installers from waiting for input on a controlling terminal.
    const child = spawn(shell, ["-c", script], {
      cwd: childEnv.HOME, env: childEnv, stdio: "ignore", detached: true, windowsHide: true,
    });
    child.once("error", () => resolve(false));
    child.once("exit", (code) => resolve(code === 0));
  });
}
