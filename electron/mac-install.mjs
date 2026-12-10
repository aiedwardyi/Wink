import { spawn as nodeSpawn } from "node:child_process";
import { homedir } from "node:os";

// An app opened from Finder starts with only the system PATH; the installers need curl and a shell, some also Homebrew's tools.
const SYSTEM_PATH = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
// As long as the install tile waits for an install.
const LIMIT_MS = 10 * 60_000;

/** The install alone: Wink signs in itself once it finishes. */
export function macInstallScript(command) {
  // Without pipefail a failed download pipes nothing into the shell, which then reads as a finished install.
  return `set -o pipefail\nexport PATH="$HOME/.local/bin:$HOME/.grok/bin:$PATH"\n${command}`;
}

export function macInstallEnv(driverKind, env = process.env) {
  const path = [...new Set([...(env.PATH ?? "").split(":"), ...SYSTEM_PATH].filter(Boolean))].join(":");
  const child = { ...env, HOME: env.HOME || homedir(), PATH: path };
  // The Codex installer otherwise ends by asking "Start Codex now?" and, on a yes, runs Codex with no terminal.
  if (driverKind === "codex") child.CODEX_NON_INTERACTIVE = "1";
  return child;
}

/** Run an engine install inside Wink, with no window: true once it finished, false when it failed, null when it could not start. */
export function runMacInstall({ command, driverKind }, { spawn = nodeSpawn, env = macInstallEnv(driverKind), shell = "/bin/bash", limitMs = LIMIT_MS } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      // Its own session and no stdin, so no installer can find a terminal to ask a question on.
      child = spawn(shell, ["-c", macInstallScript(command)], { cwd: env.HOME, env, stdio: ["ignore", "pipe", "pipe"], detached: true, windowsHide: true });
    } catch (error) {
      console.error("[engine-install] install did not start:", error);
      resolve(null);
      return;
    }
    let started = false;
    let tail = "";
    const keep = (chunk) => { tail = (tail + chunk).slice(-2000); };
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    const timer = setTimeout(() => {
      try { process.kill(-child.pid, "SIGTERM"); } catch { child.kill?.("SIGTERM"); }
    }, limitMs);
    timer.unref?.();
    const finish = (result) => {
      clearTimeout(timer);
      resolve(result);
    };
    child.once("spawn", () => { started = true; });
    child.once("error", (error) => {
      console.error("[engine-install] install did not run:", error);
      finish(started ? false : null);
    });
    // exit, not close: a helper the installer leaves running may hold the output pipes open.
    child.once("exit", (code, signal) => {
      if (code !== 0) console.error(`[engine-install] install exited ${code ?? signal}:`, tail.trim());
      child.stdout?.destroy?.();
      child.stderr?.destroy?.();
      finish(code === 0);
    });
  });
}
