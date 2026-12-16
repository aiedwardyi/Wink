import fs from "node:fs";
import path from "node:path";
import { WORKER_HOST_PROTOCOL } from "./worker-host-protocol.mjs";

// Windows can report the PID gone before it releases the host's exclusive handle.
export function hostLockReleased(root) {
  try {
    fs.closeSync(fs.openSync(path.join(root, "data", `v${WORKER_HOST_PROTOCOL}`, "host.lock"), "r"));
    return true;
  } catch (error) {
    if (error.code === "EBUSY") return false;
    throw error;
  }
}
