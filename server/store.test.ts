// Store persistence contract: bots.json + messages-<threadId>.json are
// the durable record — everything here must survive a process restart
// except `busy`, which never does (no turn survives one either).
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { postAskUser } from "./ask-user.ts";
import * as atomic from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import { paneNotesForTurn, prepareModelContext } from "./context-compaction.ts";
import type { ModelSelection } from "./contracts.ts";
import { peerAllowKey } from "./peer-approval-key.ts";
import { applyResolvedProjectFolder } from "./project-folder.ts";
import { replaceThread } from "./message-db.ts";
import { composeUserTurnPrompt } from "./replies.ts";
import { _resetSteerQueue, drainSteeredMessages, queueSteeredMessage } from "./steer-queue.ts";
import { closeJoinedDb, roomTaskThreads, setMyRoomBotTurn } from "./rooms/joined.ts";
import { asksNudge } from "./task-asks.ts";
import { agentRoster, Store, titleFromMessage, type BotRecord, type Message } from "./store.ts";
import { shutdownStampsForClose } from "./task-recovery-flush.ts";
import { viewTaskState } from "./task-view.ts";
import { nextWinkAvatar } from "../shared/bot-avatar.ts";
import * as taskState from "./task-state.ts";
import { readTaskResumePacket, TASK_STATE_DIR, type TaskResumePacket } from "./task-state.ts";
import { buildResumeFallback, engineIsFresh } from "./turn-context.ts";
import { SESSION_SYSTEM_DIR } from "./session-system.ts";
import { workspaceDir } from "./workspace.ts";
import * as compactionSchema from "../shared/context-compaction.ts";
import { readContextCompaction } from "../shared/context-compaction.ts";
import { RETIRED_GEMINI_FLASH_IDS } from "../shared/model-selection.ts";
import { REPLACED_MODELS, replacedModelMoves, type ReplacedModel } from "../shared/replaced-models.ts";
import { reactionMarkKeys } from "../shared/reactions.ts";
import { removeTestData } from "./testing/test-home.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });

const taskPacket = (
  botId: string,
  threadId: string,
  overrides: Partial<TaskResumePacket> = {},
): TaskResumePacket => ({
  v: 1,
  threadId,
  botId,
  goal: "Prepare the weekly report",
  plan: [{ step: "Write the draft", status: "active" }],
  completed: [],
  evidence: [],
  artifacts: [],
  blockers: [],
  nextAction: "Write the draft",
  updatedAt: 100,
  updatedBy: "harness",
  flushReason: "progress",
  turnsAtWrite: 0,
  ...overrides,
});

// a thread's record, stage and marks fail to read, as on a disk read error or a lasting hold, until the returned undo
// runs; its reads() counts the reads of that record tried so far
const unreadableTaskRecord = (threadId: string, code: "EIO" | "EBUSY" = "EIO") => {
  const read = fs.readFileSync as (...args: unknown[]) => unknown;
  const prefix = join(TASK_STATE_DIR, `${threadId}.`);
  const fault = vi.spyOn(fs, "readFileSync").mockImplementation(((path: unknown, ...rest: unknown[]) => {
    if (typeof path === "string" && path.startsWith(prefix)) throw Object.assign(new Error(`${code}: read failed '${path}'`), { code });
    return read(path, ...rest);
  }) as never);
  syncBuiltinESMExports();
  return Object.assign(() => {
    fault.mockRestore();
    syncBuiltinESMExports();
  }, { reads: () => fault.mock.calls.filter(([path]) => typeof path === "string" && path.startsWith(prefix)).length });
};

// what older builds seeded into a new chat; old chats still hold it
const OLD_QUIZ = { title: "What do you mostly want help with?", subtitle: "Pick whatever's closest; we can always expand from there.", options: ["Work & projects", "Writing & research", "Life admin", "A bit of everything"] };

describe("Store", () => {
  beforeEach(() => {
    removeTestData(DATA_DIR);
  });

  it("tool detail survives completion folding and a database restart without a planted key", async () => {
    const { completedTool } = await import("./tool-activity.ts");
    const { buildToolDetail } = await import("../shared/tool-detail.ts");
    const { redactSecretsInText } = await import("./redact.ts");
    const { closeMessageDb } = await import("./message-db.ts");
    const key = "sk-proj-abcdefghijklmnopqrstuvwxyz0123456789";
    const detail = buildToolDetail({ input: `echo ${key}`, output: `used ${key}\ncomplete` }, redactSecretsInText);
    const store = new Store(selection);
    const bot = store.createBot();
    const row = store.appendMessage(bot.threadId, { role: "bot", kind: "activity", tool: { name: "Bash", spoken: "running a command", summary: "echo" } });
    const tool = completedTool(row.tool, { type: "item.completed", itemType: "tool", eventId: "e1", provider: "claudeAgent", threadId: bot.threadId, createdAt: new Date(0).toISOString(), ok: true, durationMs: 12, detail });
    store.patchMessage(bot.threadId, row.id, { tool });
    closeMessageDb();
    const reloaded = new Store(selection).messagesFor(bot.threadId).find((message) => message.id === row.id);
    expect(reloaded?.tool).toEqual({ name: "Bash", ok: true, spoken: "running a command", summary: "echo", durationMs: 12, detail });
    expect(JSON.stringify(reloaded)).not.toContain(key);
    expect(reloaded?.tool?.detail?.output?.[0]).toContain("redacted");
  });

  it("reloads a send's paste marks only on the row that carried them", async () => {
    const { closeMessageDb } = await import("./message-db.ts");
    const store = new Store(selection);
    const { threadId } = store.createBot();
    const row = { role: "user", kind: "text", text: "see hello" } as const;
    store.appendMessage(threadId, { ...row, sendId: "send_paste_000000000001", pasted: [[4, 9]] });
    store.appendMessage(threadId, { ...row, sendId: "send_paste_000000000002" });
    closeMessageDb();
    const rows = new Store(selection).messagesFor(threadId).filter((m) => m.role === "user");
    expect(rows.map((m) => m.pasted)).toEqual([[[4, 9]], undefined]);
    expect(rows.map((m) => m.text)).toEqual([row.text, row.text]);
  });

  it("keeps a tool verb through completion folding", async () => {
    const { completedTool } = await import("./tool-activity.ts");
    const store = new Store(selection);
    const bot = store.createBot();
    const row = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "activity",
      tool: { name: "git status", verb: "Bash", spoken: "running a command" },
    });
    const tool = completedTool(row.tool, {
      type: "item.completed",
      itemType: "tool",
      eventId: "e1",
      provider: "codex",
      threadId: bot.threadId,
      createdAt: new Date(0).toISOString(),
      ok: true,
    });
    expect(tool).toEqual({ name: "git status", verb: "Bash", ok: true, spoken: "running a command" });
  });

  it.each(["append", "patch"])("tool detail safety scrubs %s before storage and SSE emission", async (action) => {
    const { messageDatabase } = await import("./message-db.ts");
    const secret = "BoundaryCanary987654321";
    const store = new Store(selection);
    const bot = store.createBot();
    const emitted: string[] = [];
    store.onChange((change) => emitted.push(JSON.stringify(change)));
    const tool = { name: "Bash", detail: { input: "npm run diagnose", output: [`postgres://admin:${secret}@db.example/test`, `Cookie: session=${secret}`], more: 7 } };
    const row = store.appendMessage(bot.threadId, { role: "bot", kind: "activity", tool: action === "append" ? tool : { name: "Bash" } });
    if (action === "patch") store.patchMessage(bot.threadId, row.id, { tool });
    expect(JSON.stringify(store.messagesFor(bot.threadId))).not.toContain(secret);
    expect(JSON.stringify(emitted)).not.toContain(secret);
    expect(JSON.stringify(messageDatabase().prepare("SELECT json FROM messages WHERE id = ?").get(row.id))).not.toContain(secret);
    expect(store.messagesFor(bot.threadId).find((message) => message.id === row.id)?.tool?.detail?.more).toBe(7);
  });

  it.each(["bot", "user"] as const)("tool detail safety scrubs the %s HTTP projection without changing reply text", async (role) => {
    const { redactBotAuthored } = await import("./store.ts");
    const text = "postgres://admin:ReplyCanary987654321@db.example/test Cookie: session=ReplyCanary987654321 KEY=ReplyCanary987654321";
    const message = { role, kind: "text" as const, text, tool: { name: "Bash", detail: { output: [text] } } };
    const projected = redactBotAuthored(message);
    expect(projected.text).toBe(text);
    expect(JSON.stringify(projected.tool)).not.toContain("ReplyCanary987654321");
    expect(message.tool.detail.output).toEqual([text]);
  });

  it("masks a secret in the whole command of an approval card", async () => {
    const { redactBotAuthored } = await import("./store.ts");
    const full = "echo sk-ant-api03-CommandCanary987654321abcdefghijklmnop";
    const card = { title: "Approval needed", subtitle: "echo", full, options: ["Allow", "Deny"] };
    expect(JSON.stringify(redactBotAuthored({ role: "bot" as const, kind: "options" as const, card }))).not.toContain("CommandCanary987654321");
  });

  it("redacts a compaction row as the schema check always did, and skips the check only when the field is absent", async () => {
    const { redactBotAuthored } = await import("./store.ts");
    const summary = "They pasted sk-ant-api03-SummaryCanary987654321abcdefghijklmnop into the chat.";
    const valid = { v: 1, summary, coveredThroughId: "m-1", firstKeptId: null, contextWindow: 128_000, estimatedTokensBefore: 100_000, sourceMessageCount: 2 };
    const rows = [
      { role: "bot" as const, kind: "compaction" as const, text: "summary", compaction: valid },
      { role: "bot" as const, kind: "compaction" as const, text: "summary", compaction: { v: 99, summary } },
      { role: "bot" as const, kind: "compaction" as const, text: "summary", compaction: null },
      { role: "bot" as const, kind: "text" as const, text: "plain reply" },
    ];
    // base: every row ran the schema check, and only a valid field had its summary scrubbed
    const base = (row: (typeof rows)[number]) => {
      const checked = readContextCompaction({ value: (row as { compaction?: unknown }).compaction });
      return checked.status === "valid" ? { ...row, compaction: { ...checked.value, summary: expect.not.stringContaining("SummaryCanary987654321") } } : row;
    };
    expect(readContextCompaction({ value: undefined }).status).not.toBe("valid");
    const expected = rows.map(base);
    // the fix: a row with no compaction field never reaches the schema check
    const check = vi.spyOn(compactionSchema, "readContextCompaction");
    try {
      rows.forEach((row, i) => {
        check.mockClear();
        expect(redactBotAuthored(row as never)).toEqual(expected[i]);
        expect(check).toHaveBeenCalledTimes("compaction" in row ? 1 : 0);
      });
    } finally {
      check.mockRestore();
    }
  });

  it.each([
    "The code is ready.",
    "exit code: 1 and error code: 404",
    "the password is stored in .env",
    "use color #3B82F6 and #E5E7EB",
    "my pin is on the fridge",
    "...and the code is clean now",
  ])("saves the bot reply %s unmasked", async (text) => {
    const { messageDatabase } = await import("./message-db.ts");
    const store = new Store(selection);
    const bot = store.createBot({ name: "Rando" }, { seedMessages: false });
    const row = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "" });
    expect(store.appendMessage(bot.threadId, { role: "bot", kind: "text", text }).text).toBe(text);
    expect(store.patchMessage(bot.threadId, row.id, { text })?.text).toBe(text);
    const saved = JSON.stringify(messageDatabase().prepare("SELECT json FROM messages WHERE id = ?").get(row.id));
    expect(saved).toContain(text);
    expect(saved).not.toContain("redacted");
  });

  it("tool detail safety sends SSE message rows through the HTTP projection", () => {
    const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    expect(source).toContain('kind: "message", threadId: change.threadId, message: chatRow(change.threadId, clientMessage)(change.message)');
    expect(source).toContain('kind: "message.patch", threadId: change.threadId, message: chatRow(change.threadId, clientMessage)(change.message)');
    expect(source).toMatch(/kind: "message\.patch",[^;]*imported: change\.imported \}/);
    expect(source).toContain("return workerRows(threadId, project,");
    expect(source).toContain("return flagShownImage(redactBotAuthored(message));");
  });

  it("keeps one shortened session per engine account", () => {
    const store = new Store(selection);
    const { id, threadId } = store.createBot();
    store.markShortened(id, threadId, "claude", "s1");
    store.markShortened(id, threadId, "second", "s1");
    store.clearShortened(id, threadId, "claude", "s0");
    store.clearShortened(id, threadId, "second", "s1");
    expect(store.taskByThread(id, threadId)?.shortened).toEqual({ claude: "s1" });
  });

  it("createBot starts an empty chat: no starter quiz, no fake chat bubble", () => {
    const store = new Store(selection);
    const bot = store.createBot();

    expect(store.messagesFor(bot.threadId)).toEqual([]);
    expect(new Store(selection).messagesFor(bot.threadId)).toEqual([]);
    expect(bot.modelSelection).toEqual(selection());
  });

  it("a typed message hides the first-run quiz but leaves an ask_user question for the client to settle", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const quiz = store.appendMessage(bot.threadId, { role: "bot", kind: "options", card: OLD_QUIZ });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Hi" });
    const ask = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "options",
      card: { title: "Your bot has a question", subtitle: "Which?", options: [], askUser: true },
    });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "This one" });
    const after = store.messagesFor(bot.threadId);
    expect(after.find((message) => message.id === quiz.id)?.card?.dismissed).toBe(true);
    expect(after.find((message) => message.id === ask.id)?.card?.dismissed).toBeUndefined();
  });

  it("createBot sets Auto mode only when asked", () => {
    const store = new Store(selection);
    expect(store.createBot().autoApprove).toBeUndefined();
    expect(store.createBot({ autoApprove: true }).autoApprove).toBe(true);
  });

  it("createBot on packaged Windows defaults Runs-on to Off, not Local VM", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { host: { platform: "win32", packaged: true } });
    expect(bot.computer).toBe("off");
    expect(JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8"))[0].computer).toBe("off");
  });

  it("createBot still records an explicit Local VM opt-in on packaged Windows", () => {
    const store = new Store(selection);
    const bot = store.createBot({ computer: "vm" }, { host: { platform: "win32", packaged: true } });
    expect(bot.computer).toBe("vm");
  });

  it("createBot reads OMB_PACKAGED when host.packaged is omitted", () => {
    vi.stubEnv("OMB_PACKAGED", "1");
    try {
      const store = new Store(selection);
      const bot = store.createBot({}, { host: { platform: "win32" } });
      expect(bot.computer).toBe("off");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("createBot keeps Auto on packaged macOS so This computer can still be the fallback", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { host: { platform: "darwin", packaged: true } });
    expect(bot.computer).toBeUndefined();
  });

  it("createBot with a job starts with a useful profile and no lifestyle quiz", () => {
    const store = new Store(selection);
    const job = "Keep a weekly competitor brief with links and decisions.";
    const bot = store.createBot({}, { job });

    expect(bot.title).toBe(titleFromMessage(job));
    expect(bot.description).toBe(job);
    const messages = store.messagesFor(bot.threadId);
    expect(messages).toEqual([]);
    expect(JSON.stringify(messages)).not.toMatch(/I'll handle|first piece of work/);
  });

  it("dismisses the onboarding quiz when the user talks, and leaves live asks", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const quiz = store.appendMessage(bot.threadId, { role: "bot", kind: "options", card: OLD_QUIZ });
    expect(quiz.card?.dismissed).toBeUndefined();

    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hi" });
    expect(store.messagesFor(bot.threadId).find((m) => m.id === quiz.id)?.card?.dismissed).toBe(true);

    const reloaded = new Store(selection);
    expect(reloaded.messagesFor(bot.threadId).find((m) => m.id === quiz.id)?.card?.dismissed).toBe(true);

    const ask = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "options",
      card: {
        title: "Approval needed",
        subtitle: "run rm",
        options: ["Allow", "Deny"],
        requestId: "req-1",
        tool: "Bash",
      },
    });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "later" });
    expect(store.messagesFor(bot.threadId).find((m) => m.id === ask.id)?.card?.dismissed).toBeUndefined();
  });

  it("does not dismiss the quiz for bot-authored messages", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "still here" });
    expect(store.messagesFor(bot.threadId)[0]?.card?.dismissed).toBeUndefined();
  });

  it("createBot with seedMessages:false starts with an empty transcript", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Imported" }, { seedMessages: false });
    expect(store.messagesFor(bot.threadId)).toHaveLength(0);
  });

  it("addTaskUsage accumulates settled-turn totals per task and survives a restart", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    expect(store.addTaskUsage(bot.id, bot.threadId, { input: 1200, output: 300, cachedInput: 1000, costUsd: null })).toEqual({
      input: 1200,
      output: 300,
      cachedInput: 1000,
      costUsd: null,
      turns: 1,
      lastInput: 1200,
    });
    // a driver that never reports the cached share leaves it unchanged
    store.addTaskUsage(bot.id, bot.threadId, { input: 800, output: 100, costUsd: null });
    store.addTaskUsage(bot.id, bot.threadId, { input: Number.NaN, output: -20, cachedInput: -5, costUsd: null });
    // Providers occasionally report a cache count larger than input; keep the
    // persisted share physically possible so percentages cannot exceed 100%.
    store.addTaskUsage(bot.id, bot.threadId, { input: 10, output: 0, cachedInput: 20, costUsd: null });
    // a different thread never inherits another task's tally
    expect(store.addTaskUsage(bot.id, "no-such-thread", { input: 5, output: 5, costUsd: null })).toBeNull();

    const reloaded = new Store(selection);
    expect(reloaded.taskByThread(bot.id, bot.threadId)?.usage).toEqual({
      input: 2010,
      output: 400,
      cachedInput: 1010,
      costUsd: null,
      turns: 4,
      lastInput: 10,
    });
  });

  it("remembers the last settled turn's input as the native session size signal", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    expect(store.addTaskUsage(bot.id, bot.threadId, { input: 12_000, output: 80, costUsd: null })).toMatchObject({
      lastInput: 12_000,
    });
    store.addTaskUsage(bot.id, bot.threadId, { input: 88_000, output: 40, costUsd: null });
    expect(store.taskByThread(bot.id, bot.threadId)?.usage?.lastInput).toBe(88_000);
    // A turn that reports no tokens keeps the last real session-size signal.
    store.addTaskUsage(bot.id, bot.threadId, { costUsd: null });
    expect(store.taskByThread(bot.id, bot.threadId)?.usage?.lastInput).toBe(88_000);
    const reloaded = new Store(selection);
    expect(reloaded.taskByThread(bot.id, bot.threadId)?.usage?.lastInput).toBe(88_000);
  });

  it("persists the per-bot composio gate", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.patchBot(bot.id, { composio: false });
    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)?.composio).toBe(false);
  });

  it("defaults a new bot without an explicit color to white and a Wink icon", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    expect(bot.color).toBe("white");
    expect(bot.mascotStyle).toBe("icon-31");
    expect(new Store(selection).bot(bot.id)).toMatchObject({ color: "white", mascotStyle: "icon-31" });
  });

  it("gives each new bot the next Wink icon in picker order, then wraps", () => {
    const store = new Store(selection);
    const styles = Array.from({ length: 7 }, () => {
      const preview = nextWinkAvatar(store.bots);
      const created = store.createBot().mascotStyle;
      expect(created).toBe(preview);
      return created;
    });
    expect(styles).toEqual(["icon-31", "icon-32", "icon-33", "icon-34", "icon-35", "icon-36", "icon-31"]);
  });

  it("stamps each new bot after the newest, even within one millisecond", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const store = new Store(selection);
    const stamps = Array.from({ length: 3 }, () => store.createBot().createdAt);
    now.mockRestore();
    expect(stamps).toEqual([1_000, 1_001, 1_002]);
  });

  it("stamps a new bot even when an older bot has no createdAt", () => {
    const store = new Store(selection);
    delete (store.createBot() as Partial<BotRecord>).createdAt;
    expect(Number.isFinite(store.createBot().createdAt)).toBe(true);
  });

  it("never repeats the newest Wink icon when older bots hold one of each", () => {
    const store = new Store(selection);
    for (const style of ["icon-36", "icon-31", "icon-32", "icon-33", "icon-34", "icon-35"] as const) store.createBot({ mascotStyle: style });
    expect(store.createBot().mascotStyle).toBe("icon-36");
    expect(store.createBot().mascotStyle).toBe("icon-31");
  });

  it("keeps a picked avatar and rotates from the last Wink one", () => {
    const store = new Store(selection);
    store.createBot();
    const chosen = store.createBot({ mascotStyle: "icon-11" });
    expect(chosen.mascotStyle).toBe("icon-11");
    expect(new Store(selection).bot(chosen.id)?.mascotStyle).toBe("icon-11");
    expect(store.createBot().mascotStyle).toBe("icon-32");
  });

  it("keeps an explicit stored green color instead of reminting white", () => {
    const store = new Store(selection);
    const bot = store.createBot({ color: "green" });
    expect(bot.color).toBe("green");
    expect(new Store(selection).bot(bot.id)?.color).toBe("green");
  });

  it("keeps an explicit mascot style instead of reminting squircle", () => {
    const store = new Store(selection);
    const bot = store.createBot({ color: "purple", mascotStyle: "lavender" });
    expect(bot).toMatchObject({ color: "purple", mascotStyle: "lavender" });
  });

  it("persists a fixed pack avatar across reload", () => {
    const store = new Store(selection);
    const bot = store.createBot({ mascotStyle: "icon-11" });
    expect(new Store(selection).bot(bot.id)?.mascotStyle).toBe("icon-11");
  });

  it("does not rotate colors across created bots", () => {
    const store = new Store(selection);
    const colors = Array.from({ length: 14 }, () => store.createBot().color);
    expect(colors.every((color) => color === "white")).toBe(true);
  });

  it("repairs a lead on membership change and keeps it across reload", () => {
    const store = new Store(selection);
    const first = store.createBot();
    const second = store.createBot();
    const group = store.createGroup("Team", [first.id, second.id], false, undefined, { defaultResponder: { kind: "member", botId: first.id } });

    expect(group.defaultResponder).toEqual({ kind: "member", botId: first.id });
    store.patchGroup(group.id, { memberIds: [second.id] });
    expect(group.defaultResponder).toEqual({ kind: "member", botId: second.id });

    const reloaded = new Store(selection);
    expect(reloaded.group(group.id)?.defaultResponder).toEqual({ kind: "member", botId: second.id });
  });

  it("persists a channel's context when it is created", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const channel = store.createGroup("Website launch", [bot.id], false, "Work");

    expect(channel.section).toBe("Work");
    expect(new Store(selection).group(channel.id)?.section).toBe("Work");
  });

  it("persists a channel's completed setup in the same create write", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const channel = store.createGroup("Launch", [bot.id], false, "Work", {
      bulletin: "Ship carefully.",
      defaultResponder: { kind: "mentions" },
      completed: true,
    });

    expect(channel).toMatchObject({
      bulletin: "Ship carefully.",
      defaultResponder: { kind: "mentions" },
      setupSkippedAt: null,
    });
    expect(channel.setupCompletedAt).toEqual(expect.any(Number));
    expect(new Store(selection).group(channel.id)).toMatchObject({
      bulletin: "Ship carefully.",
      defaultResponder: { kind: "mentions" },
      setupCompletedAt: channel.setupCompletedAt,
    });
  });

  it("loads old rooms without routing with everyone answering", () => {
    const store = new Store(selection);
    const first = store.createBot();
    const second = store.createBot();
    const group = store.createGroup("Legacy team", [first.id, second.id]);
    const groupsFile = join(DATA_DIR, "groups.json");
    const saved = JSON.parse(readFileSync(groupsFile, "utf8"));
    delete saved[0].defaultResponder;
    writeFileSync(groupsFile, JSON.stringify(saved));

    const reloaded = new Store(selection);
    expect(reloaded.group(group.id)?.defaultResponder).toEqual({ kind: "everyone" });
  });

  it("shares a flush across unread changes and keeps the last one on restart", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const group = store.createGroup("Team", [bot.id]);
    const flush = vi.spyOn(fs, "fsyncSync");
    syncBuiltinESMExports();
    try {
      for (let i = 0; i < 9; i++) {
        store.patchBot(bot.id, { unread: !(i % 2) });
        store.patchGroup(group.id, { unread: !(i % 2) });
      }
      store.flushSaves();
      expect(flush.mock.calls.length).toBeLessThanOrEqual(2);
      const fresh = new Store(selection);
      expect(fresh.bot(bot.id)?.unread).toBe(true);
      expect(fresh.group(group.id)?.unread).toBe(true);
    } finally {
      flush.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("keeps a newer rename when an older unread save cannot be opened", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "First" });
    const group = store.createGroup("Team", [bot.id]);
    store.patchBot(bot.id, { unread: true });
    store.patchGroup(group.id, { unread: true });
    const open = fs.openSync;
    const missing = vi.spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
      if (String(path).endsWith(".json.next") && flags === "r+") throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return open(path, flags, mode);
    });
    syncBuiltinESMExports();
    try {
      store.patchBot(bot.id, { name: "New" });
      store.patchGroup(group.id, { name: "Updated" });
    } finally {
      missing.mockRestore();
      syncBuiltinESMExports();
    }
    const fresh = new Store(selection);
    expect([fresh.bot(bot.id)?.name, fresh.group(group.id)?.name]).toEqual(["New", "Updated"]);
  });

  it("keeps the manually marked reply through a restart and forgets it on a read", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.patchBot(bot.id, { unread: true, readAt: 19, unreadFromId: "second" });
    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)?.unreadFromId).toBe("second");
    reloaded.patchBot(bot.id, { unread: false });
    expect(reloaded.bot(bot.id)?.unreadFromId).toBeUndefined();
  });

  it.each([{ unread: false }, { unread: true }, { readAt: 20 }])("keeps the line a chat was marked unread at through a restart, until %j", (next) => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.patchBot(bot.id, { unread: true, unreadAfterId: "" });
    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)?.unreadAfterId).toBe("");
    reloaded.patchBot(bot.id, next);
    expect(reloaded.bot(bot.id)?.unreadAfterId).toBeUndefined();
  });

  it("stamps readAt when unread clears, not when it is set, and keeps it across a restart", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const group = store.createGroup("Team", [bot.id]);
    vi.spyOn(Date, "now").mockReturnValue(1_000);
    store.patchBot(bot.id, { unread: true });
    store.patchGroup(group.id, { unread: true });
    expect(store.bot(bot.id)?.readAt).toBeUndefined();
    expect(store.group(group.id)?.readAt).toBeUndefined();
    store.patchBot(bot.id, { unread: false });
    store.patchGroup(group.id, { unread: false });
    vi.mocked(Date.now).mockReturnValue(2_000);
    store.patchBot(bot.id, { unread: true });
    store.patchGroup(group.id, { unread: true });
    vi.restoreAllMocks();

    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)).toMatchObject({ unread: true, readAt: 1_000 });
    expect(reloaded.group(group.id)).toMatchObject({ unread: true, readAt: 1_000 });
  });

  it("keeps the last line read here until an explicit mark replaces it", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const row = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "answer" });
    store.patchBot(bot.id, { unread: false });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "late", at: 1 });
    store.patchBot(bot.id, { unread: true });
    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)?.readThrough).toBe(row.id);
    reloaded.patchBot(bot.id, { unread: true, readAt: 1 });
    expect(reloaded.bot(bot.id)?.readThrough).toBeUndefined();
  });

  it.each(["bot", "group"] as const)("keeps a later %s reply unread when an earlier read arrives last", (kind) => {
    const store = new Store(selection);
    const bot = store.createBot();
    const chat = kind === "bot" ? bot : store.createGroup("Team", [bot.id]);
    const patch = (change: { unread: boolean; readAt?: number }) => kind === "bot"
      ? store.patchBot(chat.id, change) : store.patchGroup(chat.id, change);
    for (const at of [1000, 2000]) {
      store.appendMessage(chat.threadId, { role: "bot", kind: "text", text: "Reply " + at, at });
      patch({ unread: true });
    }
    expect(patch({ unread: false, readAt: 1000 })).toMatchObject({ unread: true, readAt: 1000 });
    store.flushSaves();
    expect(new Store(selection)[kind](chat.id)).toMatchObject({ unread: true, readAt: 1000 });
    expect(patch({ unread: false, readAt: 2000 })).toMatchObject({ unread: false, readAt: 2000 });
    expect(patch({ unread: false, readAt: 1000 })).toMatchObject({ unread: false, readAt: 2000 });
  });

  it.each(["bot", "group"] as const)("keeps an explicit %s readAt when clearing unread", (kind) => {
    const store = new Store(selection);
    const bot = store.createBot();
    const group = store.createGroup("Team", [bot.id]);
    vi.spyOn(Date, "now").mockReturnValue(1_000);
    try {
      if (kind === "bot") store.patchBot(bot.id, { unread: false, readAt: 500 });
      else store.patchGroup(group.id, { unread: false, readAt: 500 });
      const reloaded = new Store(selection);
      expect(kind === "bot" ? reloaded.bot(bot.id) : reloaded.group(group.id)).toMatchObject({ unread: false, readAt: 500 });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("persists bots and messages across a restart, resetting busy", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.patchBot(bot.id, { name: "Testy", busy: true });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hi there" });

    const reloaded = new Store(selection);
    const back = reloaded.bot(bot.id)!;
    expect(back.name).toBe("Testy");
    expect(back.busy).toBe(false);
    const messages = reloaded.messagesFor(bot.threadId);
    expect(messages.at(-1)).toMatchObject({ role: "user", text: "hi there" });
  });

  it("normalizes persisted cloud backends without changing valid or absent values", () => {
    const store = new Store(selection);
    const box = store.createBot();
    const vps = store.createBot();
    const invalid = store.createBot();
    const absent = store.createBot();
    const raw: BotRecord[] = JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8"));
    raw.find((bot) => bot.id === box.id)!.cloudBackend = "box";
    raw.find((bot) => bot.id === vps.id)!.cloudBackend = "vps";
    (raw.find((bot) => bot.id === invalid.id) as unknown as { cloudBackend: string }).cloudBackend = "daytona";
    delete raw.find((bot) => bot.id === absent.id)!.cloudBackend;
    writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify(raw));

    const reloaded = new Store(selection);
    expect(reloaded.bot(box.id)?.cloudBackend).toBe("box");
    expect(reloaded.bot(vps.id)?.cloudBackend).toBe("vps");
    expect(reloaded.bot(invalid.id)?.cloudBackend).toBeUndefined();
    expect(reloaded.bot(absent.id)?.cloudBackend).toBeUndefined();

    const saved: BotRecord[] = JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8"));
    expect(saved.find((bot) => bot.id === box.id)?.cloudBackend).toBe("box");
    expect(saved.find((bot) => bot.id === vps.id)?.cloudBackend).toBe("vps");
    expect(saved.find((bot) => bot.id === invalid.id)).not.toHaveProperty("cloudBackend");
    expect(saved.find((bot) => bot.id === absent.id)).not.toHaveProperty("cloudBackend");
  });

  it("saves, patches and clears a bot's project notes, dropping a bad value on load", () => {
    const notes = join(tmpdir(), "vault", "BRAIN.md");
    const store = new Store(selection);
    const bot = store.createBot();
    const relative = store.createBot();
    store.patchBot(bot.id, { projectNotes: notes });
    expect(new Store(selection).bot(bot.id)?.projectNotes).toBe(notes);

    store.patchBot(bot.id, { projectNotes: join(tmpdir(), "vault", "NOTES.md") });
    expect(new Store(selection).bot(bot.id)?.projectNotes).toBe(join(tmpdir(), "vault", "NOTES.md"));

    store.patchBot(bot.id, { projectNotes: undefined });
    store.patchBot(relative.id, { projectNotes: "notes/BRAIN.md" });
    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)).not.toHaveProperty("projectNotes");
    expect(reloaded.bot(relative.id)).not.toHaveProperty("projectNotes");
    const saved: BotRecord[] = JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8"));
    expect(saved.find((row) => row.id === relative.id)).not.toHaveProperty("projectNotes");
  });

  it("migrates unambiguous legacy peer grants without guessing duplicate names", () => {
    const store = new Store(selection);
    const requester = store.createBot();
    const helper = store.patchBot(store.createBot().id, { name: "Helper" })!;
    store.patchBot(store.createBot().id, { name: "Twin" });
    store.patchBot(store.createBot().id, { name: "Twin" });
    store.patchBot(requester.id, {
      alwaysAllow: ["ask_bot:@Helper", "delegate_bot:@Twin", "Bash:git status"],
    });

    const reloaded = new Store(selection);
    expect(reloaded.bot(requester.id)?.alwaysAllow).toEqual([
      peerAllowKey("ask_bot", helper.id),
      "delegate_bot:@Twin",
      "Bash:git status",
    ]);

    const persisted: BotRecord[] = JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8"));
    expect(persisted.find((bot) => bot.id === requester.id)?.alwaysAllow).toEqual(
      reloaded.bot(requester.id)?.alwaysAllow,
    );
  });

  it("persists a bot's effort level across a restart, defaulting to unset", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    expect(bot.modelSelection.effort).toBeUndefined();

    store.patchBot(bot.id, { modelSelection: { ...bot.modelSelection, effort: "high" } });

    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)?.modelSelection.effort).toBe("high");
  });

  it("keeps one persisted Chief of Staff per section and supports handoff", () => {
    const store = new Store(selection);
    const first = store.createBot({ section: "Work" });
    const second = store.createBot({ section: "Work" });
    const personal = store.createBot({ section: "Personal" });

    expect(store.setChiefOfStaff(first.id)?.map((bot) => bot.id)).toEqual([first.id]);
    expect(store.bot(first.id)?.chiefOfStaff).toBe(true);
    expect(store.setChiefOfStaff(personal.id)?.map((bot) => bot.id)).toEqual([personal.id]);

    const changed = store.setChiefOfStaff(second.id)!;
    expect(changed.map((bot) => bot.id).sort()).toEqual([first.id, second.id].sort());
    expect(store.bot(first.id)?.chiefOfStaff).toBe(false);
    expect(store.bot(second.id)?.chiefOfStaff).toBe(true);
    expect(store.bot(personal.id)?.chiefOfStaff).toBe(true);

    const reloaded = new Store(selection);
    expect(reloaded.bots.filter((bot) => bot.chiefOfStaff).map((bot) => bot.id).sort()).toEqual(
      [second.id, personal.id].sort(),
    );
    expect(reloaded.setChiefOfStaff(null, "Work")?.map((bot) => bot.id)).toEqual([second.id]);
    expect(reloaded.bot(personal.id)?.chiefOfStaff).toBe(true);
    expect(reloaded.bot(second.id)?.chiefOfStaff).toBe(false);
  });

  it("patchMessage merges card patches and returns null for unknown ids", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const card = store.appendMessage(bot.threadId, { role: "bot", kind: "options", card: OLD_QUIZ });

    const patched = store.patchMessage(bot.threadId, card.id, {
      card: { ...card.card!, answered: "Work & projects" },
    });
    expect(patched?.card?.answered).toBe("Work & projects");
    expect(store.patchMessage(bot.threadId, "nope", {})).toBeNull();
  });


  it("setResumeCursor persists per-instance continuations", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.setResumeCursor(bot.id, "claude", "sess-abc");
    store.setResumeCursor(bot.id, "codex", "thread-xyz");

    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)?.resumeCursors).toEqual({ claude: "sess-abc", codex: "thread-xyz" });
  });

  it("clearResumeCursors drops the task session and the active-thread mirror", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const background = store.createTask(bot.id, "Detached", false)!;
    store.setResumeCursor(bot.id, "claude", "fat-session", bot.threadId);
    store.setResumeCursor(bot.id, "codex", "bg-thread", background.threadId);

    store.clearResumeCursors(bot.id, bot.threadId);

    expect(store.taskByThread(bot.id, bot.threadId)?.resumeCursors).toEqual({});
    expect(store.bot(bot.id)?.resumeCursors).toEqual({});
    expect(store.taskByThread(bot.id, background.threadId)?.resumeCursors).toEqual({ codex: "bg-thread" });

    const reloaded = new Store(selection);
    expect(reloaded.taskByThread(bot.id, bot.threadId)?.resumeCursors).toEqual({});
    expect(reloaded.taskByThread(bot.id, background.threadId)?.resumeCursors).toEqual({ codex: "bg-thread" });
  });

  it("keeps the seed that names the instance, cursor, and summary a turn certified", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const seed = { instanceId: "claude", cursor: "session-1", compactionId: "c1" };
    store.setResumeCursor(bot.id, "claude", "session-1", bot.threadId);
    store.markResumeSeeded(bot.id, bot.threadId, seed);
    expect(new Store(selection).taskByThread(bot.id, bot.threadId)?.resumeSeed).toEqual(seed);

    store.setResumeCursor(bot.id, "claude", "session-1", bot.threadId);
    expect(store.taskByThread(bot.id, bot.threadId)?.resumeSeed).toEqual(seed);

    // a moved cursor leaves the seed naming the session it certified
    store.setResumeCursor(bot.id, "claude", "session-2", bot.threadId);
    expect(store.taskByThread(bot.id, bot.threadId)?.resumeSeed).toEqual(seed);

    store.markResumeSeeded(bot.id, bot.threadId, { ...seed, cursor: "session-2", compactionId: null });
    expect(store.taskByThread(bot.id, bot.threadId)?.resumeSeed).toEqual({ instanceId: "claude", cursor: "session-2", compactionId: null });
    store.clearResumeCursors(bot.id, bot.threadId);
    expect(store.taskByThread(bot.id, bot.threadId)?.resumeSeed).toBeUndefined();
    expect(new Store(selection).taskByThread(bot.id, bot.threadId)?.resumeSeed).toBeUndefined();
  });

  it("keeps a session's system text across a reload, outside bots.json", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const system = "You are Testy.\n\nYour memory (MEMORY.md):\n- Pet: a dog named Mochi";
    store.setResumeCursor(bot.id, "claude", "session-1", bot.threadId);
    store.recordSessionSystem("claude", "session-1", system);

    const reloaded = new Store(selection);
    expect(reloaded.sessionSystem("claude", "session-1")).toBe(system);
    expect(reloaded.sessionSystem("claude", "session-2")).toBeUndefined();
    expect(reloaded.sessionSystem("codex", "session-1")).toBeUndefined();
    expect(readFileSync(join(DATA_DIR, "bots.json"), "utf8")).not.toContain("a dog named Mochi");
  });

  it("forgets returned notes only for the session that shortened", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.setResumeCursor(bot.id, "claude", "session-1", bot.threadId);
    store.recordSessionSystem("claude", "session-1", "original");
    store.markTold(bot.id, bot.threadId, "claude", "session-1", ["tea"]);
    store.clearTold(bot.id, bot.threadId, "claude", "session-2");
    expect(store.toldSession(bot.id, bot.threadId, "claude", "session-1")?.told).toEqual(["tea"]);
    store.clearTold(bot.id, bot.threadId, "claude", "session-1");
    expect(store.toldSession(bot.id, bot.threadId, "claude", "session-1")).toEqual({ system: "original", told: [] });
  });

  it("drops a session's system text with its cursor", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const background = store.createTask(bot.id, "Detached", false)!;
    store.setResumeCursor(bot.id, "claude", "session-1", bot.threadId);
    store.setResumeCursor(bot.id, "claude", "bg-session", background.threadId);
    store.recordSessionSystem("claude", "session-1", "one");
    store.recordSessionSystem("claude", "bg-session", "background");

    store.setResumeCursor(bot.id, "claude", "session-2", bot.threadId);
    expect(store.sessionSystem("claude", "session-1")).toBeUndefined();
    store.recordSessionSystem("claude", "session-2", "two");
    store.clearResumeCursors(bot.id, bot.threadId);
    expect(store.sessionSystem("claude", "session-2")).toBeUndefined();
    expect(store.sessionSystem("claude", "bg-session")).toBe("background");

    store.deleteTask(bot.id, background.threadId);
    expect(store.sessionSystem("claude", "bg-session")).toBeUndefined();
  });

  it("markProviderSessionBound records the recycle watermark and drops lastInput", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.addTaskUsage(bot.id, bot.threadId, { input: 88_000, output: 40, costUsd: null });
    store.markProviderSessionBound(bot.id, bot.threadId, "user-recycle-1");
    expect(store.taskByThread(bot.id, bot.threadId)?.providerSessionBoundId).toBe("user-recycle-1");
    expect(store.taskByThread(bot.id, bot.threadId)?.usage?.lastInput).toBeUndefined();
    expect(store.taskByThread(bot.id, bot.threadId)?.usage?.input).toBe(88_000);
    const reloaded = new Store(selection);
    expect(reloaded.taskByThread(bot.id, bot.threadId)?.providerSessionBoundId).toBe("user-recycle-1");
    expect(reloaded.taskByThread(bot.id, bot.threadId)?.usage?.lastInput).toBeUndefined();
  });

  it("clearResumeCursors is a no-op when the task and mirror are already empty", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const changes: unknown[] = [];
    store.onChange((change) => changes.push(change));

    store.clearResumeCursors(bot.id, bot.threadId);

    expect(changes).toEqual([]);
    expect(store.taskByThread(bot.id, bot.threadId)?.resumeCursors).toEqual({});
  });

  it("owns durable task packets and emits after each write", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const changes: unknown[] = [];
    store.onChange((change) => changes.push(change));

    const saved = store.writeTaskPacket(taskPacket(bot.id, bot.threadId));
    expect(saved?.goal).toBe("Prepare the weekly report");
    expect(readTaskResumePacket(bot.threadId)).toEqual(saved);
    expect(changes).toContainEqual({ type: "task.packet", threadId: bot.threadId });

    const copy = store.taskPacket(bot.threadId)!;
    copy.goal = "mutated outside the store";
    expect(store.taskPacket(bot.threadId)?.goal).toBe("Prepare the weekly report");
    expect(new Store(selection).taskPacket(bot.threadId)).toEqual(saved);
  });

  it.each(["Stop", "take back"])("reports an unsaved recovery record on %s and clears it on the next Stop", action => {
    const store = new Store(selection);
    const { id, threadId } = store.createBot();
    const line = store.appendMessage(threadId, { role: "user", kind: "text", text: "report", sendId: "report" });
    store.oweTurn(threadId, line.id, id);
    store.writeTaskPacket(taskPacket(id, threadId, { instructionId: line.id }));
    expect(readTaskResumePacket(threadId)?.flushReason).toBe("crash");
    const write = vi.spyOn(taskState, "writeTaskResumePacket").mockImplementationOnce(() => { throw new Error("disk full"); });
    try {
      expect.soft(() => action === "Stop" ? store.endOwedTurn(threadId) : store.withdrawOwedTurn(id, "report")).toThrow("disk full");
      expect(store.owedTurns()).toEqual([]);
      expect.soft(store.taskPacket(threadId)?.settledInstructionId).toBeUndefined();
      store.endOwedTurn(threadId);
      expect(readTaskResumePacket(threadId)?.flushReason).toBe("progress");
      if (action === "take back") expect(readTaskResumePacket(threadId)?.settledInstructionId).toBe(line.id);
    } finally {
      write.mockRestore();
    }
  });

  it("keeps the room's saved speaker when passing the next line fails", () => {
    const store = new Store(selection);
    const first = store.createBot(), next = store.createBot();
    const { threadId } = store.createGroup("Team", [first.id, next.id]);
    store.oweTurn(threadId, "line", first.id);
    store.writeTaskPacket(taskPacket(first.id, threadId, { instructionId: "line" }));
    const write = vi.spyOn(taskState, "stageTaskResumePacket").mockImplementationOnce(() => { throw new Error("disk full"); });
    try {
      expect(() => store.passOwedTurn(threadId, "line", next.id)).toThrow("disk full");
      expect(store.owedTurns()).toEqual([{ threadId, lineId: "line", botId: first.id }]);
      expect(readTaskResumePacket(threadId)?.botId).toBe(first.id);
      store.passOwedTurn(threadId, "line", next.id);
      expect(readTaskResumePacket(threadId)?.botId).toBe(next.id);
    } finally {
      write.mockRestore();
    }
  });

  it("gives a new chat the open asks from the bot's other chats", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const asks = [
      { id: "A1", ask: "make the header smaller on phone", status: "open" as const, at: 100, changedAt: 100 },
      { id: "A2", ask: "add dark mode to settings", status: "done" as const, at: 100, changedAt: 100 },
    ];
    const first = bot.threadId;
    store.writeTaskPacket(taskPacket(bot.id, first, { asks, lastAskId: 2 }));
    const task = store.createTask(bot.id, "New chat")!;
    expect(store.taskPacket(task.threadId)).toBeNull();
    const elsewhere = store.otherChatAsks(bot.id, task.threadId, new Set());
    expect(elsewhere.map((ask) => ask.ask)).toEqual(["make the header smaller on phone"]);
    expect(asksNudge(undefined, 200, "what's left?", elsewhere)).toContain("make the header smaller on phone");
    expect(store.otherChatAsks(bot.id, first, new Set())).toEqual([]);
  });

  it("keeps the owner's asks out of a joined room turn and room asks out of the owner's chats", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const owner = [{ id: "A1", ask: "renew the visa for the Lisbon trip", status: "open" as const, at: 100, changedAt: 100 }];
    store.writeTaskPacket(taskPacket(bot.id, bot.threadId, { asks: owner, lastAskId: 1 }));
    const room = store.createTask(bot.id, "Design sync", false)!;
    store.writeTaskPacket(taskPacket(bot.id, room.threadId, { asks: [{ id: "A1", ask: "Sam wants the deck by Friday", status: "open", at: 100, changedAt: 100 }], lastAskId: 1 }));
    const chat = store.createTask(bot.id, "New chat")!;
    mkdirSync(DATA_DIR, { recursive: true });
    try {
      setMyRoomBotTurn("r1", "tb-AAAAAAAAAAAAAAAA", room.threadId, 0);
      const inRoom = (text: string) => asksNudge(store.taskPacket(room.threadId)?.asks, 200, text, store.otherChatAsks(bot.id, room.threadId, roomTaskThreads()));
      for (const said of ["status", "has anyone been to Lisbon for the visa?"]) expect(inRoom(said)).not.toContain("visa");
      expect(store.otherChatAsks(bot.id, chat.threadId, roomTaskThreads()).map((ask) => ask.ask)).toEqual(["renew the visa for the Lisbon trip"]);
    } finally {
      closeJoinedDb();
    }
    expect(readFileSync(new URL("./index.ts", import.meta.url), "utf8")).toContain("store.otherChatAsks(bot.id, threadId, notOwnerChats())");
  });

  it("stages a send's task packet for every reader and settles it after dispatch", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.writeTaskPacket(taskPacket(bot.id, bot.threadId));
    const changes: unknown[] = [];
    store.onChange((change) => changes.push(change));
    const write = vi.spyOn(atomic, "writeFileAtomic");

    const staged = store.writeTaskPacket(taskPacket(bot.id, bot.threadId, { instructionId: "message-2", updatedAt: 200 }), { staged: true });

    expect(write).not.toHaveBeenCalled();
    expect(changes).toContainEqual({ type: "task.packet", threadId: bot.threadId });
    expect(store.taskPacket(bot.threadId)).toEqual(staged);
    expect(new Store(selection).taskPacket(bot.threadId)).toEqual(staged);

    store.settleTaskPacket(bot.threadId);
    expect(write).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFileSync(join(DATA_DIR, "task-state", `${bot.threadId}.json`), "utf8"))).toEqual(staged);
    write.mockRestore();
  });

  it("keeps a replacement staged when an older dispatch of the same instruction settles", () => {
    const store = new Store(selection);
    const { id, threadId } = store.createBot();
    const durable = store.writeTaskPacket(taskPacket(id, threadId));
    const path = join(DATA_DIR, "task-state", `${threadId}.json`);
    const first = store.writeTaskPacket(taskPacket(id, threadId, { updatedAt: 200 }), { staged: true });
    const next = store.writeTaskPacket(taskPacket(id, threadId, { updatedAt: 300 }), { staged: true });
    store.settleTaskPacket(threadId, first);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(durable);
    expect(store.taskPacket(threadId)).toEqual(next);
    store.settleTaskPacket(threadId, next);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(next);
  });

  it("recovers the staged record when the app crashed right after the send", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.writeTaskPacket(taskPacket(bot.id, bot.threadId));
    store.writeTaskPacket(taskPacket(bot.id, bot.threadId, { instructionId: "message-2", goal: "Ship the release notes", updatedAt: 200 }), { staged: true });
    store.setActivity(bot.id, "working");

    const recovered = new Store(selection);

    const record = { flushReason: "crash", instructionId: "message-2", goal: "Ship the release notes" };
    expect(recovered.taskPacket(bot.threadId)).toMatchObject(record);
    expect(JSON.parse(readFileSync(join(DATA_DIR, "task-state", `${bot.threadId}.json`), "utf8"))).toMatchObject(record);
  });

  it("owns a room task packet through one of its members", () => {
    const store = new Store(selection);
    const member = store.createBot();
    const outsider = store.createBot();
    const room = store.createGroup("Release", [member.id]);

    const saved = store.writeTaskPacket(taskPacket(member.id, room.threadId));

    expect(saved?.threadId).toBe(room.threadId);
    expect(new Store(selection).taskPacket(room.threadId)).toEqual(saved);
    expect(store.writeTaskPacket(taskPacket(outsider.id, room.threadId))).toBeNull();
  });

  it("re-owns a complete room task packet when its owner leaves", () => {
    const store = new Store(selection);
    const owner = store.createBot();
    const replacement = store.createBot();
    const room = store.createGroup("Release", [owner.id, replacement.id]);
    const saved = store.writeTaskPacket(taskPacket(owner.id, room.threadId, {
      goal: "Ship the room release",
      plan: [{ step: "Verify the installer", status: "active" }],
      completed: [{ note: "Built the installer", at: 90 }],
      evidence: [{ kind: "file", ref: "reports/green.json", note: "smoke tests passed" }],
      artifacts: [{ ref: "dist/orbit.exe", label: "Windows installer" }],
      blockers: [{ kind: "approval", note: "Awaiting release approval" }],
      nextAction: "Verify the installer",
      lastEventId: "event-1",
    }));
    if (!saved) throw new Error("room task packet was not saved");

    store.patchGroup(room.id, { memberIds: [replacement.id] });

    const expected = { ...saved, botId: replacement.id };
    expect(store.taskPacket(room.threadId)).toEqual(expected);
    expect(readTaskResumePacket(room.threadId)).toEqual(expected);
    expect(new Store(selection).taskPacket(room.threadId)).toEqual(expected);
  });

  it("finishes a room membership change when packet re-ownership cannot be written", () => {
    const store = new Store(selection);
    const owner = store.createBot();
    const replacement = store.createBot();
    const room = store.createGroup("Release", [owner.id, replacement.id]);
    const saved = store.writeTaskPacket(taskPacket(owner.id, room.threadId));
    if (!saved) throw new Error("room task packet was not saved");
    const events: string[] = [];
    store.onChange((change) => events.push(change.type));
    const write = vi.spyOn(taskState, "writeTaskResumePacket").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    let patched: ReturnType<Store["patchGroup"]> = null;

    try {
      patched = store.patchGroup(room.id, { memberIds: [replacement.id] });
      expect(write).toHaveBeenCalledWith({ ...saved, botId: replacement.id });
      expect(readTaskResumePacket(room.threadId)).toEqual(saved);
    } finally {
      write.mockRestore();
    }

    expect(patched?.memberIds).toEqual([replacement.id]);
    expect(events).toEqual(["group"]);
    const restarted = new Store(selection);
    const expected = { ...saved, botId: replacement.id };
    expect(restarted.group(room.id)?.memberIds).toEqual([replacement.id]);
    expect(restarted.taskPacket(room.threadId)).toEqual(expected);
    expect(readTaskResumePacket(room.threadId)).toEqual(expected);
  });

  describe("a task record that cannot be read", () => {
    // a failed read is not tried again for a few seconds; this moves the clock past that
    const passHold = () => vi.setSystemTime(Date.now() + 5_000);
    beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
    afterEach(() => vi.useRealTimers());

    it("starts after a crash and marks that record at its next read", () => {
      const store = new Store(selection);
      const held = store.createBot();
      const other = store.createBot();
      store.writeTaskPacket(taskPacket(held.id, held.threadId, { updatedAt: 123 }));
      store.writeTaskPacket(taskPacket(other.id, other.threadId, { updatedAt: 456 }));
      store.setActivity(held.id, "working");
      store.setActivity(other.id, "working");
      const raw = readFileSync(join(TASK_STATE_DIR, `${held.threadId}.json`), "utf8");

      const restore = unreadableTaskRecord(held.threadId);
      let recovered: Store;
      try {
        recovered = new Store(selection);
        expect(recovered.bot(held.id)?.activity).toBe("idle");
        expect(() => recovered.taskPacket(held.threadId)).toThrow(/EIO/);
      } finally {
        restore();
      }

      expect(readFileSync(join(TASK_STATE_DIR, `${held.threadId}.json`), "utf8")).toBe(raw);
      expect(recovered.taskPacket(other.threadId)).toMatchObject({ flushReason: "crash", updatedAt: 456 });
      passHold();
      expect(recovered.taskPacket(held.threadId)).toMatchObject({ flushReason: "crash", updatedAt: 123 });
      expect(new Store(selection).taskPacket(held.threadId)).toMatchObject({ flushReason: "crash", updatedAt: 123 });
    });

    it("finishes a room membership change and repairs the owner at the next read", () => {
      const store = new Store(selection);
      const owner = store.createBot();
      const replacement = store.createBot();
      const room = store.createGroup("Release", [owner.id, replacement.id]);
      const saved = store.writeTaskPacket(taskPacket(owner.id, room.threadId))!;
      const file = join(TASK_STATE_DIR, `${room.threadId}.json`);
      const raw = readFileSync(file, "utf8");
      const cold = new Store(selection);
      const events: string[] = [];
      cold.onChange((change) => events.push(change.type));

      const restore = unreadableTaskRecord(room.threadId);
      let patched: ReturnType<Store["patchGroup"]> = null;
      try {
        patched = cold.patchGroup(room.id, { memberIds: [replacement.id] });
      } finally {
        restore();
      }

      expect(patched?.memberIds).toEqual([replacement.id]);
      expect(events).toEqual(["group"]);
      expect(readFileSync(file, "utf8")).toBe(raw);
      expect(new Store(selection).group(room.id)?.memberIds).toEqual([replacement.id]);
      passHold();
      expect(cold.taskPacket(room.threadId)).toEqual({ ...saved, botId: replacement.id });
    });

    it("deletes a bot whose room record cannot be read", () => {
      const store = new Store(selection);
      const owner = store.createBot();
      const replacement = store.createBot();
      const room = store.createGroup("Release", [owner.id, replacement.id]);
      const saved = store.writeTaskPacket(taskPacket(owner.id, room.threadId))!;
      const cold = new Store(selection);

      const restore = unreadableTaskRecord(room.threadId);
      try {
        expect(cold.deleteBot(owner.id)).toBe(true);
      } finally {
        restore();
      }

      const restarted = new Store(selection);
      expect(restarted.bot(owner.id)).toBeNull();
      expect(restarted.group(room.id)?.memberIds).toEqual([replacement.id]);
      expect(restarted.taskPacket(room.threadId)).toEqual({ ...saved, botId: replacement.id });
    });

    it("pays one waited read, not one per view, while a record stays held, and shows it intact a short time after it reads", () => {
      const store = new Store(selection);
      const bot = store.createBot();
      const saved = store.writeTaskPacket(taskPacket(bot.id, bot.threadId))!;
      const cold = new Store(selection);
      const view = () => viewTaskState(bot.threadId, (threadId) => cold.taskPacket(threadId));
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const waits = vi.spyOn(Atomics, "wait").mockReturnValue("timed-out");
      const held = unreadableTaskRecord(bot.threadId, "EBUSY");
      try {
        for (let frame = 0; frame < 20; frame++) expect(view()).toBeUndefined();
        expect({ reads: held.reads(), waits: waits.mock.calls.length }).toEqual({ reads: 6, waits: 5 });
        // a writer, and close, still get the failure, never "no record", and touch no disk for it
        expect(() => cold.taskPacket(bot.threadId)).toThrow(/EBUSY/);
        expect(shutdownStampsForClose({ bots: cold.bots, groups: cold.groups, packetFor: (threadId) => cold.taskPacket(threadId) })).toEqual([]);
        expect({ reads: held.reads(), waits: waits.mock.calls.length }).toEqual({ reads: 6, waits: 5 });
        expect(log.mock.calls.filter(([line]) => String(line).includes("not read again for"))).toHaveLength(1);

        passHold();
        for (let frame = 0; frame < 20; frame++) expect(view()).toBeUndefined();
        expect({ reads: held.reads(), waits: waits.mock.calls.length }).toEqual({ reads: 12, waits: 10 });
      } finally {
        held();
      }
      try {
        expect(() => cold.taskPacket(bot.threadId)).toThrow(/EBUSY/);
        passHold();
        expect(view()).toEqual(saved);
        expect(cold.taskPacket(bot.threadId)).toEqual(saved);
        expect(readTaskResumePacket(bot.threadId)).toEqual(saved);
      } finally {
        waits.mockRestore();
        log.mockRestore();
      }
    });

    it("forgets a deleted chat's unreadable record and its waiting crash mark", () => {
      const store = new Store(selection);
      const bot = store.createBot();
      const chat = store.createTask(bot.id, "Second chat")!;
      store.writeTaskPacket(taskPacket(bot.id, chat.threadId));
      store.setActivity(bot.id, "working");
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const leftOut = () => log.mock.calls.filter(([line]) => String(line).includes(`${chat.threadId} could not be read; left out`)).length;
      const unreadable = () => {
        throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
      };
      const restore = unreadableTaskRecord(chat.threadId);
      let recovered: Store;
      try {
        recovered = new Store(selection);
        expect(viewTaskState(chat.threadId, (threadId) => recovered.taskPacket(threadId))).toBeUndefined();
      } finally {
        restore();
      }
      const memory = recovered as unknown as { crashMarks: Map<string, unknown>; failedTaskReads: { failed: Map<string, unknown> } };
      try {
        expect([memory.crashMarks.has(chat.threadId), memory.failedTaskReads.failed.has(chat.threadId), leftOut()]).toEqual([true, true, 1]);
        expect(recovered.deleteTask(bot.id, chat.threadId)).not.toBeNull();
        expect([memory.crashMarks.has(chat.threadId), memory.failedTaskReads.failed.has(chat.threadId)]).toEqual([false, false]);
        // the view no longer holds it either: a new failure under that id is logged again
        expect(viewTaskState(chat.threadId, unreadable)).toBeUndefined();
        expect(leftOut()).toBe(2);
      } finally {
        log.mockRestore();
      }
    });

    it("leaves that chat's asks out of another chat's turn and brings them back once it reads", () => {
      const store = new Store(selection);
      const bot = store.createBot();
      const ask = (id: string, text: string) => ({ id, ask: text, status: "open" as const, at: 100, changedAt: 100 });
      const first = bot.threadId;
      store.writeTaskPacket(taskPacket(bot.id, first, { asks: [ask("A1", "make the header smaller on phone")], lastAskId: 1 }));
      const second = store.createTask(bot.id, "Second chat")!;
      store.writeTaskPacket(taskPacket(bot.id, second.threadId, { asks: [ask("A1", "add dark mode to settings")], lastAskId: 1 }));
      const third = store.createTask(bot.id, "Third chat")!;
      const cold = new Store(selection);

      const restore = unreadableTaskRecord(first);
      let elsewhere: string[] = [];
      try {
        elsewhere = cold.otherChatAsks(bot.id, third.threadId, new Set()).map((row) => row.ask);
      } finally {
        restore();
      }

      expect(elsewhere).toEqual(["add dark mode to settings"]);
      passHold();
      expect(cold.otherChatAsks(bot.id, third.threadId, new Set()).map((row) => row.ask).sort()).toEqual(["add dark mode to settings", "make the header smaller on phone"]);
    });
  });

  it("re-owns a complete room task packet when its owner bot is deleted", () => {
    const store = new Store(selection);
    const owner = store.createBot();
    const replacement = store.createBot();
    const room = store.createGroup("Release", [owner.id, replacement.id]);
    const saved = store.writeTaskPacket(taskPacket(owner.id, room.threadId, {
      goal: "Ship the room release",
      plan: [{ step: "Verify the installer", status: "active" }],
      completed: [{ note: "Built the installer", at: 90 }],
      evidence: [{ kind: "file", ref: "reports/green.json", note: "smoke tests passed" }],
      artifacts: [{ ref: "dist/orbit.exe", label: "Windows installer" }],
      blockers: [{ kind: "approval", note: "Awaiting release approval" }],
      nextAction: "Verify the installer",
      lastEventId: "event-1",
    }));
    if (!saved) throw new Error("room task packet was not saved");

    store.deleteBot(owner.id);

    const expected = { ...saved, botId: replacement.id };
    expect(store.taskPacket(room.threadId)).toEqual(expected);
    expect(readTaskResumePacket(room.threadId)).toEqual(expected);
    expect(new Store(selection).taskPacket(room.threadId)).toEqual(expected);
  });

  it("finishes bot deletion when packet re-ownership cannot be written", () => {
    const store = new Store(selection);
    const owner = store.createBot();
    const replacement = store.createBot();
    const room = store.createGroup("Release", [owner.id, replacement.id]);
    const saved = store.writeTaskPacket(taskPacket(owner.id, room.threadId));
    if (!saved) throw new Error("room task packet was not saved");
    const workspace = workspaceDir(owner.id);
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "MEMORY.md"), "owner memory");
    const events: string[] = [];
    store.onChange((change) => events.push(change.type));
    const write = vi.spyOn(taskState, "writeTaskResumePacket").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    let deleted = false;

    try {
      deleted = store.deleteBot(owner.id);
      expect(write).toHaveBeenCalledWith({ ...saved, botId: replacement.id });
      expect(readTaskResumePacket(room.threadId)).toEqual(saved);
    } finally {
      write.mockRestore();
    }

    expect(deleted).toBe(true);
    expect(store.bot(owner.id)).toBeNull();
    expect(events).toEqual(["group", "thread.deleted", "bot.deleted"]);
    expect(existsSync(workspace)).toBe(false);
    const restarted = new Store(selection);
    const expected = { ...saved, botId: replacement.id };
    expect(restarted.bot(owner.id)).toBeNull();
    expect(restarted.messagesFor(owner.threadId)).toHaveLength(0);
    expect(restarted.taskPacket(room.threadId)).toEqual(expected);
    expect(readTaskResumePacket(room.threadId)).toEqual(expected);
  });

  it("deletes a room task packet when no valid member remains", () => {
    const store = new Store(selection);
    const owner = store.createBot();
    const room = store.createGroup("Release", [owner.id]);
    store.writeTaskPacket(taskPacket(owner.id, room.threadId));

    store.deleteBot(owner.id);

    expect(store.taskPacket(room.threadId)).toBeNull();
    expect(readTaskResumePacket(room.threadId)).toBeNull();
  });

  it("keeps a room's task packet and saved sessions through a start whose bot list does not load", () => {
    const store = new Store(selection);
    const owner = store.createBot();
    const room = store.createGroup("Release", [owner.id]);
    const saved = store.writeTaskPacket(taskPacket(owner.id, room.threadId))!;
    const path = join(DATA_DIR, "bots.json");
    const list = readFileSync(path, "utf8");
    writeFileSync(path, list.slice(0, -20));
    mkdirSync(SESSION_SYSTEM_DIR, { recursive: true });
    const session = join(SESSION_SYSTEM_DIR, "old-session.txt");
    writeFileSync(session, "kept");

    const failed = new Store(selection);
    expect(failed.botsFile).toBe("unreadable");
    expect(failed.taskPacket(room.threadId)).toBeNull();
    expect(readTaskResumePacket(room.threadId)).toEqual(saved);
    const added = failed.createBot();
    failed.patchGroup(room.id, { memberIds: [owner.id, added.id] });
    expect(failed.writeTaskPacket(taskPacket(added.id, room.threadId, { goal: "Something else" }))).toBeNull();
    expect(readTaskResumePacket(room.threadId)).toEqual(saved);
    expect(existsSync(session)).toBe(true);

    writeFileSync(path, list);
    expect(new Store(selection).taskPacket(room.threadId)).toEqual(saved);
  });

  it("rejects a packet whose task does not belong to its bot", () => {
    const store = new Store(selection);
    const bot = store.createBot();

    expect(store.writeTaskPacket(taskPacket("missing-bot", bot.threadId))).toBeNull();
    expect(readTaskResumePacket(bot.threadId)).toBeNull();
  });

  it("deletes a task packet with its transcript", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const task = store.createTask(bot.id)!;
    store.writeTaskPacket(taskPacket(bot.id, task.threadId));

    expect(store.deleteTask(bot.id, task.threadId)).not.toBeNull();
    expect(readTaskResumePacket(task.threadId)).toBeNull();
    expect(store.taskPacket(task.threadId)).toBeNull();
  });

  it("marks a saved packet when the app recovers a crashed turn", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.writeTaskPacket(taskPacket(bot.id, bot.threadId, { updatedAt: 123 }));
    store.setActivity(bot.id, "working");

    const recovered = new Store(selection);

    expect(recovered.bot(bot.id)?.activity).toBe("idle");
    expect(recovered.taskPacket(bot.threadId)).toMatchObject({
      flushReason: "crash",
      updatedAt: 123,
    });
  });

  it("marks the detached task that was running when the app crashed", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const routineTask = store.createTask(bot.id, "Weekly routine", false)!;
    store.writeTaskPacket(taskPacket(bot.id, bot.threadId));
    store.writeTaskPacket(taskPacket(bot.id, routineTask.threadId));
    store.setActivity(bot.id, "working", routineTask.threadId);

    const recovered = new Store(selection);

    expect(recovered.taskPacket(bot.threadId)?.flushReason).toBe("progress");
    expect(recovered.taskPacket(routineTask.threadId)?.flushReason).toBe("crash");
  });

  it("marks a room packet crash when the speaker died mid-turn there", () => {
    const store = new Store(selection);
    const member = store.createBot();
    const room = store.createGroup("Two bots", [member.id]);
    store.writeTaskPacket(taskPacket(member.id, member.threadId));
    store.writeTaskPacket(taskPacket(member.id, room.threadId, { goal: "Ship the room brief" }));
    store.setActivity(member.id, "working", room.threadId);

    const recovered = new Store(selection);

    expect(recovered.bot(member.id)?.activity).toBe("idle");
    expect(recovered.taskPacket(room.threadId)).toMatchObject({
      flushReason: "crash",
      goal: "Ship the room brief",
    });
    expect(recovered.taskPacket(member.threadId)?.flushReason).toBe("progress");
  });

  it("names the member that was speaking on a room crash packet", () => {
    const store = new Store(selection);
    const first = store.createBot();
    const speaker = store.createBot();
    const room = store.createGroup("Two bots", [first.id, speaker.id]);
    store.writeTaskPacket(taskPacket(first.id, room.threadId));
    store.setActivity(speaker.id, "working", room.threadId);

    const recovered = new Store(selection);

    expect(recovered.taskPacket(room.threadId)).toMatchObject({ flushReason: "crash", botId: speaker.id });
  });

  it("seeds a room crash packet from the last line shown when a join stored the lines in another order", () => {
    const store = new Store(selection);
    const member = store.createBot();
    const [joined, plain] = [["m2", "m0"], ["m0", "m1"]].map((parents) => {
      const room = store.createGroup("Two bots", [member.id]);
      const line = (id: string, parentId: string | null): Message => ({ id, role: "user", kind: "text", text: `do ${id}`, at: 1, parentId, sendId: `send-${id}` });
      replaceThread(room.threadId, [line("m0", null), line("m1", parents[0]!), line("m2", parents[1]!)], parents[0] === "m2" ? "m1" : "m2");
      return room;
    });
    store.setActivity(member.id, "working", joined!.threadId);

    const recovered = new Store(selection);

    expect(recovered.taskPacket(joined!.threadId)).toMatchObject({ flushReason: "crash", instructionId: "m1" });
    expect(recovered.lastInstruction(plain!.threadId)?.messageId).toBe("m2");
    expect(recovered.loaded(plain!.threadId)).toBe(false);
  });

  it("seeds a room crash packet from the last room instruction when none was saved", () => {
    const store = new Store(selection);
    const member = store.createBot();
    const room = store.createGroup("Two bots", [member.id]);
    store.appendMessage(room.threadId, { role: "user", kind: "text", text: "Finish the room brief", at: 1 });
    store.setActivity(member.id, "working", room.threadId);
    const beforeRecover = Date.now();

    const recovered = new Store(selection);
    const packet = recovered.taskPacket(room.threadId);

    expect(recovered.bot(member.id)?.activity).toBe("idle");
    expect(packet).toMatchObject({
      flushReason: "crash",
      botId: member.id,
      threadId: room.threadId,
      goal: "Finish the room brief",
      nextAction: "Finish the room brief",
    });
    expect(packet?.updatedAt).toBeGreaterThanOrEqual(beforeRecover);
    expect(recovered.taskPacket(member.threadId)).toBeNull();
  });

  it("seeds a crash packet from the last user instruction when none was saved", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Finish the weekly brief", at: 1 });
    store.setActivity(bot.id, "working");
    const beforeRecover = Date.now();

    const recovered = new Store(selection);
    const packet = recovered.taskPacket(bot.threadId);

    expect(recovered.bot(bot.id)?.activity).toBe("idle");
    expect(packet).toMatchObject({
      flushReason: "crash",
      botId: bot.id,
      threadId: bot.threadId,
      goal: "Finish the weekly brief",
      nextAction: "Finish the weekly brief",
    });
    expect(packet?.updatedAt).toBeGreaterThanOrEqual(beforeRecover);
  });

  it("markTaskDispatched persists the latest instance and model", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.markTaskDispatched(bot.id, bot.threadId, "codex", "gpt-5.1");
    store.markTaskDispatched(bot.id, bot.threadId, "codex", "gpt-5.2");

    const task = new Store(selection).taskByThread(bot.id, bot.threadId);
    expect(task?.lastInstanceId).toBe("codex");
    expect(task?.lastModel).toBe("gpt-5.2");
  });

  it("a pane note a wake delivered stays delivered after a restart", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Run worker" });
    const note = store.appendMessage(bot.threadId, { role: "bot", kind: "note", text: "[pane worker01] DONE: result 42" });
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "I applied result 42" });
    store.setResumeCursor(bot.id, "claude", "native-session", bot.threadId);
    expect(store.taskByThread(bot.id, bot.threadId)?.paneNotesDeliveredId).toBeUndefined();
    store.markPaneNotesDelivered(bot.id, bot.threadId, note.id);

    const reopened = new Store(selection);
    const task = reopened.taskByThread(bot.id, bot.threadId);
    expect(task?.resumeCursors.claude).toBe("native-session");
    expect(paneNotesForTurn(reopened.activePath(bot.threadId), new Set(), task?.paneNotesDeliveredId ?? undefined, false).notes).toEqual([]);
    reopened.markPaneNotesDelivered(bot.id, bot.threadId, undefined);
    expect(new Store(selection).taskByThread(bot.id, bot.threadId)?.paneNotesDeliveredId).toBe(note.id);
  });

  it("renameModel moves saved Claude selections off a retired model and leaves other engines", () => {
    const store = new Store(selection);
    const claude = store.createBot();
    const droid = store.createBot({ modelSelection: { instanceId: "droid", model: "claude-sonnet-5" } });
    store.markTaskDispatched(claude.id, claude.threadId, "claude", "claude-sonnet-5");

    store.renameModel(["claude"], "claude-sonnet-5", "claude-sonnet-5-5");

    const reloaded = new Store(selection);
    expect(reloaded.bot(claude.id)?.modelSelection.model).toBe("claude-sonnet-5-5");
    expect(reloaded.taskByThread(claude.id, claude.threadId)?.lastModel).toBe("claude-sonnet-5-5");
    expect(reloaded.bot(droid.id)?.modelSelection.model).toBe("claude-sonnet-5");
  });

  it.each([
    ["claude", "claude-haiku-4-5", "claude-haiku-5-5"],
    ["codex", "gpt-5.6-terra", "gpt-6.1-terra"],
  ])("renameModel moves %s pins and task continuity to the replacement model", (instanceId, from, to) => {
    const store = new Store(selection);
    const bot = store.createBot({ modelSelection: { instanceId, model: from } });
    const droid = store.createBot({ modelSelection: { instanceId: "droid", model: from } });
    store.markTaskDispatched(bot.id, bot.threadId, instanceId, from);
    store.markTaskDispatched(droid.id, droid.threadId, "droid", from);

    store.renameModel([instanceId], from, to);

    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)?.modelSelection.model).toBe(to);
    expect(reloaded.taskByThread(bot.id, bot.threadId)?.lastModel).toBe(to);
    expect(reloaded.bot(droid.id)?.modelSelection.model).toBe(from);
    expect(reloaded.taskByThread(droid.id, droid.threadId)?.lastModel).toBe(from);
  });

  it("moves a bot saved on a retired Gemini Flash id to 3.8 Flash at the same effort", () => {
    const store = new Store(selection);
    const bots = RETIRED_GEMINI_FLASH_IDS.map(([from]) => {
      const bot = store.createBot({ modelSelection: { instanceId: "antigravity", model: from } });
      store.markTaskDispatched(bot.id, bot.threadId, "antigravity", from);
      return { bot, from };
    });
    const other = store.createBot({ modelSelection: { instanceId: "droid", model: "gemini-3.7-flash-high" } });

    for (const [from, to] of RETIRED_GEMINI_FLASH_IDS) store.renameModel(["antigravity"], from, to);

    const reloaded = new Store(selection);
    expect(bots).toHaveLength(9);
    for (const { bot, from } of bots) {
      const effort = from.split("-").pop();
      expect(reloaded.bot(bot.id)?.modelSelection.model).toBe(`gemini-3.8-flash-${effort}`);
      expect(reloaded.taskByThread(bot.id, bot.threadId)?.lastModel).toBe(`gemini-3.8-flash-${effort}`);
    }
    expect(reloaded.bot(other.id)?.modelSelection.model).toBe("gemini-3.7-flash-high");
  });

  const moveReplaced = (store: Store, engine: ReplacedModel["engine"], instanceId: string) => {
    for (const { from, to, resetSession } of replacedModelMoves(engine)) store.renameModel([instanceId], from, to, resetSession ? { resetSession } : {});
  };

  it.each(["opus", "sonnet"])("moves saved, pending and task picks for Claude %s 5.5 on reload", (family) => {
    const store = new Store(selection);
    const from = `claude-${family}-5-5`;
    const to = `claude-${family}-5-6`;
    const bot = store.createBot({ modelSelection: { instanceId: "claude", model: from, effort: "high" } });
    store.markTaskDispatched(bot.id, bot.threadId, "claude", from);
    store.patchBot(bot.id, { pendingModelSelection: { instanceId: "claude", model: from, effort: "xhigh" } });
    moveReplaced(store, "claudeAgent", "claude");
    expect(bot.modelSelection).toMatchObject({ model: to, effort: "high" });
    expect(bot.pendingModelSelection).toMatchObject({ model: to, effort: "xhigh" });
    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)?.modelSelection).toMatchObject({ model: to, effort: "xhigh" });
    expect(reloaded.taskByThread(bot.id, bot.threadId)?.lastModel).toBe(to);
  });

  it("moves a bot saved on any replaced Codex model to its current one and keeps its effort", () => {
    const store = new Store(selection);
    const saved = [["gpt-6-sol", "gpt-6.2-sol", "low"], ["gpt-6.1-sol", "gpt-6.2-sol", "high"], ["gpt-6-astra", "gpt-6.2-astra", "xhigh"], ["gpt-5.6-terra", "gpt-6.1-terra", "medium"]] as const;
    const bots = saved.map(([model, , effort]) => store.createBot({ modelSelection: { instanceId: "codex", model, effort } }));

    moveReplaced(store, "codex", "codex");

    const reloaded = new Store(selection);
    expect(bots.map((bot) => reloaded.bot(bot.id)?.modelSelection)).toEqual(saved.map(([, model, effort]) => ({ instanceId: "codex", model, effort })));
  });

  it.each([
    ["claude-opus-4-6-thinking", "gemini-4-neon-high"],
    ["claude-sonnet-4-6", "gemini-4-neon-high"],
    ["gpt-oss-120b-medium", "gemini-4-neon-high"],
  ])("moves saved, pending and task picks on retired agy model %s to %s, effort kept", (from, to) => {
    const store = new Store(selection);
    const bot = store.createBot({ modelSelection: { instanceId: "antigravity", model: from, effort: "high" } });
    store.markTaskDispatched(bot.id, bot.threadId, "antigravity", from);
    store.patchBot(bot.id, { pendingModelSelection: { instanceId: "antigravity", model: from, effort: "low" } });

    moveReplaced(store, "antigravityAgent", "antigravity");

    expect(store.bot(bot.id)?.modelSelection).toEqual({ instanceId: "antigravity", model: to, effort: "high" });
    expect(store.bot(bot.id)?.pendingModelSelection).toEqual({ instanceId: "antigravity", model: to, effort: "low" });
    // an idle bot's saved pending pick becomes its pick on the next load
    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)?.modelSelection).toEqual({ instanceId: "antigravity", model: to, effort: "low" });
    expect(reloaded.taskByThread(bot.id, bot.threadId)?.lastModel).toBe(to);
  });

  it("moves every bot saved on Grok 4.6 to Grok 4.7 in one save, pinned, Automatic and hidden, on any Grok account", () => {
    const store = new Store(selection);
    const pinned = store.createBot({ modelSelection: { instanceId: "grok", model: "grok-4.6", mode: "pinned", effort: "xhigh" } });
    const automatic = store.createBot({ modelSelection: { instanceId: "grok", model: "grok-4.6", mode: "automatic", effort: "medium" } });
    const hidden = store.createBot({ modelSelection: { instanceId: "grok", model: "grok-4.6", mode: "pinned", effort: "low" } });
    store.patchBot(hidden.id, { hidden: true });
    store.appendMessage(automatic.threadId, { role: "user", kind: "text", text: "Continue" });
    store.markTaskDispatched(automatic.id, automatic.threadId, "grok-account", "grok-4.6");
    store.setResumeCursor(automatic.id, "grok-account", "grok-session", automatic.threadId);
    const save = vi.spyOn(store, "saveBots");
    const start = () => {
      for (const { from, to, resetSession } of replacedModelMoves("grokAgent")) store.renameModel(["grok", "grok-account"], from, to, resetSession ? { resetSession } : {});
    };

    start();
    start();

    expect(save).toHaveBeenCalledTimes(1);
    const reloaded = new Store(selection);
    expect([pinned, automatic, hidden].map((bot) => reloaded.bot(bot.id)?.modelSelection)).toEqual([
      { instanceId: "grok", model: "grok-4.7", mode: "pinned", effort: "xhigh" },
      { instanceId: "grok", model: "grok-4.7", mode: "automatic", effort: "medium" },
      { instanceId: "grok", model: "grok-4.7", mode: "pinned", effort: "low" },
    ]);
    expect(reloaded.bot(hidden.id)?.hidden).toBe(true);
    const task = reloaded.taskByThread(automatic.id, automatic.threadId)!;
    expect(task.lastModel).toBe("grok-4.7");
    expect(task.resumeCursors["grok-account"]).toBe("grok-session");
  });

  it("a new replaced-models row moves a saved bot with no other code change", () => {
    const rows = REPLACED_MODELS as ReplacedModel[];
    rows.push({ engine: "codex", from: "old-x", to: "new-x", fromLabel: "Old X", toLabel: "New X" });
    try {
      const store = new Store(selection);
      const bot = store.createBot({ modelSelection: { instanceId: "codex", model: "old-x", effort: "high" } });
      moveReplaced(store, "codex", "codex");
      expect(new Store(selection).bot(bot.id)?.modelSelection).toEqual({ instanceId: "codex", model: "new-x", effort: "high" });
    } finally {
      rows.pop();
    }
  });

  it("renameModel resets migrated Codex sessions and keeps Claude sessions", () => {
    const store = new Store(selection);
    const codex = store.createBot({ modelSelection: { instanceId: "codex", model: "gpt-5.6-terra" } });
    const claude = store.createBot({ modelSelection: { instanceId: "claude", model: "claude-haiku-4-5" } });
    store.appendMessage(codex.threadId, { role: "user", kind: "text", text: "Continue" });
    store.appendMessage(claude.threadId, { role: "user", kind: "text", text: "Continue" });
    store.markTaskDispatched(codex.id, codex.threadId, "codex", "gpt-5.6-terra");
    store.markTaskDispatched(claude.id, claude.threadId, "claude", "claude-haiku-4-5");
    store.setResumeCursor(codex.id, "codex", "codex-session", codex.threadId);
    store.setResumeCursor(claude.id, "claude", "claude-session", claude.threadId);
    store.markResumeSeeded(codex.id, codex.threadId, { instanceId: "codex", cursor: "codex-session", compactionId: null });
    store.markProviderSessionBound(codex.id, codex.threadId, "user-1");
    store.recordNativePrompt(codex.id, codex.threadId, "codex", { first: 10, last: 20 });

    store.renameModel(["codex"], "gpt-5.6-terra", "gpt-6.1-terra", { resetSession: true });
    store.renameModel(["codex"], "gpt-5.6-terra", "gpt-6.1-terra", { resetSession: true });

    const reloaded = new Store(selection);
    const codexTask = reloaded.taskByThread(codex.id, codex.threadId)!;
    const claudeTask = reloaded.taskByThread(claude.id, claude.threadId)!;
    expect(reloaded.bot(codex.id)?.modelSelection.model).toBe("gpt-6.1-terra");
    expect(codexTask.lastModel).toBe("gpt-6.1-terra");
    expect(codexTask.resumeCursors.codex).toBeUndefined();
    expect(codexTask.resumeSeed).toBeUndefined();
    expect(codexTask.nativePrompt).toBeUndefined();
    expect(codexTask.providerSessionBoundId).toBeUndefined();
    expect(engineIsFresh({
      instanceId: "codex", model: "gpt-6.1-terra", lastInstanceId: codexTask.lastInstanceId, lastModel: codexTask.lastModel,
      sessionModelSwitch: "unsupported", resumeCursors: codexTask.resumeCursors,
      transcript: [{ role: "user", text: "Continue" }],
    })).toBe(true);
    expect(claudeTask.resumeCursors.claude).toBe("claude-session");
    expect(reloaded.bot(claude.id)?.modelSelection.model).toBe("claude-haiku-4-5");
  });

  it("renameModel skips a bot record with no modelSelection", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    delete (bot as { modelSelection?: unknown }).modelSelection;

    expect(() => store.renameModel(["claude"], "claude-sonnet-5", "claude-sonnet-5-5")).not.toThrow();
  });

  it("seedIfEmpty creates exactly one starter bot, once", () => {
    const store = new Store(selection);
    store.seedIfEmpty();
    expect(store.bots).toHaveLength(1);
    store.seedIfEmpty();
    expect(store.bots).toHaveLength(1);

    const reloaded = new Store(selection);
    reloaded.seedIfEmpty();
    expect(reloaded.bots).toHaveLength(1);
  });

  it("tells a missing bots.json from one that loaded", () => {
    expect(new Store(selection).botsFile).toBe("missing");
    new Store(selection).createBot();
    expect(new Store(selection).botsFile).toBe("loaded");
  });

  it.each(['[{"id":', "null", "{}", "5", "[null]", "[5]", '["bot"]', "[false]", "[[]]", "[{}]"])(
    "preserves unreadable bots.json containing %s",
    (contents) => {
      mkdirSync(DATA_DIR, { recursive: true });
      const path = join(DATA_DIR, "bots.json");
      writeFileSync(path, contents);
      const store = new Store(selection);
      expect(store.botsFile).toBe("unreadable");
      expect(store.bots).toEqual([]);
      expect(readFileSync(path, "utf8")).toBe(contents);
    },
  );

  it.each([
    ["a file cut off in its next row", (row: string) => `[${row},{"id":"lost \\" } ]","threadId":"t`],
    ["a file cut off right after it", (row: string) => `[${row}`],
    ["null", (row: string) => `[${row},null]`],
    ["a row that is no JSON", (row: string) => `[{"id": bad},${row}]`],
  ])("keeps a good bot and group beside %s, with a copy before anything is saved", (_what, damage) => {
    const first = new Store(selection);
    const bot = first.createBot({ name: "하늘 [}" }, { seedMessages: false });
    const group = first.createGroup("Team {", [bot.id]);
    const damaged = Object.fromEntries(["bots", "groups"].map((name) => {
      const path = join(DATA_DIR, `${name}.json`);
      const text = damage(JSON.stringify(JSON.parse(readFileSync(path, "utf8"))[0]));
      writeFileSync(path, text);
      return [name, text];
    }));
    for (let start = 0; start < 2; start++) {
      const store = new Store(selection);
      for (const [name, text] of Object.entries(damaged)) {
        const kept = readdirSync(DATA_DIR).filter((file) => file.startsWith(`${name}.bad-`));
        expect(kept.map((file) => readFileSync(join(DATA_DIR, file), "utf8"))).toEqual([text]);
      }
      expect(store.bot(bot.id)?.name).toBe("하늘 [}");
      expect(store.group(group.id)?.name).toBe("Team {");
      if (start === 0) {
        // the lost row may still be a bot, so nothing may take it for a deleted one
        expect(store.botsFile).toBe("unreadable");
        store.createBot({ name: "Next" }, { seedMessages: false });
      }
    }
  });

  it.each([42, {}, [null], true])("starts with a chief of staff whose section is %j", (section) => {
    const bot = new Store(selection).createBot({ name: "Chief" }, { seedMessages: false });
    const path = join(DATA_DIR, "bots.json");
    const damaged = JSON.stringify([{ ...JSON.parse(readFileSync(path, "utf8"))[0], chiefOfStaff: true, section, busy: true }]);
    writeFileSync(path, damaged);
    const store = new Store(selection);
    expect(store.bot(bot.id)).toMatchObject({ name: "Chief", chiefOfStaff: true });
    expect(store.bot(bot.id)?.section).toBeUndefined();
    expect(store.botsFile).toBe("loaded");
    const kept = readdirSync(DATA_DIR).filter((name) => name.startsWith("bots.bad-"));
    expect(kept.map((name) => readFileSync(join(DATA_DIR, name), "utf8"))).toEqual([damaged]);
  });

  it("keeps the thread of an older bot without tasks and clears its busy state", () => {
    mkdirSync(DATA_DIR, { recursive: true });
    const bot = { id: "helper", threadId: "old-chat", name: "하늘", createdAt: 1650000000000, busy: true, activity: "working" };
    writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify([bot]));
    const store = new Store(selection);
    expect(store.botsFile).toBe("loaded");
    expect(store.bots).toMatchObject([{ name: "하늘", busy: false, activity: "idle", tasks: [{ threadId: "old-chat" }] }]);
  });

  it("sets an unreadable bots.json aside before the first save", () => {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(join(DATA_DIR, "bots.json"), '[{"id": "bot-1"');
    const store = new Store(selection);
    store.createBot({ name: "First" }, { seedMessages: false });
    store.createBot({ name: "Second" }, { seedMessages: false });
    const kept = readdirSync(DATA_DIR).filter((name) => /^bots\.bad-\d+\.json$/.test(name));
    expect(kept).toHaveLength(1);
    expect(readFileSync(join(DATA_DIR, kept[0]!), "utf8")).toBe('[{"id": "bot-1"');
    expect(new Store(selection).bots.map((bot) => bot.name)).toEqual(["Second", "First"]);
    expect(store.botsFile).toBe("unreadable");
  });

  it("sets an unreadable groups.json aside before the first save", () => {
    const bot = new Store(selection).createBot({ name: "Member" }, { seedMessages: false });
    writeFileSync(join(DATA_DIR, "groups.json"), '[{"id": "room-1"');
    const store = new Store(selection);
    expect(store.groups).toEqual([]);
    expect(readFileSync(join(DATA_DIR, "groups.json"), "utf8")).toBe('[{"id": "room-1"');
    store.createGroup("Team", [bot.id]);
    const kept = readdirSync(DATA_DIR).filter((name) => /^groups\.bad-\d+\.json$/.test(name));
    expect(kept).toHaveLength(1);
    expect(readFileSync(join(DATA_DIR, kept[0]!), "utf8")).toBe('[{"id": "room-1"');
    expect(new Store(selection).groups.map((group) => group.name)).toEqual(["Team"]);
  });

  it("createBot recreates a lost bot under its old id", () => {
    const store = new Store(selection);
    expect(store.createBot({ name: "Tutor" }, { seedMessages: false, id: "lost-bot" }).id).toBe("lost-bot");
    expect(new Store(selection).bot("lost-bot")?.name).toBe("Tutor");
  });

  it("chains appended messages and keeps the newest as active leaf", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const greeting = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "hello" });
    const user = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hi" });

    const messages = store.messagesFor(bot.threadId);
    expect(user.parentId).toBe(greeting.id);
    expect(store.activeLeaf(bot.threadId)).toBe(user.id);
    expect(store.activePath(bot.threadId).map((m) => m.id)).toEqual(messages.map((m) => m.id));
  });

  it("finds a moved line near the end without indexing the entire chat", () => {
    let reads = 0;
    const rows = Array.from({ length: 40_000 }, (_, i): Message => ({
      get id() { reads++; return `r${i}`; }, parentId: `r${i - 1}`, role: "user", kind: "text", text: "", at: i,
    }));
    const store = new Store(selection);
    vi.spyOn(store, "messagesFor").mockReturnValue(rows);
    expect(store.linesUp("t", "r39781", 200, rows.length)[0]?.id).toBe("r39582");
    expect(reads).toBeLessThan(rows.length);
  });

  it("walks up between two far places without reading the chat again for each line", () => {
    const order = Array.from({ length: 50 }, (_, i) => [i, i + 4950]).flat();
    let reads = 0;
    const rows = Array.from({ length: 5000 }, (_, i): Message => {
      const above = order[order.indexOf(i) - 1];
      return { get id() { reads++; return `r${i}`; }, parentId: above === undefined ? null : `r${above}`, role: "user", kind: "text", text: "", at: i };
    });
    const store = new Store(selection);
    vi.spyOn(store, "messagesFor").mockReturnValue(rows);
    const up = () => store.linesUp("t", "r4999", 100, rows.length).map((row) => row.id);
    expect(up()).toEqual(order.map((i) => `r${i}`));
    expect(reads).toBeLessThan(20 * rows.length);
    rows.unshift({ ...rows[0]!, id: "new" });
    expect(up()).toEqual(order.map((i) => `r${i}`));
  });

  it.each(["bot", "room", "new room", "new task", "switch", "rename", "delete"])("leaves the saved conversation in place after a failed %s change", (change) => {
    const store = new Store(selection);
    const bot = store.createBot();
    const group = store.createGroup("Room", [bot.id]);
    const first = group.threadId;
    store.createGroupTask(group.id, "Next");
    store.flushSaves();
    const before = structuredClone({ bot, groups: store.groups });
    const write = vi.spyOn(atomic, "writeFileAtomic").mockImplementation(() => { throw new Error("disk full"); });
    try {
      expect(() => {
        switch (change) {
          case "bot": return store.patchBot(bot.id, { name: "New", unread: false });
          case "room": return store.patchGroup(group.id, { name: "New", busyBotId: bot.id, pinnedMessageId: "row" });
          case "new room": return store.createGroup("Another", [bot.id]);
          case "new task": return store.createGroupTask(group.id);
          case "switch": return store.switchGroupTask(group.id, first);
          case "rename": return store.renameGroupTask(group.id, first, "New");
          case "delete": return store.deleteGroupTask(group.id, first);
        }
      }).toThrow("disk full");
    } finally {
      write.mockRestore();
    }
    expect({ bot, groups: store.groups }).toEqual(before);
    expect(store.group(group.id)).toBe(group);
  });

  it.each(["add", "switch", "rename", "delete", "sync delete", "new bot", "remove bot", "reorder"])("keeps both private chats after a failed %s", (change) => {
    const store = new Store(selection);
    const bot = store.createBot();
    const other = store.createBot();
    const first = bot.threadId;
    const row = store.appendMessage(first, { role: "user", kind: "text", text: "Keep" });
    store.createTask(bot.id);
    store.flushSaves();
    const before = structuredClone(store.bots);
    const write = vi.spyOn(atomic, "writeFileAtomic").mockImplementation(() => { throw new Error("disk full"); });
    try {
      expect(() => {
        switch (change) {
          case "add": return store.createTask(bot.id);
          case "switch": return store.switchTask(bot.id, first);
          case "rename": return store.renameTask(bot.id, first, "New");
          case "delete": return store.deleteTask(bot.id, first);
          case "sync delete": return store.removeSyncedTask(bot.id, first);
          case "new bot": return store.createBot();
          case "remove bot": return store.deleteBot(bot.id);
          case "reorder": return store.reorderBots([bot.id, other.id]);
        }
      }).toThrow("disk full");
    } finally {
      write.mockRestore();
    }
    expect(store.bots).toEqual(before);
    expect(new Store(selection).row(first, row.id)?.text).toBe("Keep");
  });

  it.each([
    "main", "pin", "reset", "note", "skip", "deliver", "reaction", "model", "dispatch", "follow", "import",
    "cursor", "clear", "bound", "prompt", "shorten", "undo shorten", "tell", "forget", "usage", "project", "unpin", "repos",
  ])("keeps saved bot and task records after a failed %s change", change => {
    const store = new Store(selection);
    const bot = store.createBot();
    const first = bot.threadId;
    store.appendMessage(first, { role: "user", kind: "text", text: "first" });
    const task = store.createTask(bot.id)!;
    if (change === "reset") store.pinTaskCwd(bot.id, task.threadId, "work");
    if (change === "clear" || change === "prompt") store.setResumeCursor(bot.id, "test", "session");
    if (change === "unpin") store.rememberProjectCwd(bot.id, "work");
    if (change === "undo shorten") store.markShortened(bot.id, task.threadId, "test", "session");
    if (change === "forget") store.markTold(bot.id, task.threadId, "test", "session", ["x"]);
    store.flushSaves();
    const before = structuredClone(bot);
    const write = vi.spyOn(atomic, "writeFileAtomic").mockImplementation(() => { throw new Error("disk full"); });
    try {
      expect(() => {
        switch (change) {
          case "main": return store.setChiefOfStaff(bot.id);
          case "pin": return store.pinTaskCwd(bot.id, task.threadId, "work");
          case "reset": return store.resetTasksForCwdChange(bot.id);
          case "note": return store.holdPaneNotes(bot.id, task.threadId, ["line"]);
          case "skip": return store.markPaneNotesSkipped(bot.id, task.threadId, "line");
          case "deliver": return store.markPaneNotesDelivered(bot.id, task.threadId, "line");
          case "reaction": return store.markReactionsDelivered(bot.id, task.threadId, ["line"]);
          case "model": return store.renameModel(["claude"], selection().model, "new");
          case "dispatch": return store.markTaskDispatched(bot.id, task.threadId, "test", "new");
          case "cursor": return store.setResumeCursor(bot.id, "test", "new");
          case "clear": return store.clearResumeCursors(bot.id);
          case "bound": return store.markProviderSessionBound(bot.id, task.threadId, "row");
          case "prompt": return store.recordNativePrompt(bot.id, task.threadId, "test", { first: 5, last: 10 });
          case "shorten": return store.markShortened(bot.id, task.threadId, "test", "session");
          case "undo shorten": return store.clearShortened(bot.id, task.threadId, "test", "session");
          case "tell": return store.markTold(bot.id, task.threadId, "test", "session", ["x"]);
          case "forget": return store.clearTold(bot.id, task.threadId, "test", "session");
          case "usage": return store.addTaskUsage(bot.id, task.threadId, { input: 3, output: 2, costUsd: null });
          case "project": return store.rememberProjectCwd(bot.id, "work");
          case "unpin": return store.forgetProjectCwd(bot.id);
          case "repos": return store.rememberRepos(bot.id, ["work"]);
          case "follow": return store.followNewestTask(bot.id);
          case "import": return store.adoptSyncedTask(bot.id, { ...task, title: "changed" }, [], null);
        }
      }).toThrow("disk full");
    } finally {
      write.mockRestore();
    }
    expect(bot).toEqual(before);
    expect(store.taskByThread(bot.id, task.threadId)).toBe(task);
  });

  it("can clear a room's busy flag even when its file cannot be written", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const group = store.createGroup("Room", [bot.id]);
    store.patchGroup(group.id, { busyBotId: bot.id });
    const write = vi.spyOn(atomic, "writeFileAtomic").mockImplementation(() => { throw new Error("disk full"); });
    try {
      store.patchGroup(group.id, { busyBotId: null });
      expect(group.busyBotId).toBeNull();
      expect(write).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
    }
  });

  it("keeps the durable path after an append write fails", async () => {
    const { closeMessageDb } = await import("./message-db.ts");
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const first = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "first" });
    store.setSyncWriter(() => { throw new Error("disk full"); });
    expect(() => store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "failed" })).toThrow("disk full");
    store.setSyncWriter(undefined);
    const last = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "last" });
    closeMessageDb();
    const reloaded = new Store(selection);
    expect(reloaded.activePath(bot.threadId).map((row) => row.id)).toEqual([first.id, last.id]);
    expect(store.messagesFor(bot.threadId).map((row) => row.text)).toEqual(["first", "last"]);
    expect(reloaded.messagesFor(bot.threadId).map((row) => row.text)).toEqual(["first", "last"]);
  });

  it.each(["edit", "switch"])("keeps the saved branch and the next line's parent after a failed %s", async (action) => {
    const { closeMessageDb, readMessage } = await import("./message-db.ts");
    const store = new Store(selection);
    const { threadId } = store.createBot({}, { seedMessages: false });
    const line = store.appendMessage(threadId, { role: "user", kind: "text", text: "first" });
    if (action === "switch") store.branchMessage(threadId, line.id, "second");
    const reply = store.appendMessage(threadId, { role: "bot", kind: "text", text: "reply" });
    const path = store.activePath(threadId).map((row) => row.id);
    const rows = store.messagesFor(threadId).map((row) => row.id);
    store.setSyncWriter(() => { throw new Error("disk full"); });
    expect(() => action === "edit" ? store.branchMessage(threadId, line.id, "changed") : store.setActiveLeaf(threadId, line.id)).toThrow("disk full");
    store.setSyncWriter(undefined);
    expect(store.activePath(threadId).map((row) => row.id)).toEqual(path);
    expect(store.messagesFor(threadId).map((row) => row.id)).toEqual(rows);
    const last = store.appendMessage(threadId, { role: "user", kind: "text", text: "next" });
    expect(readMessage(threadId, last.parentId!)?.id).toBe(reply.id);
    closeMessageDb();
    expect(new Store(selection).activePath(threadId).map((row) => row.id)).toEqual([...path, last.id]);
  });

  it("keeps the saved picture when dropping its pixels fails", () => {
    const store = new Store(selection);
    const { threadId } = store.createBot({}, { seedMessages: false });
    const picture = () => store.appendMessage(threadId, { role: "bot", kind: "screen", png: "frame" });
    const first = picture();
    store.messagesFor(threadId);
    for (let i = 0; i < 3; i++) picture();
    store.setSyncWriter((_thread, changes, write) => {
      if (changes.length === 1) throw new Error("disk full");
      write();
    });
    expect(picture).toThrow("disk full");
    expect(store.row(threadId, first.id)?.png).toBe("frame");
    expect(store.messagesFor(threadId)).toEqual(new Store(selection).messagesFor(threadId));
  });

  it("branchMessage forks at the edited message and hides the old tail", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const original = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "v1" });
    const reply = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "answer to v1" });

    const edited = store.branchMessage(bot.threadId, original.id, "v2")!;
    expect(edited.parentId).toBe(original.parentId); // sibling, not child
    expect(store.activeLeaf(bot.threadId)).toBe(edited.id);

    const path = store.activePath(bot.threadId);
    expect(path.map((m) => m.text)).toContain("v2");
    expect(path.map((m) => m.text)).not.toContain("v1");
    expect(path.map((m) => m.id)).not.toContain(reply.id);
    // the abandoned branch still exists in the tree
    expect(store.messagesFor(bot.threadId).map((m) => m.id)).toContain(original.id);

    expect(store.branchMessage(bot.threadId, "nope", "x")).toBeNull();
  });

  it("setActiveLeaf switches branches and descends to the newest leaf", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const original = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "v1" });
    const reply = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "answer to v1" });
    store.branchMessage(bot.threadId, original.id, "v2");
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "answer to v2" });

    // back to the original branch: the leaf is v1's reply, not v1 itself
    expect(store.setActiveLeaf(bot.threadId, original.id)).toBe(reply.id);
    const path = store.activePath(bot.threadId);
    expect(path.map((m) => m.text)).toContain("v1");
    expect(path.map((m) => m.text)).not.toContain("v2");

    expect(store.setActiveLeaf(bot.threadId, "nope")).toBeNull();
  });

  it("persists the branch tree and active leaf across a restart", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const original = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "v1" });
    const edited = store.branchMessage(bot.threadId, original.id, "v2")!;

    const reloaded = new Store(selection);
    expect(reloaded.activeLeaf(bot.threadId)).toBe(edited.id);
    expect(reloaded.messagesFor(bot.threadId).map((m) => m.text)).toContain("v1");
    expect(reloaded.activePath(bot.threadId).map((m) => m.text)).not.toContain("v1");
  });

  it("persists validated redacted compaction state without removing transcript rows", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const first = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "first" });
    const recent = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "recent" });
    const secret = `sk-${"z".repeat(32)}`;
    const compacted = store.appendCompaction(bot.threadId, {
      v: 1,
      summary: `Completed work with ${secret}`,
      coveredThroughId: first.id,
      firstKeptId: recent.id,
      contextWindow: 8_192,
      estimatedTokensBefore: 900,
      sourceMessageCount: 1,
    });

    const reloaded = new Store(selection);
    const messages = reloaded.messagesFor(bot.threadId);
    expect(messages.map((message) => message.id)).toEqual([first.id, recent.id, compacted.id]);
    const stored = readContextCompaction({ value: messages.at(-1)?.compaction });
    expect(stored.status).toBe("valid");
    if (stored.status !== "valid") return;
    expect(stored.value.summary).not.toContain(secret);
    expect(stored.value.summary).toContain("redacted");
  });

  it("retains the resume packet, summary, and tail across restart and cursor recovery", async () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const old = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "old work" });
    const recent = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "recent verification passed" });
    store.appendCompaction(bot.threadId, {
      v: 1,
      summary: "Earlier work produced report.json",
      coveredThroughId: old.id,
      firstKeptId: recent.id,
      contextWindow: 8_192,
      estimatedTokensBefore: 900,
      sourceMessageCount: 1,
    });
    store.writeTaskPacket(taskPacket(bot.id, bot.threadId, {
      evidence: [{ kind: "file", ref: "report.json" }],
      artifacts: [{ ref: "dist/orbit.exe", label: "installer" }],
      nextAction: "Run the smoke test",
    }));

    const reloaded = new Store(selection);
    const packet = reloaded.taskPacket(bot.threadId);
    const prepared = await prepareModelContext({
      messages: reloaded.activePath(bot.threadId),
      contextWindow: 8_192,
      taskRecordText: "unused",
    });
    expect(packet).not.toBeNull();
    expect(prepared.status).toBe("ready");
    if (!packet || prepared.status !== "ready") return;
    const fallback = buildResumeFallback({ text: "continue", transcript: prepared.transcript, taskRecord: packet });
    expect(fallback).toContain("report.json");
    expect(fallback).toContain("dist/orbit.exe");
    expect(fallback).toContain("recent verification passed");
    expect(fallback).toContain("Next action: Run the smoke test");
  });

  it("keeps a reaction on a launch row out of the next model prompt", async () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const launch = store.appendMessage(bot.threadId, { role: "bot", kind: "launch", text: "Launched LAUNCH_SENTINEL worker" });
    expect(store.toggleReaction(bot.threadId, launch.id, "👍", "user")).not.toBeNull();
    const messages = store.activePath(bot.threadId);
    const prepared = await prepareModelContext({ messages, contextWindow: 8_192, taskRecordText: "Run workers" });
    expect(prepared.status).toBe("ready");
    if (prepared.status !== "ready") return;
    expect(JSON.stringify(prepared.transcript)).not.toContain("LAUNCH_SENTINEL");
    const prompt = composeUserTurnPrompt("Continue", { messages, replayedTranscript: prepared.transcript });
    expect(prompt).not.toContain("LAUNCH_SENTINEL");
  });

  it("sends each reaction to a bot once, across a restart, while the replay keeps it inline", async () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Plan it" });
    const reply = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "Here is the plan" });
    const turn = (s: Store, opts?: { replayed?: { text: string }[]; dispatched?: boolean }) => {
      const messages = s.activePath(bot.threadId);
      const prompt = composeUserTurnPrompt("next", {
        messages,
        replayedTranscript: opts?.replayed,
        delivered: s.taskByThread(bot.id, bot.threadId)?.reactionsDelivered,
      });
      if (opts?.dispatched !== false) s.markReactionsDelivered(bot.id, bot.threadId, reactionMarkKeys(messages));
      return prompt;
    };

    store.toggleReaction(bot.threadId, reply.id, "👍", "user");
    expect(turn(store)).toContain("👍");
    expect(turn(store)).toBe("next");

    const reloaded = new Store(selection);
    expect(turn(reloaded)).toBe("next");
    const prepared = await prepareModelContext({ messages: reloaded.activePath(bot.threadId), contextWindow: 8_192, taskRecordText: "Plan" });
    expect(prepared.status).toBe("ready");
    if (prepared.status !== "ready") return;
    expect(prepared.transcript.map((line) => line.text).join("\n")).toContain("[reactions: 👍");
    expect(turn(reloaded, { replayed: prepared.transcript })).toBe("next");

    reloaded.toggleReaction(bot.threadId, reply.id, "👍", "user");
    reloaded.toggleReaction(bot.threadId, reply.id, "❤️", "user");
    const changed = turn(reloaded);
    expect(changed).toContain("❤️");
    expect(changed).not.toContain("👍");
    expect(turn(reloaded)).toBe("next");

    reloaded.toggleReaction(bot.threadId, reply.id, "❤️", "user");
    expect(turn(reloaded)).toBe("next");

    reloaded.toggleReaction(bot.threadId, reply.id, "🔥", "user");
    expect(turn(reloaded, { dispatched: false })).toContain("🔥");
    expect(turn(reloaded)).toContain("🔥");
    expect(turn(reloaded)).toBe("next");
  });


  it("replays an ask_user question and its choices before the answer, once", async () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Wink" });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Prepare the release" });
    const result = postAskUser({
      bot: (id) => store.bot(id),
      conversation: () => ({}),
      appendMessage: (threadId, message) => store.appendMessage(threadId, message),
      activePath: (threadId) => store.activePath(threadId),
      patchMessage: (threadId, messageId, patch) => store.patchMessage(threadId, messageId, patch),
      cancelHeld: () => false,
      alertThread: (_bot, threadId) => threadId,
      notifyQuestion: () => {},
      whenSettled: (_botId, _threadId, post) => post(),
    }, { fromBotId: bot.id, fromThreadId: bot.threadId, question: "Use staging or production for the release?", choices: ["Staging", "Production"] });
    const posted = result.body;
    if (!("messageId" in posted)) throw new Error("missing card");
    const card = store.messagesFor(bot.threadId).find((message) => message.id === posted.messageId)!;
    store.patchMessage(bot.threadId, card.id, { card: { ...card.card!, answered: "Staging" } });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Staging" });

    const prepared = await prepareModelContext({ messages: store.activePath(bot.threadId), contextWindow: 200_000, taskRecordText: "Prepare the release" });
    expect(prepared.status).toBe("ready");
    if (prepared.status !== "ready") return;
    expect(prepared.transcript.map(({ role, text }) => ({ role, text }))).toEqual([
      { role: "user", text: "Prepare the release" },
      { role: "assistant", text: "[Question card] Use staging or production for the release? [choices: Staging | Production]" },
      { role: "user", text: "Staging" },
    ]);
  });

  it("replays a provider question answered through respond with its typed answer", async () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Wink" });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Ship it" });
    const card = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "options",
      card: { title: "Your bot has a question", subtitle: "Which environment?", options: ["Staging", "Production"], requestId: "r1" },
    });
    store.patchMessage(bot.threadId, card.id, { card: { ...card.card!, answered: "answer", dismissed: false } });
    store.recordCardAnswer(bot.threadId, card.id, "Production");

    // A fresh Store checks the answer was saved to disk.
    const prepared = await prepareModelContext({ messages: new Store(selection).activePath(bot.threadId), contextWindow: 200_000, taskRecordText: "" });
    expect(prepared.status).toBe("ready");
    if (prepared.status !== "ready") return;
    expect(prepared.transcript.map((item) => item.text)).toEqual([
      "Ship it",
      "[Question card] Which environment? [choices: Staging | Production] [answered: Production]",
    ]);
  });

  it("tolerates a corrupt bots.json by starting empty", () => {
    const store = new Store(selection);
    store.createBot();
    writeFileSync(join(DATA_DIR, "bots.json"), "{not json");

    const reloaded = new Store(selection);
    expect(reloaded.bots).toEqual([]);
  });

  it("busy is wiped even when bots.json says otherwise", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const raw: BotRecord[] = JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8"));
    raw.find((b) => b.id === bot.id)!.busy = true;
    writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify(raw));

    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)?.busy).toBe(false);
  });
  it("createBot with seedMessages:false starts with an empty transcript", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Imported" }, { seedMessages: false });
    expect(store.messagesFor(bot.threadId)).toHaveLength(0);
  });

  it("persists the per-bot composio gate", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.patchBot(bot.id, { composio: false });
    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)?.composio).toBe(false);
  });

  it("deleteBot removes the bot and its durable transcript", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hi" });
    // the transcript is durable: a fresh Store sees it
    expect(new Store(selection).messagesFor(bot.threadId).length).toBeGreaterThan(0);

    expect(store.deleteBot(bot.id)).toBe(true);
    expect(store.bot(bot.id)).toBeNull();
    expect(new Store(selection).messagesFor(bot.threadId)).toHaveLength(0);
    expect(store.deleteBot(bot.id)).toBe(false);
  });
  it("migrates a pre-branching flat transcript file", () => {
    const store = new Store(selection);
    // seedMessages:false — a legacy-era thread has its history ONLY in the
    // JSON file; any DB rows would (correctly) take precedence over it
    const bot = store.createBot({}, { seedMessages: false });
    const legacy = [
      { id: "m1", role: "bot", kind: "text", text: "hello", at: 1 },
      { id: "m2", role: "user", kind: "text", text: "hi", at: 2 },
    ];
    writeFileSync(join(DATA_DIR, `messages-${bot.threadId}.json`), JSON.stringify(legacy));

    const reloaded = new Store(selection);
    const messages = reloaded.messagesFor(bot.threadId);
    expect(messages.map((m) => m.parentId)).toEqual([null, "m1"]);
    expect(reloaded.activeLeaf(bot.threadId)).toBe("m2");
    expect(reloaded.activePath(bot.threadId).map((m) => m.id)).toEqual(["m1", "m2"]);
  });

  const oldChat = [
    { id: "m1", role: "bot", kind: "text", text: "hello", at: 1 },
    { id: "m2", role: "user", kind: "text", text: "hi", at: 2 },
  ];

  it.each(["cut off", "a row without an id"])("keeps an old chat file that does not read (%s) and reads it once it does", (fault) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const bot = new Store(selection).createBot({}, { seedMessages: false });
    const path = join(DATA_DIR, `messages-${bot.threadId}.json`);
    const whole = JSON.stringify(oldChat);
    const broken = fault === "cut off" ? whole.slice(0, -10) : JSON.stringify([...oldChat, null]);
    writeFileSync(path, broken);

    const store = new Store(selection);
    expect(store.messagesFor(bot.threadId)).toEqual([]);
    expect(store.oldFileWaits(bot.threadId)).toBe(true);
    const line = { role: "user", kind: "text", text: "still there?" } as const;
    expect(() => store.appendMessage(bot.threadId, line)).toThrow("Could not read chat history.");
    expect(() => store.appendTogether(bot.threadId, [{ ...line, id: "m3" }], () => {})).toThrow("Could not read chat history.");
    expect(() => store.adoptSyncedTask(bot.id, { threadId: bot.threadId, title: "Synced", createdAt: 1 }, [{ ...line, id: "m3", at: 3 }], "m3")).toThrow("Could not read chat history.");
    expect(readFileSync(path, "utf8")).toBe(broken);

    writeFileSync(path, whole);
    expect(store.messagesFor(bot.threadId).map((m) => m.id)).toEqual(["m1", "m2"]);
    expect(store.oldFileWaits(bot.threadId)).toBe(false);
    expect(store.appendMessage(bot.threadId, line).parentId).toBe("m2");
    expect(new Store(selection).activePath(bot.threadId).map((m) => m.text)).toEqual(["hello", "hi", "still there?"]);
  });

  it.each(["newest chat", "synced chat"])("leaves an old chat whose file does not read in the list when the bot moves to its %s", (move) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const old = bot.threadId;
    const path = join(DATA_DIR, `messages-${old}.json`);
    writeFileSync(path, "[{");
    if (move === "newest chat") {
      const other = store.createTask(bot.id, "Other", false)!;
      store.appendMessage(other.threadId, { role: "user", kind: "text", text: "newer" });
      expect(store.followNewestTask(bot.id)).toBe(true);
    } else {
      store.adoptSyncedTask(bot.id, { threadId: "synced", title: "Synced", createdAt: Date.now() + 1 }, [{ id: "s1", role: "user", kind: "text", text: "newer", at: Date.now() + 1 }], "s1", true);
    }
    expect(bot.threadId).not.toBe(old);
    expect(store.taskByThread(bot.id, old)).toBeDefined();
    expect(readFileSync(path, "utf8")).toBe("[{");
  });

  it("reads an old chat with a row that has no time", () => {
    const bot = new Store(selection).createBot({}, { seedMessages: false });
    const { at: _at, ...untimed } = oldChat[1]!;
    writeFileSync(join(DATA_DIR, `messages-${bot.threadId}.json`), JSON.stringify([oldChat[0], untimed, { ...oldChat[1], id: "m3", at: 3 }]));
    expect(new Store(selection).activePath(bot.threadId).map((m) => [m.id, m.at])).toEqual([["m1", 1], ["m2", 1], ["m3", 3]]);
  });
});

describe("Store change stream", () => {
  beforeEach(() => {
    removeTestData(DATA_DIR);
  });

  const record = (store: Store) => {
    const events: Array<Record<string, unknown>> = [];
    store.onChange((e) => events.push(e as unknown as Record<string, unknown>));
    return events;
  };

  it("emits once per write, after the write, with the record it wrote", () => {
    const store = new Store(selection);
    // no first-run quiz: a user append is exactly one write
    const bot = store.createBot({ name: "Quiet" }, { seedMessages: false });
    const events = record(store);
    const m = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hi" });
    expect(events).toEqual([{ type: "message", threadId: bot.threadId, message: m }]);
    // the emitted record is the stored one (redacted, id'd) — not the input
    expect(store.messagesFor(bot.threadId).at(-1)).toBe(m);
  });

  it("emits a card patch after a user message hides the onboarding quiz", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const quiz = store.appendMessage(bot.threadId, { role: "bot", kind: "options", card: OLD_QUIZ });
    const events = record(store);
    const m = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hi" });
    expect(events.map((event) => event.type)).toEqual(["message", "message.patch"]);
    expect(events[0]).toEqual({ type: "message", threadId: bot.threadId, message: m });
    expect(events[1]).toMatchObject({
      type: "message.patch",
      threadId: bot.threadId,
      message: { id: quiz.id, card: { dismissed: true } },
    });
  });

  it("announces a new bot with no seeded message", () => {
    const store = new Store(selection);
    const events = record(store);
    const bot = store.createBot();
    expect(events).toEqual([{ type: "bot", botId: bot.id }]);
  });

  it("every message-tree write emits a message or thread event", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const first = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "a" });
    const events = record(store);
    store.patchMessage(bot.threadId, first.id, { text: "a2" });
    store.branchMessage(bot.threadId, first.id, "b");
    store.setActiveLeaf(bot.threadId, first.id);
    store.toggleReaction(bot.threadId, first.id, "👍", "user");
    expect(events.map((e) => e.type)).toEqual(["message.patch", "message", "thread", "message.patch"]);
    expect(events[2]).toMatchObject({ type: "thread", threadId: bot.threadId, activeLeafId: expect.any(String) });
  });

  it("announces screen frames whose pixels are pruned", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const first = store.appendMessage(bot.threadId, { role: "bot", kind: "screen", png: "frame-1" });
    for (let i = 2; i <= 4; i += 1) {
      store.appendMessage(bot.threadId, { role: "bot", kind: "screen", png: `frame-${i}` });
    }
    const events = record(store);
    const newest = store.appendMessage(bot.threadId, { role: "bot", kind: "screen", png: "frame-5" });
    expect(events).toEqual([
      { type: "message.patch", threadId: bot.threadId, message: { ...first, png: undefined } },
      { type: "message", threadId: bot.threadId, message: newest },
    ]);
  });

  it("never prunes a shown image, however many frames follow", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const shown = store.appendMessage(bot.threadId, { role: "bot", kind: "screen", png: "mockup", shown: true });
    for (let i = 1; i <= 6; i += 1) {
      store.appendMessage(bot.threadId, { role: "bot", kind: "screen", png: `frame-${i}` });
    }
    const messages = store.messagesFor(bot.threadId);
    expect(messages.find((m) => m.id === shown.id)?.png).toBe("mockup");
    expect(messages.filter((m) => m.kind === "screen" && m.png && !m.shown)).toHaveLength(4);
  });

  it("every bot write emits a bot event carrying only the id (the wire shape is the caller's)", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const events = record(store);
    store.patchBot(bot.id, { name: "Zed" });
    store.createTask(bot.id, "t2");
    store.switchTask(bot.id, bot.threadId);
    store.renameTask(bot.id, bot.threadId, "renamed");
    store.setResumeCursor(bot.id, "claude", "s1", bot.threadId);
    store.pinTaskCwd(bot.id, bot.threadId, "/private/workspace");
    store.addTaskUsage(bot.id, bot.threadId, { input: 10, output: 5, costUsd: null });
    expect(events.every((e) => e.type === "bot" && e.botId === bot.id)).toBe(true);
    expect(events).toHaveLength(7);
    store.deleteBot(bot.id);
    expect(events).toContainEqual({ type: "thread.deleted", threadId: bot.threadId });
    expect(events.at(-1)).toEqual({ type: "bot.deleted", botId: bot.id });
  });

  it("group writes emit group events; a listener that throws never breaks the write", () => {
    const store = new Store(selection);
    const a = store.createBot();
    const b = store.createBot();
    const events = record(store);
    store.onChange(() => {
      throw new Error("bad listener");
    });
    const g = store.createGroup("ops", [a.id, b.id]);
    store.patchGroup(g.id, { unread: true });
    expect(events.map((e) => e.type)).toEqual(["group", "group"]);
    expect(store.group(g.id)?.unread).toBe(true);
    store.deleteGroup(g.id);
    expect(events).toContainEqual({ type: "thread.deleted", threadId: g.threadId });
    expect(events.at(-1)).toEqual({ type: "group.deleted", groupId: g.id });
  });

  it("delivers each change to the listener snapshot captured before emission", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const seen: string[] = [];
    let removeSecond = () => {};
    store.onChange(() => {
      seen.push("first");
      removeSecond();
      store.onChange(() => seen.push("late"));
    });
    removeSecond = store.onChange(() => seen.push("second"));

    store.patchBot(bot.id, { name: "Snapshot" });

    expect(seen).toEqual(["first", "second"]);
  });

  it("unsubscribe stops delivery", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const seen: unknown[] = [];
    const off = store.onChange((e) => seen.push(e));
    off();
    store.patchBot(bot.id, { name: "x" });
    expect(seen).toEqual([]);
  });
});

describe("Store bot activity state", () => {
  beforeEach(() => {
    removeTestData(DATA_DIR);
  });

  it("derives busy from activity, so every existing busy reader keeps working", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    expect(bot.activity ?? "idle").toBe("idle");
    expect(Boolean(bot.busy)).toBe(false);
    for (const [state, busy] of [
      ["working", true],
      ["waiting-on-you", true],
      ["no-signal", true],
      ["idle", false],
      ["dead", false],
    ] as const) {
      store.setActivity(bot.id, state);
      expect(store.bot(bot.id)?.activity).toBe(state);
      expect(Boolean(store.bot(bot.id)?.busy)).toBe(busy);
    }
  });

  it("emits a bot change per transition and skips a no-op", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const seen: string[] = [];
    store.onChange((c) => seen.push(c.type));
    store.setActivity(bot.id, "working");
    store.setActivity(bot.id, "working");
    store.setActivity(bot.id, "idle");
    expect(seen).toEqual(["bot", "bot"]);
  });

  it("neither activity nor busy survives a restart", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.setActivity(bot.id, "waiting-on-you");
    const again = new Store(selection);
    expect(again.bot(bot.id)?.activity).toBe("idle");
    expect(Boolean(again.bot(bot.id)?.busy)).toBe(false);
  });
});

describe("Store model picked mid-reply", () => {
  const next: ModelSelection = { instanceId: "codex", model: "gpt-6-sol", mode: "pinned" };

  beforeEach(() => {
    removeTestData(DATA_DIR);
    _resetSteerQueue();
  });

  it("runs a queued message's turn on the new model", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.setActivity(bot.id, "working", bot.threadId);
    store.patchBot(bot.id, { pendingModelSelection: next });
    queueSteeredMessage(bot.id, bot.threadId, "and then this");
    const ran: ModelSelection[] = [];
    const run = (botId: string) => {
      ran.push(store.bot(botId)!.modelSelection);
    };
    drainSteeredMessages(store, run);
    expect(ran).toEqual([]);
    expect(store.bot(bot.id)?.modelSelection).toEqual(selection());

    const seen: string[] = [];
    store.onChange((change) => seen.push(change.type));
    store.setActivity(bot.id, "idle");
    expect(seen).toEqual(["bot"]);
    drainSteeredMessages(store, run);
    expect(ran).toEqual([next]);
    expect(new Store(selection).bot(bot.id)).toMatchObject({ modelSelection: next });
    expect(new Store(selection).bot(bot.id)?.pendingModelSelection).toBeUndefined();
  });

  it("keeps the old instance while busy and switches when the turn settles", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.setActivity(bot.id, "working", bot.threadId);
    store.patchBot(bot.id, { pendingModelSelection: next });
    const whileBusy = store.bot(bot.id)!.modelSelection.instanceId;
    store.setActivity(bot.id, "idle");
    expect(whileBusy).toBe(selection().instanceId);
    expect(store.bot(bot.id)?.modelSelection).toEqual(next);
  });

  it("applies the pick when a setup failure ends the turn", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.setActivity(bot.id, "working", bot.threadId);
    store.patchBot(bot.id, { pendingModelSelection: next });
    store.setActivity(bot.id, "waiting-on-you");
    expect(store.bot(bot.id)?.modelSelection).toEqual(selection());
    store.setActivity(bot.id, "dead");
    expect(store.bot(bot.id)?.modelSelection).toEqual(next);
  });

  it("applies a pending pick found on load", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.setActivity(bot.id, "working", bot.threadId);
    store.patchBot(bot.id, { pendingModelSelection: next });
    const reloaded = new Store(selection).bot(bot.id);
    expect(reloaded?.modelSelection).toEqual(next);
    expect(reloaded?.pendingModelSelection).toBeUndefined();
  });
});

describe("Store redacts bot-authored secrets on write", () => {
  beforeEach(() => {
    removeTestData(DATA_DIR);
  });

  it("masks a key in bot text, tools and cards — but never in what the user typed", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const key = `sk-ant-api03-${"abcdefghijklmnopqrstuvwxyz0123456789"}`;
    const reply = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: `Your key is ${key}` });
    expect(reply.text).not.toContain(key);
    expect(reply.text).toContain("«redacted");
    const chip = store.appendMessage(bot.threadId, { role: "bot", kind: "activity", tool: { name: `Bash: export TOKEN=${key}`, ok: true, spoken: `running curl Bearer ${key}` } });
    expect(chip.tool?.name).not.toContain(key);
    expect(chip.tool?.spoken).not.toContain(key);
    expect(chip.tool?.spoken).toContain("«redacted");
    const card = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "options",
      card: { title: "Run this?", summary: `curl -H "Authorization: Bearer ${key}"`, held: `Blocked ${key}`, options: [], requestId: "r1", tool: "Bash" } as never,
    });
    expect((card.card as { summary?: string }).summary).not.toContain(key);
    expect(card.card?.held).not.toContain(key);
    const routineCard = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "options",
      card: {
        title: "Confirm routine",
        subtitle: "Every morning",
        options: ["Confirm", "Cancel"],
        requestId: "routine-request",
        tool: "schedule_routine",
        routineRequest: {
          version: 1,
          requestId: "routine-request",
          botId: bot.id,
          threadId: bot.threadId,
          createdAt: 1,
          operation: {
            action: "create",
            routine: {
              name: `Use ${key}`,
              instructions: `Send a request with ${key}`,
              schedule: { type: "daily", time: "09:00", weekdays: [1] },
              runOn: "maus",
              durationMinutes: 30,
            },
          },
        },
      },
    });
    expect(routineCard.card?.routineRequest?.operation.action).toBe("create");
    if (routineCard.card?.routineRequest?.operation.action !== "create") throw new Error("missing routine payload");
    expect(routineCard.card.routineRequest.operation.routine.name).not.toContain(key);
    expect(routineCard.card.routineRequest.operation.routine.instructions).not.toContain(key);
    const runCard = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "routine.run",
      text: `Routine ${key} completed`,
      routineRun: {
        runId: "run-1",
        routineId: "routine-1",
        routineName: `Report ${key}`,
        status: "completed",
        executionThreadId: "execution-1",
        summary: `Finished with ${key}`,
        error: `Ignored ${key}`,
      },
    });
    expect(runCard.routineRun?.routineName).not.toContain(key);
    expect(runCard.routineRun?.summary).not.toContain(key);
    expect(runCard.routineRun?.error).not.toContain(key);
    const secretCard = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "secret",
      secret: {
        target: "xaiApiKey",
        label: "xAI API Key",
        description: `The agent accidentally included ${key}`,
        placeholder: "xai-…",
        helpUrl: "https://console.x.ai/",
        requestKey: "credential-request",
      },
    });
    expect(secretCard.secret?.description).not.toContain(key);
    // the user's own words are theirs
    const mine = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: `use ${key} for the api` });
    expect(mine.text).toContain(key);
    // and the stored copy is what was masked, not just the returned one
    const again = new Store(selection);
    expect(again.messagesFor(bot.threadId).find((m) => m.id === reply.id)?.text).not.toContain(key);
  });

  it("masks a card's tool line and its options", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const key = `sk-ant-api03-${"abcdefghijklmnopqrstuvwxyz0123456789"}`;
    const card = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "options",
      card: { title: "Run this?", subtitle: "", options: [`Retry with ${key}`, "Cancel"], tool: `Bash: curl -H "Authorization: Bearer ${key}"` },
    });
    expect(card.card?.tool).not.toContain(key);
    expect(card.card?.options.join(" ")).not.toContain(key);
    expect(card.card?.options[1]).toBe("Cancel");
  });

  it("masks on patchMessage too, on disk and not just on the wire", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const key = `sk-ant-api03-${"abcdefghijklmnopqrstuvwxyz0123456789"}`;
    const seed = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "working" });
    const patched = store.patchMessage(bot.threadId, seed.id, { text: `Done, used ${key}` });
    expect(patched?.text).not.toContain(key);
    expect(patched?.text).toContain("«redacted");
    const again = new Store(selection);
    expect(again.messagesFor(bot.threadId).find((m) => m.id === seed.id)?.text).not.toContain(key);
    // a patch to what the USER said is still theirs
    const mine = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hi" });
    expect(store.patchMessage(bot.threadId, mine.id, { text: `use ${key}` })?.text).toContain(key);
  });

  it("masks a secret in a peer message, which arrives as role user with a bot sender", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const peer = store.createBot({ name: "Scout" });
    const key = `sk-ant-api03-${"abcdefghijklmnopqrstuvwxyz0123456789"}`;
    // ask_bot appends the incoming line as role "user" with `from` set
    const delivered = store.appendMessage(bot.threadId, {
      role: "user",
      kind: "text",
      text: `Deploy with ${key}`,
      from: { botId: peer.id, name: peer.name, color: peer.color },
    });
    expect(delivered.text).not.toContain(key);
    expect(delivered.text).toContain("«redacted");
    const patched = store.patchMessage(bot.threadId, delivered.id, { text: `Retry with ${key}` });
    expect(patched?.text).not.toContain(key);
    // a sender with a blank id is still a sender, not a licence to fail open
    const blankId = store.appendMessage(bot.threadId, {
      role: "user",
      kind: "text",
      text: `Deploy with ${key}`,
      from: { botId: "", name: "", color: peer.color },
    });
    expect(blankId.text).not.toContain(key);
    // a real user's line has no sender and stays exactly as typed
    const mine = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: `use ${key} for the api` });
    expect(mine.text).toBe(`use ${key} for the api`);
    const again = new Store(selection).messagesFor(bot.threadId);
    expect(again.find((m) => m.id === delivered.id)?.text).not.toContain(key);
    expect(again.find((m) => m.id === mine.id)?.text).toBe(`use ${key} for the api`);
  });
});

describe("Store task usage", () => {
  beforeEach(() => {
    removeTestData(DATA_DIR);
  });

  it("banks each turn's tokens and cost on the task, counting turns", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    expect(store.addTaskUsage(bot.id, bot.threadId, { input: 100, output: 20, costUsd: 0.01 })).toEqual({
      input: 100,
      output: 20,
      costUsd: 0.01,
      turns: 1,
      lastInput: 100,
    });
    expect(store.addTaskUsage(bot.id, bot.threadId, { input: 50, output: 5, costUsd: 0.005 })).toEqual({
      input: 150,
      output: 25,
      costUsd: 0.015,
      turns: 2,
      lastInput: 50,
    });
    expect(store.taskByThread(bot.id, bot.threadId)?.usage).toEqual({
      input: 150,
      output: 25,
      costUsd: 0.015,
      turns: 2,
      lastInput: 50,
    });
  });

  it("keeps cost null until some turn reports one, then sums only reported costs", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    expect(store.addTaskUsage(bot.id, bot.threadId, { input: 10, output: 1, costUsd: null })?.costUsd).toBeNull();
    expect(store.addTaskUsage(bot.id, bot.threadId, { input: 10, output: 1, costUsd: 0.02 })?.costUsd).toBe(0.02);
    expect(store.addTaskUsage(bot.id, bot.threadId, { input: 10, output: 1, costUsd: null })?.costUsd).toBe(0.02);
  });

  it("counts a turn that reported no tokens at all", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    expect(store.addTaskUsage(bot.id, bot.threadId, { costUsd: null })).toEqual({ input: 0, output: 0, costUsd: null, turns: 1 });
  });

  it("ignores an unknown task", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    expect(store.addTaskUsage(bot.id, "nope", { input: 1, output: 1, costUsd: null })).toBeNull();
  });
});

describe("Store task working folder", () => {
  beforeEach(() => {
    removeTestData(DATA_DIR);
  });

  it("pins the bot's folder onto a task on its first turn, and never again", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.patchBot(bot.id, { cwd: "/tmp/project-a" });

    // first turn: nothing pinned yet → takes the bot's folder
    expect(store.pinTaskCwd(bot.id, bot.threadId)).toBe("/tmp/project-a");
    expect(store.taskByThread(bot.id, bot.threadId)?.cwd).toBe("/tmp/project-a");

    // the bot's folder moves on; this task stays where its session started
    store.patchBot(bot.id, { cwd: "/tmp/project-b" });
    expect(store.pinTaskCwd(bot.id, bot.threadId)).toBe("/tmp/project-a");

    // a new task starts in the bot's current folder
    const next = store.createTask(bot.id, "second")!;
    expect(store.pinTaskCwd(bot.id, next.threadId)).toBe("/tmp/project-b");
  });

  it("resetTasksForCwdChange unpins every task and drops cursors so the next turn re-pins fresh", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.patchBot(bot.id, { cwd: "/tmp/project-a" });
    const second = store.createTask(bot.id, "second")!;
    expect(store.pinTaskCwd(bot.id, bot.threadId)).toBe("/tmp/project-a");
    expect(store.pinTaskCwd(bot.id, second.threadId)).toBe("/tmp/project-a");
    store.setResumeCursor(bot.id, "claude", "sess-old", bot.threadId);
    store.setResumeCursor(bot.id, "claude", "sess-old-2", second.threadId);
    store.markResumeSeeded(bot.id, bot.threadId, { instanceId: "claude", cursor: "sess-old", compactionId: "c1" });

    // the PATCH path compares old vs new, then calls this on a real change
    store.patchBot(bot.id, { cwd: "/tmp/project-b" });
    store.resetTasksForCwdChange(bot.id);

    expect(store.taskByThread(bot.id, bot.threadId)?.cwd).toBeUndefined();
    expect(store.taskByThread(bot.id, second.threadId)?.cwd).toBeUndefined();
    expect(store.taskByThread(bot.id, bot.threadId)?.resumeCursors).toEqual({});
    expect(store.taskByThread(bot.id, second.threadId)?.resumeCursors).toEqual({});
    // the seed described the dropped session; a fresh one starts unseeded
    expect(store.taskByThread(bot.id, bot.threadId)?.resumeSeed).toBeUndefined();
    expect(store.taskByThread(bot.id, second.threadId)?.resumeSeed).toBeUndefined();
    expect(store.bot(bot.id)?.resumeCursors).toEqual({});
    // the next turn re-resolves the new pin (pin wins) on a fresh session
    expect(store.pinTaskCwd(bot.id, bot.threadId)).toBe("/tmp/project-b");
    const reloaded = new Store(selection);
    expect(reloaded.taskByThread(bot.id, bot.threadId)?.cwd).toBe("/tmp/project-b");
    expect(reloaded.taskByThread(bot.id, second.threadId)?.resumeCursors).toEqual({});
  });

  it("resetTasksForCwdChange touches nothing when nothing is pinned", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const changes: unknown[] = [];
    store.onChange((change) => changes.push(change));

    store.resetTasksForCwdChange(bot.id);
    store.resetTasksForCwdChange("nope");

    expect(changes).toEqual([]);
    expect(store.taskByThread(bot.id, bot.threadId)?.cwd).toBeUndefined();
  });

  it("resetTasksForCwdChange scopes strictly to the bot's own threads", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const other = store.createBot();
    store.patchBot(bot.id, { cwd: "/tmp/project-a" });
    store.patchBot(other.id, { cwd: "/tmp/project-a" });
    expect(store.pinTaskCwd(bot.id, bot.threadId)).toBe("/tmp/project-a");
    expect(store.pinTaskCwd(other.id, other.threadId)).toBe("/tmp/project-a");
    store.setResumeCursor(other.id, "claude", "other-sess", other.threadId);

    store.resetTasksForCwdChange(bot.id);

    // rooms live in separate records with their own pin rules; other bots
    // keep both their pin and their session, same mechanism
    expect(store.taskByThread(other.id, other.threadId)?.cwd).toBe("/tmp/project-a");
    expect(store.taskByThread(other.id, other.threadId)?.resumeCursors).toEqual({ claude: "other-sess" });
  });

  it("pins the default (null) when the bot has no folder, so a later folder can't move a live session", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    expect(store.pinTaskCwd(bot.id, bot.threadId)).toBeNull();
    store.patchBot(bot.id, { cwd: "/tmp/project-a" });
    expect(store.pinTaskCwd(bot.id, bot.threadId)).toBeNull();
    expect(store.taskByThread(bot.id, bot.threadId)?.cwd).toBeNull();
  });

  it("pins a supplied private workspace when the bot has no custom folder", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    expect(store.pinTaskCwd(bot.id, bot.threadId, "/private/bot-workspace")).toBe("/private/bot-workspace");
    expect(store.taskByThread(bot.id, bot.threadId)?.cwd).toBe("/private/bot-workspace");
  });

  it("a legacy task that already has a session pins to the default, not the bot's new folder", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    // an older build ran turns here before folders existed
    store.setResumeCursor(bot.id, "claude", "sess-1", bot.threadId);
    store.patchBot(bot.id, { cwd: "/tmp/project-a" });
    expect(store.pinTaskCwd(bot.id, bot.threadId)).toBeNull();
  });
});

describe("Store remembered project folder", () => {
  beforeEach(() => {
    removeTestData(DATA_DIR);
  });

  it("remembers a resolved project per bot without turning it into a pin", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.rememberProjectCwd(bot.id, "/tmp/orbit");
    expect(store.bot(bot.id)?.lastProjectCwd).toBe("/tmp/orbit");
    expect(store.bot(bot.id)?.cwd).toBeUndefined();
    expect(new Store(selection).bot(bot.id)?.lastProjectCwd).toBe("/tmp/orbit");

    store.patchBot(bot.id, { cwd: "/tmp/pinned" });
    expect(store.pinTaskCwd(bot.id, bot.threadId, store.bot(bot.id)?.lastProjectCwd)).toBe("/tmp/pinned");
  });

  it("keeps the repos a bot learned across a restart", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.rememberRepos(bot.id, ["aiedwardyi/wink"]);
    expect(new Store(selection).bot(bot.id)?.knownRepos).toEqual(["aiedwardyi/wink"]);
  });

  it("lets a new unpinned task start in the remembered folder", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.rememberProjectCwd(bot.id, "/tmp/orbit");
    expect(store.pinTaskCwd(bot.id, bot.threadId, store.bot(bot.id)!.lastProjectCwd)).toBe("/tmp/orbit");
  });

  it("forgets a remembered project without creating a pin", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.rememberProjectCwd(bot.id, "/tmp/orbit");
    store.forgetProjectCwd(bot.id);
    expect(store.bot(bot.id)?.lastProjectCwd).toBeUndefined();
    expect(store.bot(bot.id)?.cwd).toBeUndefined();
    expect(new Store(selection).bot(bot.id)?.lastProjectCwd).toBeUndefined();
  });

  it("Clear of the pin forgets the remembered folder so the next task is private", () => {
    const remembered = mkdtempSync(join(tmpdir(), "omb-remember-"));
    const pinned = mkdtempSync(join(tmpdir(), "omb-pin-"));
    try {
      const store = new Store(selection);
      const bot = store.createBot();
      store.rememberProjectCwd(bot.id, remembered);
      store.patchBot(bot.id, { cwd: pinned });
      store.patchBot(bot.id, { cwd: undefined });

      expect(store.bot(bot.id)?.cwd).toBeUndefined();
      expect(store.bot(bot.id)?.lastProjectCwd).toBeUndefined();

      const resolved = applyResolvedProjectFolder({
        pin: store.bot(bot.id)?.cwd,
        remembered: store.bot(bot.id)?.lastProjectCwd,
        userTexts: ["keep going"],
        remember: (cwd) => store.rememberProjectCwd(bot.id, cwd),
        forget: () => store.forgetProjectCwd(bot.id),
      });
      expect(resolved).toBeUndefined();

      const next = store.createTask(bot.id, "after-clear")!;
      expect(store.pinTaskCwd(bot.id, next.threadId, resolved ?? "/private/bot-workspace")).toBe(
        "/private/bot-workspace",
      );
    } finally {
      rmSync(remembered, { recursive: true, force: true });
      rmSync(pinned, { recursive: true, force: true });
    }
  });

  it("Resume after Clear does not rebuild the remembered folder from chat history", () => {
    const project = mkdtempSync(join(tmpdir(), "omb-project-"));
    try {
      const store = new Store(selection);
      const bot = store.createBot();
      const history = [`work in ${project}`, "keep going"];

      // the chat that named the folder, then Clear
      applyResolvedProjectFolder({
        pin: store.bot(bot.id)?.cwd,
        remembered: store.bot(bot.id)?.lastProjectCwd,
        userTexts: history,
        remember: (cwd) => store.rememberProjectCwd(bot.id, cwd),
        forget: () => store.forgetProjectCwd(bot.id),
      });
      expect(store.bot(bot.id)?.lastProjectCwd).toBe(project);
      store.patchBot(bot.id, { cwd: undefined });
      expect(store.bot(bot.id)?.lastProjectCwd).toBeUndefined();

      // Resume: the synthetic prompt is excluded, but the history is not
      const resumed = applyResolvedProjectFolder({
        pin: store.bot(bot.id)?.cwd,
        remembered: store.bot(bot.id)?.lastProjectCwd,
        continuation: true,
        userTexts: history,
        remember: (cwd) => store.rememberProjectCwd(bot.id, cwd),
        forget: () => store.forgetProjectCwd(bot.id),
      });
      expect(resumed).toBeUndefined();
      expect(store.bot(bot.id)?.lastProjectCwd).toBeUndefined();

      const next = store.createTask(bot.id, "after-resume")!;
      expect(
        store.pinTaskCwd(bot.id, next.threadId, store.bot(bot.id)?.lastProjectCwd ?? "/private/bot-workspace"),
      ).toBe("/private/bot-workspace");
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("keeps an explicit pin over a leftover remember after Clear is not used", () => {
    const remembered = mkdtempSync(join(tmpdir(), "omb-remember-"));
    const pinned = mkdtempSync(join(tmpdir(), "omb-pin-"));
    try {
      const store = new Store(selection);
      const bot = store.createBot();
      store.rememberProjectCwd(bot.id, remembered);
      store.patchBot(bot.id, { cwd: pinned });

      const resolved = applyResolvedProjectFolder({
        pin: store.bot(bot.id)?.cwd,
        remembered: store.bot(bot.id)?.lastProjectCwd,
        userTexts: ["keep going"],
        remember: (cwd) => store.rememberProjectCwd(bot.id, cwd),
        forget: () => store.forgetProjectCwd(bot.id),
      });
      expect(resolved).toBe(pinned);
      expect(store.bot(bot.id)?.lastProjectCwd).toBe(remembered);
      expect(store.pinTaskCwd(bot.id, bot.threadId, resolved)).toBe(pinned);
    } finally {
      rmSync(remembered, { recursive: true, force: true });
      rmSync(pinned, { recursive: true, force: true });
    }
  });
});

describe("Store room working folder", () => {
  beforeEach(() => {
    removeTestData(DATA_DIR);
  });

  it("pins the room's folder on its first turn, and never again", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const group = store.createGroup("Team", [bot.id]);
    store.patchGroup(group.id, { cwd: "/tmp/project-a" });

    // first turn: nothing pinned yet → takes the room's folder
    expect(store.pinGroupCwd(group.id)).toBe("/tmp/project-a");
    expect(store.group(group.id)?.pinnedCwd).toBe("/tmp/project-a");

    // the room's folder moves on; the thread stays where it started working
    store.patchGroup(group.id, { cwd: "/tmp/project-b" });
    expect(store.pinGroupCwd(group.id)).toBe("/tmp/project-a");

    // the pin is durable — a restart must not re-pin from the new folder
    const reloaded = new Store(selection);
    expect(reloaded.pinGroupCwd(group.id)).toBe("/tmp/project-a");
  });

  it("pins the default (null) when the room has no folder, so a later folder can't move a running room", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const group = store.createGroup("Team", [bot.id]);
    expect(store.pinGroupCwd(group.id)).toBeNull();
    store.patchGroup(group.id, { cwd: "/tmp/project-a" });
    expect(store.pinGroupCwd(group.id)).toBeNull();
    expect(store.group(group.id)?.pinnedCwd).toBeNull();
  });
});

describe("Store task working folder — cloud runs", () => {
  beforeEach(() => {
    removeTestData(DATA_DIR);
  });
  it("a cloud run pins the default so the bot's host folder never shows for that task", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.patchBot(bot.id, { cwd: "/tmp/project-a" });
    expect(store.pinTaskCwd(bot.id, bot.threadId)).toBe("/tmp/project-a");
    expect(store.pinTaskCwd(bot.id, bot.threadId, undefined, { none: true })).toBeNull();
    expect(store.taskByThread(bot.id, bot.threadId)?.cwd).toBeNull();
    // and it stays pinned even if a host run follows
    expect(store.pinTaskCwd(bot.id, bot.threadId)).toBeNull();
  });
});

describe("agentRoster", () => {
  it("lists every visible bot but self, own section first", () => {
    const self = { id: "self", section: "Orbit" };
    const bots = [
      self,
      { id: "work", section: "Work" },
      { id: "home", section: " Orbit " },
      { id: "loose" },
      { id: "ghost", section: "Orbit", hidden: true },
      { id: "peer", section: "Orbit" },
    ];
    expect(agentRoster(bots, self).map((bot) => bot.id)).toEqual(["home", "peer", "work", "loose"]);
  });
});

