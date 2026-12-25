import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

import { saveConfig } from "./config.ts";
import { claudeToolSummary } from "./drivers/claude.ts";
import { Store } from "./store.ts";
import { captureToolDetail } from "./tool-detail.ts";

setFlagsFromString("--expose-gc");
// SAFETY: with --expose-gc set, a new context gets V8's gc() as a global function.
const gc = runInNewContext("gc") as () => void;
const heapMb = () => {
  gc();
  gc();
  return process.memoryUsage().heapUsed / 2 ** 20;
};

const ROWS = 100;
const command = (row: number) => `echo ${row} ${"word ".repeat(40_000)}`;

it.each([
  ["a new row", false],
  ["a finished row", true],
])("a tool's label on %s does not keep the whole command in memory", (_name, patched) => {
  saveConfig({ features: { toolDetailCapture: true } });
  const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
  const { threadId } = store.createBot({}, { seedMessages: false });
  const tool = (row: number) => {
    // parsed as an engine's frame is, so the text is one plain string
    const input: { command: string } = JSON.parse(JSON.stringify({ command: command(row) }));
    return { name: "Bash", ok: true, summary: claudeToolSummary("Bash", input, "/work"), detail: captureToolDetail({ name: "Bash", input: input.command, command: input.command }) };
  };
  store.appendMessage(threadId, { role: "bot", kind: "activity", tool: tool(0) });
  const before = heapMb();
  for (let row = 1; row <= ROWS; row++) {
    const { id } = store.appendMessage(threadId, { role: "bot", kind: "activity", tool: patched ? { name: "Bash" } : tool(row) });
    if (patched) store.patchMessage(threadId, id, { tool: tool(row) });
  }
  const grown = heapMb() - before;
  expect(store.messagesFor(threadId).at(-1)!.tool!.detail!.input).toMatch(/^echo 100 word word/);
  // the commands are 19 MB together
  expect(grown).toBeLessThan(5);
});
