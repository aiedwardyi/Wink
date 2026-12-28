import { parentPort, type MessagePort } from "node:worker_threads";

import { boardFiles } from "./board.ts";
import { helperLogs } from "./drivers/antigravity-auth.ts";
import type { FolderCheck } from "./folder-check.ts";
import { unchangedMemoryFiles } from "./memory-sync.ts";

parentPort!.on("message", ({ input, port }: { input: FolderCheck; port: MessagePort }) => {
  try {
    port.postMessage("board" in input ? boardFiles(input.board)
      : "logs" in input ? helperLogs(input)
      : unchangedMemoryFiles(input.folder, input.bot, input.workspace, input.ledger, input));
  } catch {
    port.postMessage(undefined);
  } finally {
    port.close();
  }
});
