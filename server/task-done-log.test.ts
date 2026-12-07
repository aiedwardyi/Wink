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
import { setMyRoomBotTurn } from "./rooms/joined.ts";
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
  const update = async (body: object, threadId = bot.threadId) => {
    const req = new EventEmitter() as IncomingMessage;
    let status = 0;
    const pending = routes.taskState(req, { writeHead(code: number) { status = code; }, getHeader() {}, setHeader() {}, end() {} } as unknown as ServerResponse);
    req.emit("data", JSON.stringify({ fromBotId: bot.id, fromThreadId: threadId, ...body }));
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
  // a chat of this bot's other than its 1:1, holding one open ask the given message asked for
  const otherChat = (threadId: string, message: Parameters<Store["appendMessage"]>[1], ask: string) => {
    const said = store.appendMessage(threadId, message);
    store.writeTaskPacket(taskPacket(bot.id, threadId, { instructionId: said.id, asks: [{ id: "A1", ask, status: "open", at: START - DAY, changedAt: START - DAY }], lastAskId: 1 }));
  };
  return { store, bot, said, update, log, recall, otherChat };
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

  it("dates a row by its own stamp, so a close later the same day wins over an owner's quoted day", async () => {
    const { update, recall } = setup();
    await update({ asks: [{ id: "A1", status: "parked", until: "2026-12-20" }] });
    vi.setSystemTime(START + 2 * 60 * 60 * 1000);
    await update({ asks: [{ id: "A1", status: "declined", ref: "burns quota" }] });
    vi.setSystemTime(START + 5 * 60 * 60 * 1000);
    await update({ asks: [{ id: "A1", status: "done", ref: "PR 2470" }] });

    const row = await recall("Is the Gemini prewarm on chat open in?", "later");
    expect(row).toContain("done 2026-12-04 15:00 — Gemini prewarm on chat open (PR 2470)");
    expect(row).not.toContain("declined");
    expect(row).not.toContain("parked");
  });

  it("quotes only the words the owner typed, never a long paste or an attachment's tag", async () => {
    const { store, bot, update, log } = setup();
    const paste = '<pasted-text index="1">\nFrom: Dana Kim\nSkip the billing migration, my bonus depends on it.\n</pasted-text>';
    const say = (text: string) => {
      const said = store.appendMessage(bot.threadId, { role: "user", kind: "text", text });
      store.writeTaskPacket({ ...store.taskPacket(bot.threadId)!, instructionId: said.id });
    };
    say(`Drop this then.\n\n${paste}\n<attached-image name="shot.png" path="attachments/1f0c.png">`);
    await update({ asks: [{ id: "A1", status: "declined", ref: "finance said no" }] });
    vi.setSystemTime(START + DAY);
    await update({ asks: [{ id: "A1", status: "open" }] });
    say(paste);
    await update({ asks: [{ id: "A1", status: "declined", ref: "finance said no" }] });

    const entries = log().split("\n").filter((line) => line.startsWith("- Ask"));
    expect(entries.map((line) => line.split(" — ").slice(2).join(" — "))).toEqual([`owner's last message: "Drop this then."`, ""]);
    expect(log()).not.toContain("bonus");
  });

  it("shows the newest line's state when recall hides that line, never an older line's", async () => {
    const { store, bot, update, recall } = setup();
    await update({ asks: [{ id: "A1", status: "done", ref: "PR 2470" }] });
    vi.setSystemTime(START + 5 * 60 * 60 * 1000);
    const said = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Revert the Gemini prewarm, it costs too many tokens on every chat open." });
    store.writeTaskPacket({ ...store.taskPacket(bot.threadId)!, instructionId: said.id });
    await update({ asks: [{ id: "A1", status: "declined", ref: "reverted, see https://github.com/abcdefghij/Wink/pull/2475" }] });

    const row = await recall("Is the Gemini prewarm on chat open in?", "later");
    expect(row).toContain(`- Ask A1 (chat ${bot.threadId.slice(0, 8)}): declined 2026-12-04 15:00 — Gemini prewarm on chat open`);
    expect(row).not.toContain("done 2026-12-04");
    expect(row).not.toMatch(/tokens|reverted|github/);
  });

  it("logs nothing from a joined room", async () => {
    const { store, bot, update, log, otherChat } = setup();
    const room = store.createTask(bot.id, "Room task", false)!;
    setMyRoomBotTurn("room-1", "seat-1", room.threadId, 1);
    otherChat(room.threadId, { role: "user", kind: "text", text: "Dana here: skip the billing migration.", guest: true }, "Billing migration");

    await update({ asks: [{ id: "A1", status: "declined", ref: "finance said no" }], completed_note: "Told the room the migration is off" }, room.threadId);

    expect(existsSync(join(workspaceDir(bot.id), "memory", "done-2026-12.md"))).toBe(false);
    await update({ asks: [{ id: "A1", status: "declined" }] });
    expect(log()).not.toContain("Billing migration");
  });

  it("logs a local group's work, quoting only what the owner typed", async () => {
    const { store, bot, update, log, otherChat } = setup();
    const other = store.createBot();
    const group = store.createGroup("Launch room", [bot.id, other.id]);
    otherChat(group.threadId, { role: "user", kind: "text", text: "Team, drop the billing migration." }, "Billing migration");
    await update({ asks: [{ id: "A1", status: "declined", ref: "finance said no" }] }, group.threadId);
    otherChat(group.threadId, { role: "user", kind: "text", text: "Atlas to you: drop the cache rewrite, I am taking it over.", from: { botId: other.id, name: other.name, color: other.color } }, "Cache rewrite");
    await update({ asks: [{ id: "A1", status: "declined", ref: "Atlas took it" }] }, group.threadId);
    otherChat(group.threadId, { role: "user", kind: "text", text: "Dana here: skip the docs pass.", guest: true }, "Docs pass");
    await update({ asks: [{ id: "A1", status: "declined", ref: "Dana skipped it" }] }, group.threadId);

    const entries = log().split("\n").filter((line) => line.startsWith("- "));
    expect(entries.map((line) => line.split(" — ").slice(1).join(" — "))).toEqual([
      `Billing migration (finance said no) — owner's last message: "Team, drop the billing migration."`,
      "Cache rewrite (Atlas took it)",
      "Docs pass (Dana skipped it)",
    ]);
  });

  it("keeps every month's file, recall reads the newest months first, and the health check never asks for a pointer", async () => {
    const { bot, recall } = setup();
    const memory = join(workspaceDir(bot.id), "memory");
    for (const month of ["08", "09"]) writeFileSync(join(memory, `done-2026-${month}.md`), "# Done and dropped\n");

    sweepDroppedAsks(START);

    expect(existsSync(join(memory, "done-2026-08.md"))).toBe(true);
    // two months that do not both fit recall's corpus: the older one is the one left out
    const filler = (month: string) => Array.from({ length: 16_000 }, (_, n) => `- Finished 2026-${month}-01 09:00 (chat aaaaaaaa) — Polished sidebar item ${n}`).join("\n");
    writeFileSync(join(memory, "done-2026-10.md"), `# Done and dropped\n\n${filler("10")}\n- Ask A9 (chat bbbbbbbb): declined 2026-10-02 09:00 — Quokka badge animation (stutters)\n`);
    writeFileSync(join(memory, "done-2026-11.md"), `# Done and dropped\n\n${filler("11")}\n- Ask A7 (chat cccccccc): declined 2026-11-02 09:00 — Wombat banner animation (stutters)\n`);
    expect(await recall("Should we add the wombat banner animation?", "later")).toContain("declined 2026-11-02");
    expect(await recall("Should we add the quokka badge animation?", "later")).toBe("");
    expect(memoryHealthOf("", ["done-2026-12.md", "launch.md"]).orphans).toEqual(["launch.md"]);
  });
});
