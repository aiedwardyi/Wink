import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { hasUnfinishedTaskWork, isCompletedTaskRecord } from "../shared/task-resume.ts";
import { callTaskContext } from "./call-context.ts";
import { createInternalRoutes } from "./internal-routes.ts";
import type { BotRecord, Store } from "./store.ts";
import { clearTaskBlockers, recordTaskBlocker, recordTaskCompletion, recordTaskInstruction, seedTaskResumePacket } from "./task-state-fold.ts";
import { readTaskResumePacket, writeTaskResumePacket, type TaskResumePacket } from "./task-state.ts";

// Run the production request.resolved block without booting the server.
const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const resolvedStart = source.indexOf("      const packet = turnOwnerId ? taskPacketForWrite(roomThreadId) : null;", source.indexOf('    case "request.resolved": {'));
const resolvedEnd = source.indexOf("      break;", resolvedStart);
if (resolvedStart < 0 || resolvedEnd < resolvedStart) throw new Error("Missing request.resolved section");
const onResolved = new Function(`${ts.transpileModule(`function run(scope) { with (scope) {
  const roomThreadId = event.threadId;
  ${source.slice(resolvedStart, resolvedEnd)}
} }`, { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.None } }).outputText}\nreturn run;`)();

const bot = { id: "scout", threadId: "t1", name: "Scout" } as BotRecord;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "task-blockers-"));
  writeTaskResumePacket(seedTaskResumePacket({ threadId: "t1", botId: "scout", text: "Finish the ferry permit.", messageId: "m1", now: 1, turnsAtWrite: 0 }), { dir });
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const saved = () => readTaskResumePacket("t1", { dir })!;
const persist = (packet: TaskResumePacket) => writeTaskResumePacket(packet, { dir });

async function write(blockers: Array<{ kind: string; note: string }>) {
  const route = createInternalRoutes({
    store: {
      bot: (id: string) => (id === bot.id ? bot : undefined),
      conversationForBot: () => ({}),
      taskByThread: () => undefined,
      groupTaskByThread: () => undefined,
    } as unknown as Store,
    taskPacketForWrite: () => saved(),
    persistTaskPacket: persist,
    readOnlyTurn: () => false,
  } as unknown as Parameters<typeof createInternalRoutes>[0]);
  let status = 0;
  const res = { writeHead(code: number) { status = code; }, end() {} } as unknown as ServerResponse;
  const req = new EventEmitter() as IncomingMessage;
  const pending = route.taskState(req, res);
  req.emit("data", JSON.stringify({ fromBotId: "scout", fromThreadId: "t1", blockers }));
  req.emit("end");
  await pending;
  expect(status).toBe(200);
}

const settle = (reply: string) => persist(recordTaskCompletion(saved(), { ok: true, reply, messageId: "m2", now: 10 }));

describe("task blockers", () => {
  it("resolves one room card without clearing another member's saved request", () => {
    const question = { kind: "input", note: "Which branch?", request: true, cardId: "q", now: 5 } as const;
    const approval = { kind: "approval", note: "Read files", request: true, cardId: "a", now: 6 } as const;
    persist(recordTaskBlocker(recordTaskBlocker(saved(), question), approval));
    onResolved({
      turnOwnerId: "scout", member: {}, messageId: "q",
      event: { threadId: "t1", eventId: "e2", requestId: "r1" },
      taskPacketForWrite: saved, persistTaskPacket: persist, clearTaskBlockers, eventTime: () => 7,
    });
    expect(saved().blockers).toEqual([{ kind: "approval", note: "Read files", request: true, cardId: "a" }]);
  });

  it("keeps an input blocker the bot saved when its turn ends still waiting", async () => {
    await write([{ kind: "input", note: "Waiting for the signed ferry permit." }]);
    settle("I still need the signed ferry permit before I can continue.");

    expect(saved().blockers).toEqual([{ kind: "input", note: "Waiting for the signed ferry permit." }]);
    expect(callTaskContext(bot, () => saved())).toMatch(/1 blockers\.\n- blocker input: "Waiting for the signed ferry permit\."/);
    expect(isCompletedTaskRecord(saved())).toBe(false);
    expect(hasUnfinishedTaskWork(saved())).toBe(true);
  });

  it("keeps a login blocker the bot saved when its turn ends", async () => {
    await write([{ kind: "login", note: "A login is still needed." }]);
    settle("I am still waiting.");

    expect(saved().blockers).toEqual([{ kind: "login", note: "A login is still needed." }]);
  });

  it("clears the requests a turn raised when it ends", () => {
    persist(recordTaskBlocker(saved(), { kind: "input", note: "Which branch?", request: true, now: 5 }));
    persist(recordTaskBlocker(saved(), { kind: "approval", note: "Publish the reply", now: 6 }));
    expect(saved().blockers).toEqual([{ kind: "input", note: "Which branch?", request: true }, { kind: "approval", note: "Publish the reply" }]);
    settle("Done.");

    expect(saved().blockers).toEqual([]);
    expect(isCompletedTaskRecord(saved())).toBe(true);
  });

  it("drops a saved input blocker once the user answers", async () => {
    await write([{ kind: "input", note: "Waiting for the signed ferry permit." }, { kind: "login", note: "A login is still needed." }]);
    settle("I still need the signed ferry permit.");
    const answered = recordTaskInstruction(saved(), { text: "Here is the signed permit.", messageId: "m3", now: 20 });

    expect(answered.blockers).toEqual([{ kind: "login", note: "A login is still needed." }]);
  });

  it("keeps a saved input blocker when a card is answered mid-turn", async () => {
    await write([{ kind: "input", note: "Waiting for the signed ferry permit." }]);
    persist(recordTaskBlocker(saved(), { kind: "approval", note: "Bash: git status", request: true, now: 5 }));
    persist(recordTaskBlocker(saved(), { kind: "input", note: "Which branch?", request: true, now: 6 }));
    onResolved({
      turnOwnerId: "scout", member: undefined, messageId: null,
      event: { threadId: "t1", eventId: "e2", requestId: "r1", behavior: "allow", source: "auto" },
      taskPacketForWrite: () => saved(),
      persistTaskPacket: persist,
      clearTaskBlockers,
      eventTime: () => 7,
    });

    expect(saved().blockers).toEqual([{ kind: "input", note: "Waiting for the signed ferry permit." }]);
    settle("I still need the signed ferry permit before I can continue.");
    expect(saved().blockers).toEqual([{ kind: "input", note: "Waiting for the signed ferry permit." }]);
    expect(isCompletedTaskRecord(saved())).toBe(false);
  });
});
