import { parentPort, workerData } from "node:worker_threads";

import { findBootRows, readForMissingIndexes, readUnreadJumps, type BootReadInput } from "./boot-reads.ts";

// SAFETY: startBootReads passes BootReadInput as workerData.
const input = workerData as BootReadInput;
try {
  parentPort!.postMessage({ rows: findBootRows(input) });
} catch (error) {
  parentPort!.postMessage({ error: error instanceof Error ? error.message : String(error) });
}
// after the rows: mail and asks wait for those
try {
  const indexesRead = readForMissingIndexes(input.dataDir);
  const jumps = readUnreadJumps(input.dataDir);
  if (indexesRead || jumps.length) parentPort!.postMessage({ indexesRead, jumps });
} catch (error) {
  console.warn("messages db: could not read for the optional indexes; will retry on next start", error);
}
