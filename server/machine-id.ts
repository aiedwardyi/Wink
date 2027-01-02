// The OS's own id for this PC. The packaged boot and the server are two bundles and share the one ask of a start.
import { readFileSync } from "node:fs";
import { platform } from "node:os";
import { Worker } from "node:worker_threads";

const ASK = `const { parentPort, workerData } = require("node:worker_threads");
require("node:child_process").execFile(...workerData, (error, stdout) => { if (error) throw error; parentPort.postMessage(stdout); }).stdin.end();`;

/** Off this thread: starting a program alone can hold its thread for most of a second, also with execFile. */
export const answerOf = (file: string, args: string[], timeout = 1_000) => new Promise<string>((resolve, reject) => {
  new Worker(ASK, { eval: true, workerData: [file, args, { encoding: "utf8", timeout, windowsHide: true }] }).once("message", resolve).once("error", reject);
});

export async function readBootId(): Promise<string | undefined> {
  try {
    switch (platform()) {
      case "win32":
        return (await answerOf("reg.exe", ["query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Memory Management\\PrefetchParameters", "/v", "BootId", "/reg:64"]))
          .match(/\bBootId\s+REG_DWORD\s+(0x[0-9a-f]+)/i)?.[1];
      case "darwin":
        return (await answerOf("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"])).trim() || undefined;
      case "linux":
        return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || undefined;
    }
  } catch {
    return undefined;
  }
}

export async function readOsMachineId(): Promise<string | undefined> {
  let value: string | undefined;
  try {
    switch (platform()) {
      case "win32":
        value = (await answerOf("reg.exe", ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid", "/reg:64"]))
          .match(/\bMachineGuid\s+REG_SZ\s+(\S+)/i)?.[1];
        break;
      case "darwin":
        value = (await answerOf("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"]))
          .match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/)?.[1];
        break;
      case "linux":
        value = readFileSync("/etc/machine-id", "utf8").trim();
        break;
    }
  } catch {
    return undefined;
  }
  const id = value?.replaceAll("-", "").toLowerCase();
  return id && /^[0-9a-f]{32}$/.test(id) && !/^0+$/.test(id) ? id : undefined;
}

const SLOT = Symbol.for("wink.osMachineId");
const shared = globalThis as typeof globalThis & { [SLOT]?: Promise<string | undefined> };
export const osMachineId = shared[SLOT] ??= readOsMachineId();
