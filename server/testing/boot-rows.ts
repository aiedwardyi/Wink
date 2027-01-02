import { findBootRows, type BootReadInput, type BootRows } from "../boot-reads.ts";
import { DATA_DIR } from "../config.ts";

/** What the boot worker would find now, read on the test's own thread. */
export function bootRowsNow(askThreads: string[] = [], dataDir = DATA_DIR, now = Date.now(), reportThreads: string[] = [], paneWakes: BootReadInput["paneWakes"] = { chats: [], deviceId: "" }, roomThreads: string[] = []): BootRows {
  return findBootRows({
    dataDir, now, askThreads, reportThreads, paneWakes, roomThreads,
  });
}
