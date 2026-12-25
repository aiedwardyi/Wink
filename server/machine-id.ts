// The OS's own id for this PC. The packaged boot and the server are two bundles and share the one ask of a start.
import { readFileSync } from "node:fs";
import { platform } from "node:os";
import { Worker } from "node:worker_threads";

const ASK = `const { parentPort, workerData } = require("node:worker_threads");
parentPort.postMessage(require("node:child_process").execFileSync(...workerData, { encoding: "utf8", stdio: "pipe", timeout: 1_000, windowsHide: true }));`;

/** Off this thread: starting a program alone can hold its thread for most of a second, also with execFile. */
const answerOf = (file: string, args: string[]) => new Promise<string>((resolve, reject) => {
  new Worker(ASK, { eval: true, workerData: [file, args] }).once("message", resolve).once("error", reject);
});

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
