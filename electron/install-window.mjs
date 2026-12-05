import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The file an install window keeps its PID and title in while its script runs. */
export const installMarker = (dir, instanceId) => join(dir, `wink-install-${instanceId}.txt`);

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/** Brings a running install window forward; false when none runs, so the caller opens one. */
export function focusInstallWindow(marker, { read = readFileSync, isAlive = alive, run = execFile } = {}) {
  let pid, title;
  try {
    [pid, title = ""] = read(marker, "utf8").split(/\r?\n/);
  } catch {
    return false;
  }
  if (!/^\d+$/.test(pid) || !isAlive(Number(pid))) return false;
  // Windows Terminal hosts the shell without a window of its own, so the title is the fallback.
  run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "$shell = New-Object -ComObject WScript.Shell; if (-not $shell.AppActivate([int]$env:WINK_PID)) { [void]$shell.AppActivate($env:WINK_TITLE) }"],
    { windowsHide: true, env: { ...process.env, WINK_PID: pid, WINK_TITLE: title } }, () => {});
  return true;
}
