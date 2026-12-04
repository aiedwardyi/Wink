import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { createInternalRoutes } from "./internal-routes.ts";
import { createMemoryLookup } from "./memory-lookup.ts";
import { Store } from "./store.ts";
import { flushDoneLog, sweepDroppedAsks } from "./task-dropped.ts";
import type { TaskResumePacket } from "./task-state.ts";
import { removeTestData } from "./testing/test-home.ts";
import { memoryHealthOf, workspaceDir } from "./workspace.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });
const DAY = 24 * 60 * 60 * 1000;
const START = new Date(2026, 11, 4, 10, 0).getTime();

const taskPacket = (botId: string, threadId: string, overrides: Partial<TaskResumePacket> = {}): TaskResumePacket => ({
  v: 1, threadId, botId, goal: "Speed up chat open", plan: [], completed: [], evidence: [], artifacts: [], blockers: [],
  nextAction: "", updatedAt: START, updatedBy: "harness", flushReason: "progress", turnsAtWrite: 0, ...overrides,
});

function setup() {
  const store = new Store(selection);
  const bot = store.createBot();
  const said = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Drop the Gemini prewarm, it burns my quota on every chat open." });
  store.writeTaskPacket(taskPacket(bot.id, bot.threadId, {
    instructionId: said.id,
    asks: [{ id: "A1", ask: "Gemini prewarm on chat open", status: "open", at: START - DAY, changedAt: START - DAY }],
    lastAskId: 1,
  }));
  const routes = createInternalRoutes({ store, readOnlyTurn: () => false, taskPacketForWrite: store.taskPacket.bind(store), persistTaskPacket: store.writeTaskPacket.bind(store) } as unknown as Parameters<typeof createInternalRoutes>[0]);
  // the bot's own update_task_state call, through the route it takes
  const update = async (body: object) => {
    const req = new EventEmitter() as IncomingMessage;
    let status = 0;
    const pending = routes.taskState(req, { writeHead(code: number) { status = code; }, getHeader() {}, setHeader() {}, end() {} } as unknown as ServerResponse);
    req.emit("data", JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId, ...body }));
    req.emit("end");
    await pending;
    await flushDoneLog();
    return status;
  };
  // a bot's other notes, so recall weighs words the way it does for a real bot
  mkdirSync(join(workspaceDir(bot.id), "memory"), { recursive: true });
  writeFileSync(join(workspaceDir(bot.id), "memory", "notes.md"), ["- Owner prefers short replies", "- Release notes go out on Fridays", "- The sidebar uses the system font", "- Chat history syncs over Drive", "- Billing runs through Stripe"].join("\n"));
  const log = () => readFileSync(join(workspaceDir(bot.id), "memory", "done-2026-12.md"), "utf8");
  const recall = async (text: string, threadId: string) => {
    const lookup = createMemoryLookup({ dataDir: DATA_DIR, notesPath: () => undefined });
    await lookup.refresh(bot.id);
    return lookup.take(bot.id, threadId, undefined, text).join("\n");
  };
  return { store, bot, said, update, log, recall };
}

describe("done log", () => {
  beforeEach(() => {
    removeTestData(DATA_DIR);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(START);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("writes a dropped ask with the owner's words, and recall finds it later", async () => {
    const { bot, said, update, log, recall } = setup();

    expect(await update({ asks: [{ id: "A1", status: "declined", ref: "burns quota" }] })).toBe(200);

    expect(log()).toBe(`# Done and dropped\n\n- Ask A1 (chat ${bot.threadId.slice(0, 8)}): declined 2026-12-04 10:00 — Gemini prewarm on chat open (burns quota) — owner's last message: "Drop the Gemini prewarm, it burns my quota on every chat open."\n  - by ${bot.name}, msg ${said.id}, chat ${bot.threadId}\n`);
    const row = await recall("Let's do the Gemini prewarm on chat open", "later");
    expect(row).toContain("declined 2026-12-04");
    expect(row).toContain("it burns my quota on every chat open");
  });

  it("never rewrites a line, and recall shows the newest about the same ask", async () => {
    const { bot, update, log, recall } = setup();
    await update({ asks: [{ id: "A1", status: "declined" }] });
    vi.setSystemTime(START + DAY);
    await update({ asks: [{ id: "A1", status: "open" }] });
    await update({ asks: [{ id: "A1", status: "parked", until: "2027-01-05" }] });
    vi.setSystemTime(START + 2 * DAY);
    await update({ asks: [{ id: "A1", status: "done", ref: "PR 2470" }] });

    const lines = log().split("\n").filter((line) => line.startsWith("- "));
    const chat = bot.threadId.slice(0, 8);
    expect(lines.map((line) => line.split(" — ")[0])).toEqual([
      `- Ask A1 (chat ${chat}): declined 2026-12-04 10:00`,
      `- Ask A1 (chat ${chat}): parked until 2027/01/05 2026-12-05 10:00`,
      `- Ask A1 (chat ${chat}): done 2026-12-06 10:00`,
    ]);
    const row = await recall("Is the Gemini prewarm on chat open in?", "later");
    expect(row).toContain("done 2026-12-06 10:00 — Gemini prewarm on chat open (PR 2470)");
    expect(row).not.toContain("declined");
  });

  it("writes finished notes and newly skipped steps once, and leaves questions and repeat saves out", async () => {
    const { store, bot, said, update, log } = setup();
    const plan = [{ step: "Rewrite the parser", status: "skipped" }, { step: "Ship the sidebar fix", status: "done" }];
    await update({ completed_note: "Shipped the sidebar fix in PR 2471", plan });
    await update({ completed_note: "Shipped the sidebar fix in PR 2471", plan });
    const packet = store.taskPacket(bot.threadId)!;
    store.writeTaskPacket({ ...packet, asks: [...packet.asks!, { id: "A2", ask: "Which color?", status: "done", kind: "question", at: START, changedAt: START + 1 }], lastAskId: 2 });
    await flushDoneLog();

    const receipt = `  - by ${bot.name}, msg ${said.id}, chat ${bot.threadId}`;
    expect(log().split("\n").filter(Boolean).slice(1)).toEqual([
      `- Finished 2026-12-04 10:00 (chat ${bot.threadId.slice(0, 8)}) — Shipped the sidebar fix in PR 2471`,
      receipt,
      `- Skipped step 2026-12-04 10:00 (chat ${bot.threadId.slice(0, 8)}) — Rewrite the parser — owner's last message: "Drop the Gemini prewarm, it burns my quota on every chat open."`,
      receipt,
    ]);
  });

  it("drops a month's file whole once it is past the 90-day keep, and the health check never asks for a pointer", () => {
    const memory = join(workspaceDir("bot-1"), "memory");
    mkdirSync(memory, { recursive: true });
    for (const month of ["08", "09"]) writeFileSync(join(memory, `done-2026-${month}.md`), "# Done and dropped\n");

    sweepDroppedAsks(START);

    expect(existsSync(join(memory, "done-2026-08.md"))).toBe(false);
    expect(existsSync(join(memory, "done-2026-09.md"))).toBe(true);
    expect(memoryHealthOf("", ["done-2026-12.md", "launch.md"]).orphans).toEqual(["launch.md"]);
  });
});
