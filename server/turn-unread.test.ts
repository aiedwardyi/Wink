import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import { runtimeErrorTool } from "./chat-error.ts";
import { showToolCallsEnabled, type AppConfig } from "./config.ts";
import { turnEndStamp } from "./stopped-reply.ts";
import type { Message } from "./store.ts";
import * as turnReply from "./turn-reply.ts";
import { evalSlice } from "./testing/source-slice.ts";

const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
const parsed = ts.createSourceFile("index.ts", source, ts.ScriptTarget.Latest, true);

function find(node: ts.Node, predicate: (node: ts.Node) => boolean): ts.Node | undefined {
  if (predicate(node)) return node;
  return ts.forEachChild(node, (child) => find(child, predicate));
}

function compile(body: string, deps: Record<string, unknown>) {
  const javascript = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
  return evalSlice<any>(deps, `{${javascript}}`, "rig deps in server/turn-unread.test.ts");
}

it.each([
  ["the bot's own turn", "chat-b", false, true],
  ["a late background end in another chat", "chat-a", true, false],
  ["a late background end in the same chat", "chat-b", true, false],
])("settles the live screen at the end of %s: %s, %s", (_whose, threadId, disowned, settles) => {
  const screen = find(parsed, (node) => ts.isIfStatement(node) && node.expression.getText(parsed).startsWith("screenPollers.")) as ts.IfStatement;
  expect(screen.thenStatement.getText(parsed)).toContain("finalScreenFrame(bot.id)");
  expect(compile(`return ${screen.expression.getText(parsed)};`, {
    screenPollers: new Map([["bot-1", { threadId: "chat-b" }]]), bot: { id: "bot-1" }, event: { threadId }, disowned,
  })).toBe(settles);
});

function rig(target: "bot" | "group") {
  const messages: Message[] = [];
  const state = { unread: false, busyBotId: "bot-1" as string | null };
  const store = {
    messagesFor: () => messages,
    bot: () => ({ busy: false }),
    group: () => state,
    groupByThread: () => ({ id: "group-1", busyBotId: state.busyBotId }),
    setActivity: () => {},
    patchBot: (_id: string, patch: Partial<typeof state>) => Object.assign(state, patch),
    patchGroup: (_id: string, patch: Partial<typeof state>) => Object.assign(state, patch),
    patchMessage: (_threadId: string, id: string, patch: Partial<Message>) => Object.assign(messages.find((m) => m.id === id)!, patch),
    patchRow: (_threadId: string, id: string, patch: Partial<Message>) => Object.assign(messages.find((m) => m.id === id)!, patch),
    row: (_threadId: string, id: string) => messages.find((m) => m.id === id),
    rowMark: () => ({ count: messages.length }),
    rowsSince: (_threadId: string, mark: { count: number }) => messages.slice(mark.count),
  };
  const fold = find(parsed, (node) => ts.isSwitchStatement(node)
    && node.expression.getText(parsed) === "event.type"
    && node.getText(parsed).includes("const settledReply = lastReply.get(event.threadId)")) as ts.SwitchStatement;
  const completed = fold.caseBlock.clauses.find((clause) => ts.isCaseClause(clause)
    && clause.expression.getText(parsed) === '"turn.completed"')!;
  const started = fold.caseBlock.clauses.find((clause) => ts.isCaseClause(clause)
    && clause.expression.getText(parsed) === '"turn.started"');
  const tracker = parsed.statements.find((node) => ts.isVariableStatement(node)
    && node.declarationList.declarations.some((declaration) => declaration.name.getText(parsed) === "unreadTurns"));
  const botUnread = find(completed, (node) => ts.isIfStatement(node)
    && node.thenStatement.getText(parsed) === 'store.patchBot(bot.id, { unread: true }, { soon: true });')!;
  const groupUnread = find(completed, (node) => ts.isExpressionStatement(node)
    && node.getText(parsed).startsWith("store.patchGroup(group.id, { busyBotId: groupLines.busy(roomThreadId),"))!;
  const decision = find(completed, (node) => ts.isVariableStatement(node)
    && node.declarationList.declarations.some((declaration) => declaration.name.getText(parsed) === "addedMessage"));
  const summaries = find(completed, (node) => ts.isForOfStatement(node)
    && node.getText(parsed).includes("turnSummary.settle"))!;
  const failed = fold.caseBlock.clauses.find((clause) => ts.isCaseClause(clause)
    && clause.expression.getText(parsed) === '"runtime.error"')!;
  const screen = find(completed, (node) => ts.isCallExpression(node)
    && node.expression.getText(parsed) === "finalScreenFrame(bot.id).then") as ts.CallExpression;
  const release = parsed.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "releaseInterruptedBot")!;
  const roomTurn = parsed.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "runClaimedGroupMemberTurn")!;
  const roomStart = find(roomTurn, (node) => ts.isVariableStatement(node)
    && node.declarationList.declarations.some((declaration) => declaration.name.getText(parsed) === "messagesAtStart"));
  const roomFallback = find(roomTurn, (node) => ts.isIfStatement(node)
    && node.expression.getText(parsed) === "!member && store.group(group.id)?.busyBotId === bot.id")!;
  const memoryPass = { onTurn: vi.fn() };
  const cfg: AppConfig = {};
  const joinedRoomThreads = new Set<string>();
  const deps: Record<string, unknown> = {
    runtimeErrorTool, accounts: new Map(), refreshCodexPromo: () => {}, usageBoard: { touch() {} }, profileSyncSettings: { deviceId: "pc-a" },
    reportServerFailure: () => {}, terminalBridgeAccess: null, INCOMPLETE_LOG_MESSAGE: "internal log failure",
    ...turnReply, cfg, showToolCallsEnabled, joinedRoomThreads, routineRun: undefined, store, bot: { id: "bot-1" }, group: { id: "group-1" },
    askTexts: { started() {}, text() {} },
    routineReportGroup: undefined, turnSummary: turnReply.turnSummaries(), limitWaits: { bind: () => {} }, keyModelMoves: new Map(),
    capturePictures: () => undefined, coldLoading: () => undefined,
    turnRegistry: { started() {} }, bindPeerTurn: () => {}, settleMovingTurn: () => {}, paneNoteTurnThreads: new Set<string>(), turnOwnerId: "bot-1",
    speaker: undefined, paneWake: { errorRow: (_owner: unknown, _thread: string, write: () => unknown) => write() },
    memoryPass, memorySleep: { onTurn() {} }, summaryBuild: { onSettled() {} }, restBack: { onTurn() {}, onSettled() {} }, ownNoteEngine: () => true,
    roomThreadId: "thread-1", member: undefined, continuation: undefined,
    threadId: "thread-1", stopScreenPoller: () => {}, activeVpsThreads: new Map(), groupSpeakers: new Map(), groupLines: { busy: () => null },
    onRoomLane: () => false, lane: false, roomTurnLines: new Map(), turnEndStamp,
    staleForumEvent: () => false, forumSessionOf: () => undefined,
    forumTurnWatcher: { turnStarted() {}, turnStopped() {}, retrySeen: async () => {} },
    pushMessage: (message: Omit<Message, "id" | "at">) => {
      const full = { id: `message-${messages.length}`, at: 1, ...message };
      messages.push(full);
      return full;
    },
  };
  if (tracker) deps.unreadTurns = compile(`${tracker.getText(parsed)}\nreturn unreadTurns;`, deps);
  let turn = 0;
  return {
    state,
    joinedRoom(answersRoom: boolean) {
      joinedRoomThreads.add("thread-1");
      deps.onRoomLane = () => answersRoom;
    },
    workSteps(on: boolean) {
      cfg.features = { showToolCalls: on };
    },
    paneNote() {
      (deps.paneNoteTurnThreads as Set<string>).add("thread-1");
    },
    start(runtime = true) {
      deps.event = { threadId: "thread-1", turnId: `turn-${++turn}` };
      state.busyBotId = "bot-1";
      if (roomStart) deps.messagesAtStart = compile(`${roomStart.getText(parsed)}\nreturn messagesAtStart;`, deps);
      if (runtime && started) {
        memoryPass.onTurn.mockClear();
        compile(started.statements.filter((node) => !ts.isBreakStatement(node)).map((node) => node.getText(parsed)).join("\n"), deps);
        expect(memoryPass.onTurn).toHaveBeenCalledExactlyOnceWith("bot-1");
      }
    },
    append(message: Omit<Message, "id" | "at">) {
      const full = { id: `message-${messages.length}`, at: 1, ...message };
      messages.push(full);
      if (message.kind === "text") {
        (deps.turnSummary as ReturnType<typeof turnReply.turnSummaries>).note("thread-1", `turn-${turn}`, full.id, Boolean(message.summarized));
      }
    },
    settle(interrupted = false) {
      deps.verifyDisposition = { interrupted };
      compile([summaries, decision, target === "bot" ? botUnread : groupUnread].filter(Boolean).map((node) => node!.getText(parsed)).join("\n"), deps);
    },
    fail() {
      Object.assign(deps.event as object, { type: "runtime.error", message: "Engine could not start", setup: true });
      compile(`switch (event.type) { ${failed.getText(parsed)} }`, deps);
    },
    screen(): Promise<void> {
      return compile(`return (${screen.arguments[0]!.getText(parsed)})({ png: "pixels", mime: "image/png" });`, deps);
    },
    interrupt() {
      compile(`${release.getText(parsed)}\nreleaseInterruptedBot(bot.id, threadId);`, deps);
    },
    fallback() {
      compile(roomFallback.getText(parsed), deps);
    },
  };
}

const visible: Array<[string, Omit<Message, "id" | "at">]> = [
  ["final reply", { role: "bot", kind: "text", text: "Done." }],
  ["mid-turn line with an empty final", { role: "bot", kind: "text", text: "The check passed." }],
  ["file attachment", { role: "bot", kind: "text", text: '<attached-file path="/tmp/report.txt" />' }],
  ["image attachment", { role: "bot", kind: "screen", image: "result.png", shown: true }],
  ["question card", { role: "bot", kind: "options", card: { title: "Choose", subtitle: "Continue?", options: ["Yes", "No"] } }],
  ["connector card", { role: "bot", kind: "connector", connector: { slug: "github", label: "GitHub", description: "Connect", status: "required", resumeKey: "request-1" } }],
  ["credential card", { role: "bot", kind: "secret", secret: { target: "xaiApiKey", label: "API key", description: "Connect", placeholder: "Key", helpUrl: "https://example.com", requestKey: "request-1" } }],
  ["routine output", { role: "bot", kind: "routine.run", text: "Routine completed." }],
  ["promoted summary", { role: "bot", kind: "text", text: "Checked the report.", summarized: true }],
  ["turn error", { role: "bot", kind: "activity", tool: { name: "error: turn failed", ok: false } }],
  ["peer reply", { role: "bot", kind: "activity", text: "The peer replied.", tool: { name: "Reply from @Peer" }, comm: { groupId: "peer-room", withBotId: "peer", withName: "Peer", withColor: "blue", peer: "reply" } }],
];

const workSteps: typeof visible = [
  ["failed command", { role: "bot", kind: "activity", tool: { name: "Bash", ok: false } }],
  ["permission control failure", { role: "bot", kind: "activity", tool: { name: "Auto mode couldn't answer: missing request ID", ok: false } }],
  ["screen frame", { role: "bot", kind: "screen", png: "pixels", mime: "image/png" }],
];

describe.each(["bot", "group"] as const)("%s turn unread", (target) => {
  it.each(workSteps)("marks a turn with only a %s unread while Work Steps shows it", (_label, message) => {
    for (const on of [false, true]) {
      const r = rig(target);
      r.workSteps(on);
      r.start();
      r.append(message);
      r.settle();
      expect(r.state.unread).toBe(on);
    }
  });

  it("marks an engine failure unread before turn.started", () => {
    const r = rig(target);
    r.start(false);
    r.fail();
    r.settle();
    expect(r.state.unread).toBe(true);
  });

  it("keeps a stopped reply quiet without clearing an earlier unread dot", () => {
    const r = rig(target);
    for (const unread of [false, true]) {
      r.state.unread = unread;
      r.start();
      r.append({ role: "bot", kind: "text", text: "Checking." });
      r.append({ role: "bot", kind: "text", text: "Partial", stopped: true });
      r.settle(true);
      expect(r.state.unread).toBe(unread);
      if (target === "group") expect(r.state.busyBotId).toBeNull();
    }
  });

  it("preserves unread after an empty turn and a tool-only turn", () => {
    const r = rig(target);
    for (const unread of [false, true]) {
      r.state.unread = unread;
      r.start();
      r.settle();
      expect(r.state.unread).toBe(unread);
      r.start();
      r.append({ role: "bot", kind: "activity", tool: { name: "Read", ok: true } });
      r.append({ role: "bot", kind: "text", text: " \n" });
      r.settle();
      expect(r.state.unread).toBe(unread);
      if (target === "group") expect(r.state.busyBotId).toBeNull();
    }
  });

  it("preserves unread through worker status changes until a reply arrives", () => {
    const pane = { role: "bot", kind: "note", workerSessionId: "abc00001-worker" } as const;
    const events: Omit<Message, "id" | "at">[] = [
      { role: "bot", kind: "launch", text: "Launched Review\nSession: abc00001-worker" },
      { ...pane, workerPermission: "open", text: "[pane abc00001] PERMISSION: Review" },
      { ...pane, workerPermission: "closed", quiet: true, text: "[pane abc00001] PERMISSION CLOSED: Done" },
      { ...pane, text: "[pane abc00001] WAITING: Check the pane." },
      { role: "bot", kind: "launch", text: "Resumed Review\nSession: abc00001-worker" },
      { ...pane, text: "[pane abc00001] DONE Review branch=local sha=12345678 dirty=no" },
      { role: "bot", kind: "note", text: "[pane abc00001] FINISHED: command ended without a report." },
    ];
    const r = rig(target);
    for (const event of events) {
      for (const unread of [false, true]) {
        r.state.unread = unread;
        r.start();
        r.append(event);
        r.settle();
        expect.soft(r.state.unread, event.text).toBe(unread);
      }
    }
    r.state.unread = false;
    r.start();
    r.append(events[1]!);
    r.append({ role: "bot", kind: "text", text: "The review is ready." });
    r.append(events[2]!);
    r.settle();
    expect(r.state.unread).toBe(true);
  });

  it.each(visible)("marks a %s unread without leaking into the next turn", (_label, message) => {
    const r = rig(target);
    r.start();
    r.append(message);
    if (_label === "mid-turn line with an empty final") r.append({ role: "bot", kind: "text", text: "" });
    r.settle();
    expect(r.state.unread).toBe(true);
    r.state.unread = false;
    r.start();
    r.settle();
    expect(r.state.unread).toBe(false);
  });

  it.each([
    ["Auto Notes", { memoryBotId: "bot-1" }],
    ["in-turn", {}],
  ])("keeps a turn whose only new row is an %s memory save read", (_label, extra) => {
    const r = rig(target);
    r.start();
    r.append({ role: "bot", kind: "activity", tool: { name: "memory.save", spoken: "Saved your preference.", ok: true, ...extra } });
    r.settle();
    expect(r.state.unread).toBe(false);
    r.start();
    r.append({ role: "bot", kind: "activity", tool: { name: "memory.save", spoken: "Saved your preference.", ok: true, ...extra } });
    r.append({ role: "bot", kind: "text", text: "Done." });
    r.settle();
    expect(r.state.unread).toBe(true);
  });

  it("keeps a pane-note turn with only an engine summary hidden and read", () => {
    const r = rig(target);
    r.paneNote();
    r.start();
    r.append({ role: "bot", kind: "text", text: "Checked the report.", summarized: true });
    r.settle();
    expect(r.state.unread).toBe(false);
  });

  it("ignores old replies, user sends, and compaction records", () => {
    const r = rig(target);
    r.append({ role: "bot", kind: "text", text: "Previous reply." });
    r.start();
    r.append({ role: "user", kind: "text", text: "A queued instruction." });
    r.append({ role: "bot", kind: "compaction", compaction: {} });
    r.settle();
    expect(r.state.unread).toBe(false);
  });
});

it.each([[false, true], [true, true], [false, false]])("marks a final screen unread only when shown (stopped %s, Work Steps %s)", async (interrupted, on) => {
  const r = rig("bot");
  r.workSteps(on);
  r.start();
  r.settle(interrupted);
  expect(r.state.unread).toBe(false);
  await r.screen();
  expect(r.state.unread).toBe(on && !interrupted);
});

describe("group unread fallbacks", () => {
  it.each(["settle", "interrupt", "fallback"] as const)("only a completed reply alongside a wake marks the room unread on %s", (finish) => {
    for (const reply of [false, true]) {
      const r = rig("group");
      r.start();
      r.append({ role: "bot", kind: "routine.run", text: "Routine completed.", routineRun: {
        runId: "run", routineId: "routine", routineName: "Check in", status: "completed", wake: true,
      } });
      r.append({ role: "bot", kind: "activity", tool: { name: "Read", ok: true } });
      if (reply) r.append({ role: "bot", kind: "text", text: "Launch confirmed." });
      r[finish]();
      expect(r.state.unread).toBe(reply && finish !== "interrupt");
      if (finish === "interrupt") {
        r.start();
        r.append({ role: "bot", kind: "routine.run", text: "Routine completed.", routineRun: {
          runId: "next", routineId: "routine", routineName: "Check in", status: "completed", wake: true,
        } });
        r.settle();
        expect(r.state.unread).toBe(false);
      }
    }
  });

  it.each(["settle", "fallback"] as const)("keeps an answer of a bot beside the main one read on %s", (finish) => {
    const r = rig("group");
    r.start();
    r.append({ role: "bot", kind: "text", text: "The cover is drawn.", roomReplyId: "beside" });
    r[finish]();
    expect(r.state.unread).toBe(false);
    r.start();
    r.append({ role: "bot", kind: "activity", tool: { name: "error: turn failed", ok: false } });
    r[finish]();
    expect(r.state.unread).toBe(true);
  });

  it.each(["interrupt", "fallback"] as const)("marks only a completed reply unread during %s", (finish) => {
    const r = rig("group");
    r.start(finish === "interrupt");
    r.append({ role: "bot", kind: "activity", tool: { name: "Read", ok: true } });
    r[finish]();
    expect(r.state.unread).toBe(false);
    expect(r.state.busyBotId).toBeNull();
    r.start(finish === "interrupt");
    r.append({ role: "bot", kind: "text", text: "The result is ready." });
    r[finish]();
    expect(r.state.unread).toBe(finish !== "interrupt");
  });
});

it.each([[false, true], [true, false]])("in a joined group's chat only a turn that answers into the group (%s) leaves the bot unmarked", (answersRoom, unread) => {
  const r = rig("bot");
  r.joinedRoom(answersRoom);
  r.start();
  r.append({ role: "bot", kind: "text", text: "Because it was ready." });
  r.settle();
  expect(r.state.unread).toBe(unread);
});

const from = (botId: string) => ({ from: { botId, name: "Bot", color: "blue" } });
it.each(["settle", "fallback"] as const)("two bots at work in one group: on %s only the bot that spoke marks it", (finish) => {
  for (const [botId, unread] of [["bot-2", false], ["bot-1", true]] as const) {
    const r = rig("group");
    r.start(finish === "settle");
    r.append({ role: "bot", kind: "activity", tool: { name: "Read", ok: true }, ...from("bot-1") });
    r.append({ role: "bot", kind: "text", text: "Here is the plan.", ...from(botId) });
    r[finish]();
    expect(r.state.unread).toBe(unread);
  }
});

it.each(["bot", "group"] as const)("a %s turn with only somebody else's row, a hidden note or an answered question stays read", (target) => {
  const comm = { groupId: "pair", withBotId: "peer", withName: "Peer", withColor: "blue" };
  const rows: Omit<Message, "id" | "at">[] = [
    { role: "bot", kind: "note", quiet: true, text: "You answered in a group.", roomEcho: { groupId: "group-2" } },
    { role: "bot", kind: "activity", tool: { name: "Message from @Peer" }, comm: { ...comm, peer: "from" } },
    { role: "bot", kind: "activity", text: "Done.", tool: { name: "Reply from @Peer" }, comm: { ...comm, peer: "reply", taskId: "ask", mailKey: "ask:reply:thread-1" } },
    { role: "bot", kind: "routine.run", text: "Routine completed", routineRun: { runId: "run", routineId: "routine", routineName: "Other", status: "completed", runOn: "maus", scheduledFor: 1 } },
    { role: "bot", kind: "options", card: { title: "Choose", subtitle: "Continue?", options: ["Yes", "No"], answered: "Yes" } },
  ];
  for (const row of rows) {
    const r = rig(target);
    r.start();
    r.append(row);
    r.settle();
    expect([row.kind, r.state.unread]).toEqual([row.kind, false]);
  }
});
