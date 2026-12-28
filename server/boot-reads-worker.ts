import { parentPort, workerData } from "node:worker_threads";

import { findBootRows, readForMissingIndexes, readUnreadJumps, type BootReadInput } from "./boot-reads.ts";

// SAFETY: startBootReads passes BootReadInput as workerData.
const input = workerData as BootReadInput;
try {
  const { reports } = findBootRows(input, (part) => parentPort!.postMessage(part));
  parentPort!.postMessage({ reports });
} catch (error) {
  parentPort!.postMessage({ error: error instanceof Error ? error.message : String(error) });
}
// after the rows: mail and asks wait for those
try {
  // each chat by itself: one in use is free before the older ones are read
  for (const jumps of readUnreadJumps(input.dataDir)) parentPort!.postMessage({ jumps });
  parentPort!.postMessage({});
  if (readForMissingIndexes(input.dataDir)) parentPort!.postMessage({ indexesRead: true });
} catch (error) {
  console.warn("messages db: could not read where older chats branch or for the optional indexes; will retry on next start", error);
}
