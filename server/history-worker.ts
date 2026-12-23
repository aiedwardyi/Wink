import { constants, setPriority } from "node:os";
import { scanHistory, type ScanInput } from "./history-scan.ts";

// A process, so lowering its priority can never lower the server's.
try { setPriority(0, constants.priority.PRIORITY_LOW); } catch { /* Chunk pacing still applies. */ }
process.once("message", (input: ScanInput) => {
  try {
    const rows = scanHistory(input);
    process.send?.(rows, () => process.disconnect?.());
  } catch {
    // Parse and filesystem errors can contain transcript fragments or paths.
    process.exitCode = 1;
    process.disconnect?.();
  }
});
