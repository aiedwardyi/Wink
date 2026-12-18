// A routine run keeps one card across a restart, even when the card was written but its key never reached the routine file.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import { RoutineManager, routineRunCard, type RoutineRun } from "./routines.ts";
import { Store } from "./store.ts";

const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
const parsed = ts.createSourceFile("index.ts", source, ts.ScriptTarget.Latest, true);
const fn = (name: string) => {
  const node = parsed.statements.find((n) => ts.isFunctionDeclaration(n) && n.name?.text === name);
  if (!node) throw new Error(`function '${name}' not found in index.ts - was it renamed?`);
  return node.getText(parsed);
};

function syncFor(store: Store) {
  const js = ts.transpileModule(
    [fn("routineSourceOwner"), fn("routineRunFallbackText"), fn("syncRoutineRunToSource"), "return syncRoutineRunToSource;"].join("\n"),
    { compilerOptions: { target: ts.ScriptTarget.ESNext } },
  ).outputText;
  return new Function("store", "routineRunCard", "profileSyncSettings", js)(store, routineRunCard, { deviceId: "maus" }) as (run: RoutineRun) => { threadId: string; messageId: string } | null;
}

it.each([["missing", undefined], ["stale", "gone"]])("restart recovery patches the run's card when its key is %s", (_name, cardMessageId) => {
  const choose = () => ({ instanceId: "claude", model: "opus" });
  const warm = new Store(choose);
  const bot = warm.createBot({ name: "Pokkey" }, { seedMessages: false })!;
  const run = { id: `run-${_name}`, routineId: "r", routineName: "Check", prompt: "Check in", botId: bot.id, runOn: "maus", scheduledFor: 1, createdAt: 1, status: "running", sourceThreadId: bot.threadId, cardMessageId } as RoutineRun;
  warm.appendMessage(bot.threadId, { role: "bot", kind: "routine.run", text: "Routine “Check” running", routineRun: routineRunCard(run) });
  // the card was committed, then Wink died before the routine file saved its key
  const file = join(DATA_DIR, `routines-${_name}.json`);
  writeFileSync(file, JSON.stringify({ version: 1, routines: [], runs: [run] }));

  const cold = new Store(choose);
  const sync = syncFor(cold);
  const routines = new RoutineManager({ file, onRunChanged: sync } as never);
  const cards = () => cold.messagesFor(bot.threadId).filter((m) => m.routineRun?.runId === run.id).map((m) => m.routineRun!.status);
  expect(routines.listRuns()[0]!.status).toBe("failed");
  expect(cards()).toEqual(["failed"]);
  expect(cold.bot(bot.id)!.unread).toBe(true);

  // replaying the same state after the user read the chat leaves it read
  cold.patchBot(bot.id, { unread: false });
  sync(routines.listRuns()[0]!);
  expect(cards()).toEqual(["failed"]);
  expect(cold.bot(bot.id)!.unread).toBe(false);
});
