import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { runtimeErrorTool } from "./chat-error.ts";
import { refreshCodexPromo } from "./codex-promo.ts";
import type { RuntimeEvent } from "./contracts.ts";
import type { Message } from "./store.ts";
import { INCOMPLETE_LOG_MESSAGE } from "./harness/bus.ts";

const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
const branch = source.split('case "runtime.error":')[1].split('case "thread.token-usage.updated":')[0];
const javascript = ts.transpileModule(`switch (event.type) { case "runtime.error": ${branch} }`, {
  compilerOptions: { target: ts.ScriptTarget.ESNext },
}).outputText;

function errorRow(event: Extract<RuntimeEvent, { type: "runtime.error" }>) {
  const rows: Message[] = [];
  const run = new Function("event", "unreadTurns", "store", "pushMessage", "bot", "reportServerFailure", "terminalBridgeAccess", "INCOMPLETE_LOG_MESSAGE", "runtimeErrorTool", "accounts", "refreshCodexPromo", "usageBoard", "roomThreadId", "speaker", "paneNoteTurnThreads", "turnOwnerId", "paneWake", "profileSyncSettings", javascript);
  run(event, { start() {} }, { messagesFor: () => [], rowMark: () => ({ count: 0 }) }, (row: Message) => rows.push(row), null, () => {}, null, INCOMPLETE_LOG_MESSAGE, runtimeErrorTool, new Map(), refreshCodexPromo, { touch() {} }, "chat", undefined, new Set(), undefined, { errorRow: (_owner: undefined, _thread: string, write: () => unknown) => write() }, { deviceId: "pc-a" });
  return rows[0];
}

describe("folder error rows", () => {
  it("carries the full missing path beside setup and sign-in metadata", () => {
    const folder = `C:\\projects\\${"long-".repeat(60)}\\missing`;
    const event = { type: "runtime.error", message: `Project folder not found: \`${folder}\`.`, folder, setup: false, signIn: false } as Extract<RuntimeEvent, { type: "runtime.error" }>;
    expect(errorRow(event).tool).toMatchObject({ folder, ok: false, setup: false, signIn: false });
  });
});
