import { readFileSync } from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { join } from "node:path";
import { Readable } from "node:stream";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { composeMessage, pasteAttachment } from "../src/lib/composer-attachments.ts";
import { autoVerdict } from "./auto-approve.ts";
import { rootForStart } from "./comms-root.ts";
import { _resetPending, drainWaitingOn, findDelegationReceipt, finishDelegatedTurn } from "./delegations.ts";
import { createInternalRoutes } from "./internal-routes.ts";
import { TurnRegistry, turnRegistry } from "./turn-registry.ts";
import { groupMentionTargets, groupPostChain } from "./group-mentions.ts";
import { groupResponders } from "./group-responders.ts";
import { createGroupRoutes } from "./group-routes.ts";
import { messageDatabase } from "./message-db.ts";
import { SendSequencer } from "./send-idempotency.ts";
import { mentionedBots, roomResponders, Store, type BotRecord, type GroupRecord, type Message } from "./store.ts";
import { owedRoomResponders, packetAfterInterruption, roomRepliers, TaskResumeScheduler } from "./task-recovery-flush.ts";
import { seedTaskResumePacket } from "./task-state-fold.ts";

const index = ts.createSourceFile("index.ts", readFileSync(join(import.meta.dirname, "index.ts"), "utf8").replace(/\r\n/g, "\n"), ts.ScriptTarget.Latest, true);

/** A top-level function, class or const of index.ts, built against `deps`. */
function load(name: string, deps: Record<string, unknown>) {
  const node = index.statements.find((statement) =>
    ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name?.text === name)
    || (ts.isVariableStatement(statement) && statement.declarationList.declarations.some((item) => item.name.getText(index) === name)));
  const code = ts.transpileModule(node!.getText(index), { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
  return new Function(...Object.keys(deps), `${code}\nreturn ${name};`)(...Object.values(deps));
}

const botChat = ts.createSourceFile("bot-chat-routes.ts", readFileSync(join(import.meta.dirname, "bot-chat-routes.ts"), "utf8").replace(/\r\n/g, "\n"), ts.ScriptTarget.Latest, true);
const findResumeTask = (node: ts.Node): ts.ArrowFunction | undefined =>
  ts.isPropertyAssignment(node) && node.name.getText(botChat) === "resumeTask" && ts.isArrowFunction(node.initializer) ? node.initializer : ts.forEachChild(node, findResumeTask);
const resumeTaskCode = ts.transpileModule(`async function resumeTask(res, m) ${findResumeTask(botChat)!.body.getText(botChat)}`, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;

let store: Store;
let kai: BotRecord;
let ray: BotRecord;
let zed: BotRecord;
let group: GroupRecord;

beforeEach(() => {
  store = new Store(() => ({ instanceId: "fake", model: "m" }));
  [kai, ray, zed] = [store.createBot(), store.createBot(), store.createBot()];
  group = store.createGroup("Launch", [kai.id, ray.id, zed.id]);
});

const reply = (bot: BotRecord, text: string) =>
  store.appendMessage(group.threadId, { role: "bot", kind: "text", text, from: { botId: bot.id, name: bot.name, color: bot.color } });

it("keeps a stopped sender out but lets a fresh unattended turn wake the bot once", () => {
  const turnRegistry = new TurnRegistry();
  const stoppedSenders = new WeakMap();
  const sender = { botId: kai.id, threadId: kai.threadId, owner: "user" as const, depth: 0 };
  const enqueueDrainedRoomTurn = vi.fn();
  const post = load("routeGroupPost", { store, turnRegistry, stoppedSenders, groupPostChain, groupMentionTargets,
    isUnattended: () => true, staleTurnEvent: () => false, ROOT_TURNS: 1, enqueueDrainedRoomTurn });
  const mention = () => post(group, kai, { text: "@" + ray.name + " review this" }, kai.threadId);
  turnRegistry.start("first", sender);
  const stop = load("cancelGroupTurnOperations", { store, stoppedSenders, turnRegistry, groupTurnOperations: new Map() });
  stop(group.id, group.threadId);
  mention();
  expect(enqueueDrainedRoomTurn).not.toHaveBeenCalled();
  expect(store.messagesFor(group.threadId).at(-1)?.tool?.name).toContain("the group was stopped");
  turnRegistry.start("second", sender);
  mention();
  mention();
  expect(enqueueDrainedRoomTurn).toHaveBeenCalledExactlyOnceWith(ray.id, group.threadId, expect.objectContaining({ unattended: true, hop: 1 }));
});

it("hands an Auto bot's unattended work to an Ask bot as unattended", () => {
  store.patchBot(kai.id, { autoApprove: true });
  const unattendedBots = new Set<string>();
  const markUnattended = load("markUnattended", { store, unattendedBots });
  const isUnattended = load("isUnattended", { store, unattendedBots });
  const turnRegistry = new TurnRegistry();
  const enqueueDrainedRoomTurn = vi.fn();
  const post = load("routeGroupPost", { store, turnRegistry, stoppedSenders: new WeakMap(), groupPostChain, groupMentionTargets,
    isUnattended, staleTurnEvent: () => false, ROOT_TURNS: 1, enqueueDrainedRoomTurn });
  turnRegistry.start("routine", { botId: kai.id, threadId: kai.threadId, owner: "user" as const, depth: 0 });
  markUnattended(kai.id);
  post(group, kai, { text: "@" + ray.name + " review this" }, kai.threadId);
  expect(enqueueDrainedRoomTurn).toHaveBeenCalledWith(ray.id, group.threadId, expect.objectContaining({ unattended: true }));
  markUnattended(ray.id);
  expect(isUnattended(ray.id)).toBe(true);
});

it("lets an Auto bot handed unattended work answer its own requests without a question", async () => {
  store.patchBot(ray.id, { autoApprove: true });
  const unattendedBots = new Set<string>();
  load("markUnattended", { store, unattendedBots })(ray.id);
  let fold: ts.CaseClause | undefined;
  const walk = (node: ts.Node) => {
    if (ts.isCaseClause(node) && node.expression.getText(index) === '"request.opened"') fold = node;
    ts.forEachChild(node, walk);
  };
  walk(index);
  const respondToRequest = vi.fn(async () => "delivered");
  const pushMessage = vi.fn();
  const scope = {
    event: { type: "request.opened", requestType: "permission", requestId: "r1", threadId: ray.threadId, tool: "Bash", summary: "npm test" },
    bot: store.bot(ray.id), group: undefined, speaker: undefined, store, readOnlyTurnThreads: new Set(), autoVerdict, pushMessage,
    isUnattended: load("isUnattended", { store, unattendedBots }), turnCwdByThread: new Map(), appendDecision: vi.fn(), DATA_DIR: "",
    botAccounts: { instance: () => ({ adapter: { respondToRequest } }) },
  };
  const code = ts.transpileModule(`switch (event.type) { ${fold!.getText(index)} }`, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
  new Function(...Object.keys(scope), code)(...Object.values(scope));
  await vi.waitFor(() => expect(respondToRequest).toHaveBeenCalledWith(ray.threadId, "r1", { behavior: "allow" }));
  expect(pushMessage).toHaveBeenCalledWith(expect.objectContaining({ tool: expect.objectContaining({ approval: true, ok: true }) }));
});

it("routes live mentions without reading group history and looks up only missing speakers", () => {
  reply(ray, "here");
  reply({ ...zed, id: "gone", name: "Old name" }, "earlier");
  reply({ ...zed, id: "gone", name: "Former member" }, "later");
  const cold = new Store(() => kai.modelSelection);
  const targets = (text: string) => [...groupMentionTargets(cold, group, group.threadId, kai.id, text, {
    ...groupPostChain(undefined, group), depth: 0, limit: 1, readOnly: false, stopped: () => false,
  })].map(({ id }) => id);
  const prepare = vi.spyOn(messageDatabase(), "prepare");
  try {
    expect(targets(`@${ray.name} review this`)).toEqual([ray.id]);
    expect(targets("@everyone")).toEqual([ray.id, zed.id]);
    expect(prepare).not.toHaveBeenCalled();
    expect(targets("@Old name")).toEqual([]);
    expect(targets("@Former member")).toEqual([]);
    expect(cold.loaded(group.threadId)).toBe(false);
    const [speakers] = prepare.mock.calls.find(([sql]) => sql.includes("messages_bot_engine"))!;
    const db = messageDatabase();
    const json = db.prepare("SELECT cid FROM pragma_table_info('messages') WHERE name = 'json'").get()!.cid;
    expect(db.prepare("EXPLAIN " + speakers).all(group.threadId)).not.toContainEqual(expect.objectContaining({ opcode: "Column", p2: json }));
  } finally {
    prepare.mockRestore();
  }
  expect(cold.messagesFor(group.threadId).filter((m) => m.kind === "activity").map((m) => m.tool?.name))
    .toEqual(["error: Former member wasn't asked: the bot is unavailable in this group."]);
});

it("reports a repeated handoff and a missing teammate, and permits a fresh turn to hand off again", () => {
  const chain = { spoken: new Set<string>(), notices: new Set<string>(), depth: 0, limit: 1, readOnly: false, stopped: () => false };
  const targets = (text: string, history = chain) => [
    ...groupMentionTargets(store, group, group.threadId, kai.id, text, history),
  ].map((target) => target.id);
  expect(targets(`@${ray.name} first cut`)).toEqual([ray.id]);
  expect(targets(`@${ray.name} same turn`)).toEqual([]);
  expect(targets(`@${ray.name} still the same turn`)).toEqual([]);
  store.patchGroup(group.id, { memberIds: [kai.id, ray.id] });
  expect(targets(`@${zed.name} take a look`)).toEqual([]);
  expect(store.messagesFor(group.threadId).map((row) => row.tool?.name)).toEqual([
    `error: ${ray.name} wasn't asked: that handoff was already requested.`,
    `error: ${zed.name} wasn't asked: the bot is unavailable in this group.`,
  ]);
  const fresh = { ...chain, spoken: new Set<string>(), notices: new Set<string>() };
  expect(targets(`@${ray.name} second cut`, fresh)).toEqual([ray.id]);
  expect(targets(`@${ray.name} repeat second cut`, fresh)).toEqual([]);
  expect(store.messagesFor(group.threadId).at(-1)?.tool?.name).toBe(`error: ${ray.name} wasn't asked: that handoff was already requested.`);
});

it("reports a blocked target once when the same turn tags it in two rooms", () => {
  const other = store.createGroup("Review", [kai.id, ray.id]);
  const source = { botId: kai.id, threadId: kai.threadId, owner: "user" as const, depth: 0, rootId: null, nowWatch: [] };
  for (const room of [group, other]) {
    const history = groupPostChain(source, room);
    expect([...groupMentionTargets(store, room, room.threadId, kai.id, `@${ray.name} review this`, {
      ...history, depth: 0, limit: 1, readOnly: false, stopped: () => true,
    })]).toEqual([]);
  }
  expect(store.messagesFor(group.threadId).at(-1)?.tool?.name).toBe(`error: ${ray.name} wasn't asked: the group was stopped.`);
  expect(store.messagesFor(other.threadId)).toEqual([]);
});

const groupTurn = (overrides: Record<string, unknown> = {}) => {
  const groupQueues = new Map<string, Promise<void>>();
  const runGroupMemberTurn = vi.fn(async (_group: string, _thread: string, _botId: string) => true);
  const start = load("startGroupTurn", {
    store,
    peopleOnlyRoom: () => false,
    roomSetupPending: () => false,
    rootForStart: () => null,
    noteTalked: vi.fn(),
    mentionedBots,
    roomResponders,
    groupResponders,
    resumePaneWakes: vi.fn(),
    taskPacketForWrite: () => null,
    seedTaskResumePacket: () => ({ instructionId: "i1" }),
    persistTaskPacket: vi.fn(),
    beginGroupTurnOperation: () => ({ cancelled: false, instructionId: "i1" }),
    finishGroupTurnOperation: vi.fn(),
    groupQueues,
    runGroupMemberTurn,
    roomTurnStillAssigned: load("roomTurnStillAssigned", { store }),
    ...overrides,
  });
  const ran = async (send: () => unknown) => {
    send();
    await groupQueues.get(group.id);
    return runGroupMemberTurn.mock.calls.map((call) => call[2]);
  };
  return { start, ran };
};

describe("one answer per member for the same group message", () => {
  afterEach(_resetPending);

  const ask = async (from: BotRecord, to: BotRecord, askBotAndWait: () => Promise<{ replied: boolean; text: string }>, message = "One word each", fromThreadId = group.threadId) => {
    const bus = { store, broadcast: vi.fn() };
    const routes = createInternalRoutes({
      store, commsBus: bus, approvalBus: bus, readOnlyTurn: () => false, askBotAndWait,
      connectorThread: (botId: string, threadId: string) => store.conversationForBot(botId, threadId),
    } as unknown as Parameters<typeof createInternalRoutes>[0]);
    const req = new IncomingMessage(new Socket());
    const res = new ServerResponse(req);
    const end = vi.spyOn(res, "end").mockReturnValue(res);
    const pending = routes.askBot(req, res);
    req.emit("data", JSON.stringify({ fromBotId: from.id, fromThreadId, toBotId: to.id, message }));
    req.emit("end");
    await pending;
    return JSON.parse(String(end.mock.calls[0]![0]));
  };

  async function round(members: BotRecord[], script: (bot: BotRecord) => Promise<void>, message = "One word each") {
    store.patchGroup(group.id, { memberIds: members.map((bot) => bot.id), defaultResponder: { kind: "everyone" } });
    const failures: unknown[] = [];
    const runGroupMemberTurn = load("runGroupMemberTurn", {
      store, hostedTurnRefused: () => false, botHasActiveTurn: () => false, tryClaimTurnStart: () => true,
      takeStartingHold: () => () => {}, turnStartClaims: new Map(), continueQueuedDrainIfIdle: vi.fn(), drainQueuedSends: vi.fn(),
      runClaimedGroupMemberTurn: async (_id: string, threadId: string, botId: string, depth: number, spoken: Set<string>,
        _card: unknown, _error: unknown, _cancelled: unknown, _release: unknown, instructionId: string) => {
        const bot = store.bot(botId)!;
        spoken.add(botId);
        const turnId = instructionId + botId;
        turnRegistry.start(turnId, { botId, threadId, owner: "room", depth, rootId: rootForStart(threadId, { kind: "human", messageKey: instructionId }),
          roomMentionChain: { spoken, notices: new Set(), readOnly: false, instructionId } });
        try {
          await script(bot);
          store.appendMessage(threadId, { role: "bot", kind: "text", text: "direct " + bot.name, turnLineId: instructionId, turnEnd: true,
            from: { botId, name: bot.name, color: bot.color } });
        } catch (error) {
          failures.push(error);
        } finally {
          turnRegistry.settle(turnId);
        }
        return true;
      },
    });
    const { start, ran } = groupTurn({
      runGroupMemberTurn,
      seedTaskResumePacket: ({ messageId }: { messageId: string }) => ({ instructionId: messageId }),
      beginGroupTurnOperation: (_group: string, _thread: string, instructionId: string) => ({ cancelled: false, instructionId }),
    });
    const mark = store.rowMark(group.threadId);
    await ran(() => start(group.id, message));
    expect(failures).toEqual([]);
    return store.rowsSince(group.threadId, mark).filter((row) => row.role === "bot" && row.kind === "text").map((row) => row.text);
  }

  it("keeps a named member's turn after a teammate asks a different question", async () => {
    const lines = await round([kai, ray], async bot => {
      if (bot.id === kai.id) await ask(bot, ray, async () => ({ replied: true, text: "1.0.340" }), "Which version?");
    }, `@${kai.name} write the note. @${ray.name} list the open bugs.`);
    expect(lines).toEqual(["1.0.340", "direct " + kai.name, "direct " + ray.name]);
  });

  it("shows a forwarded question's answer once without the group mentions", async () => {
    const lines = await round([kai, ray], async bot => {
      if (bot.id === kai.id) await ask(bot, ray, async () => ({ replied: true, text: "BLUE" }));
    }, `@${kai.name} @${ray.name} One word each`);
    expect(lines).toEqual(["BLUE", "direct " + kai.name]);
  });

  it("counts the second bot's saved answer even with another user line waiting", async () => {
    const lines = await round([kai, ray], async (bot) => {
      if (bot.id === kai.id) await ask(bot, ray, async () => {
        store.appendMessage(group.threadId, { role: "user", kind: "text", text: "Next question" });
        return { replied: true, text: "BLUE" };
      });
    });
    expect(lines).toEqual(["BLUE", "direct " + kai.name]);
    expect(await round([kai, ray], async () => {})).toEqual(["direct " + kai.name, "direct " + ray.name]);
  });

  it("reuses an earlier direct answer and still lets the third member speak", async () => {
    const run = vi.fn(async () => ({ replied: true, text: "duplicate" }));
    const lines = await round([kai, ray, zed], async (bot) => {
      if (bot.id === ray.id) expect(await ask(bot, kai, run)).toMatchObject({ text: "direct " + kai.name, replied: true, shown: true });
    });
    expect(run).not.toHaveBeenCalled();
    expect(lines).toEqual([kai, ray, zed].map((bot) => "direct " + bot.name));
  });

  it("delivers each follow-up even after the teammate already answered the group", async () => {
    const run = vi.fn().mockResolvedValueOnce({ replied: true, text: "Fix line 4" }).mockResolvedValueOnce({ replied: true, text: "Good now" });
    const lines = await round([ray, kai], async bot => {
      if (bot.id !== kai.id) return;
      expect((await ask(bot, ray, run, "Review my draft")).text).toBe("Fix line 4");
      expect((await ask(bot, ray, run, "Check my edit")).text).toBe("Good now");
    });
    expect(run).toHaveBeenCalledTimes(2);
    expect(lines).toEqual(["direct " + ray.name, "Fix line 4", "Good now", "direct " + kai.name]);
  });

  async function queuedAsk(question = "One word each") {
    let pending = "";
    const lines = await round([kai, ray], async (bot) => {
      if (bot.id === kai.id) {
        store.patchBot(ray.id, { busy: true });
        try {
          pending = (await ask(bot, ray, async () => ({ replied: true, text: "unexpected" }), question)).taskId;
        } finally {
          store.patchBot(ray.id, { busy: false });
        }
      }
    });
    expect(lines).toEqual(["direct " + kai.name, "direct " + ray.name]);
    expect(pending).toBeTruthy();
    return pending;
  }

  it("delivers a different queued question even after the member answered the group", async () => {
    const pending = await queuedAsk("Check my edit");
    const bus = { store, broadcast: vi.fn() };
    const run = vi.fn();
    drainWaitingOn(bus, bus, run);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]![7]).toBe("Check my edit");
    finishDelegatedTurn(bus, { taskId: pending, toBotId: ray.id, sourceBotId: kai.id, sourceThreadId: group.threadId, ask: true }, true, "Good now");
    expect(findDelegationReceipt(pending)?.result).toBe("Good now");
    expect(store.messagesFor(group.threadId).some(row => row.text === "Good now")).toBe(true);
  });

  it("reuses a direct answer when a queued question is ready to run", async () => {
    const pending = await queuedAsk();
    const run = vi.fn();
    const bus = { store, broadcast: vi.fn() };
    drainWaitingOn(bus, bus, run);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(run).not.toHaveBeenCalled();
    expect(findDelegationReceipt(pending)).toMatchObject({ status: "done", result: "direct " + ray.name });
  });

  it("keeps a saved direct answer when a delayed peer reply arrives", async () => {
    const pending = await queuedAsk();
    finishDelegatedTurn({ store, broadcast: vi.fn() }, { taskId: pending, toBotId: ray.id, sourceBotId: kai.id, sourceThreadId: group.threadId, ask: true }, true, "late answer");
    expect(store.messagesFor(group.threadId).filter((row) => row.role === "bot" && row.kind === "text")).toHaveLength(2);
  });

  it("leaves separate questions in a private chat alone", async () => {
    const threadId = kai.threadId;
    const rootId = rootForStart(threadId, { kind: "human", messageKey: "private" });
    turnRegistry.start("private", { botId: kai.id, threadId, owner: "user", depth: 0, rootId });
    try {
      for (const text of ["first", "second"]) {
        expect(await ask(kai, ray, async () => ({ replied: true, text }), text, threadId)).toMatchObject({ text, replied: true });
      }
    } finally {
      turnRegistry.settle("private");
    }
  });

  it("lets two members share one peer answer and leaves an unanswered member eligible", async () => {
    const run = vi.fn(async () => ({ replied: true, text: "GOLD" }));
    const lines = await round([kai, ray, zed], async (bot) => {
      if (bot.id === kai.id) await ask(bot, ray, async () => ({ replied: false, text: "no answer" }));
      if (bot.id !== zed.id) await ask(bot, zed, run);
    });
    expect(lines).toEqual(["GOLD", "direct " + kai.name, "direct " + ray.name]);
    expect(run).toHaveBeenCalledOnce();
  });
});

describe("a reply to a member's line", () => {
  const archivedLine = (name: string) => `${name} is archived and can't respond`;
  beforeEach(() => {
    store.patchGroup(group.id, { defaultResponder: { kind: "mentions" } });
  });

  it("wakes that member in a mentions-only room", async () => {
    const line = reply(ray, "Ray's take");
    const { start, ran } = groupTurn();
    expect(await ran(() => start(group.id, "why that one?", line))).toEqual([ray.id]);
  });

  it("goes to the replied-to member over the room's lead", async () => {
    store.patchGroup(group.id, { defaultResponder: { kind: "member", botId: kai.id } });
    const line = reply(ray, "Ray's take");
    const { start, ran } = groupTurn();
    expect(await ran(() => start(group.id, "why that one?", line))).toEqual([ray.id]);
  });

  it("lets an @mention or @everyone win over the reply", async () => {
    const line = reply(ray, "Ray's take");
    const first = groupTurn();
    expect(await first.ran(() => first.start(group.id, `@${zed.name} is it right?`, line))).toEqual([zed.id]);
    const second = groupTurn();
    expect(await second.ran(() => second.start(group.id, "@everyone is it right?", line))).toEqual([kai.id, ray.id, zed.id]);
  });

  it("keeps a reply to a person's line on the room's rule", async () => {
    const line = store.appendMessage(group.threadId, { role: "user", kind: "text", text: "my idea" });
    const { start, ran } = groupTurn();
    expect(await ran(() => start(group.id, "and another", line))).toEqual([]);
  });

  it("says an archived member can't respond instead of passing silently", async () => {
    const line = reply(ray, "Ray's take");
    store.patchBot(ray.id, { hidden: true });
    const { start, ran } = groupTurn();
    expect(await ran(() => start(group.id, "why that one?", line))).toEqual([]);
    expect(store.messagesFor(group.threadId).at(-1)).toMatchObject({ kind: "activity", tool: { name: expect.stringContaining(archivedLine(ray.name)), ok: false } });
  });

  it("wakes no lead or everyone for a reply to an archived member", async () => {
    for (const defaultResponder of [{ kind: "everyone" }, { kind: "member", botId: kai.id }] as const) {
      store.patchGroup(group.id, { defaultResponder });
      store.patchBot(ray.id, { hidden: false });
      const line = reply(ray, "Ray's take");
      store.patchBot(ray.id, { hidden: true });
      const { start, ran } = groupTurn();
      expect(await ran(() => start(group.id, "why that one?", line))).toEqual([]);
      expect(store.messagesFor(group.threadId).at(-1)).toMatchObject({ kind: "activity", tool: { name: expect.stringContaining(archivedLine(ray.name)) } });
    }
  });

  it("wakes none of the host's bots for a reply to a teammate's bot", async () => {
    store.patchGroup(group.id, { defaultResponder: { kind: "everyone" } });
    const line = store.appendMessage(group.threadId, { role: "bot", kind: "text", text: "Mina's bot here", from: { botId: "tb-1", name: "Bolt", color: "" }, author: { kind: "bot", id: "tb-1", name: "Bolt", owner: "p-mina" } });
    const { start, ran } = groupTurn();
    expect(await ran(() => start(group.id, "why that one?", line))).toEqual([]);
    const tagged = groupTurn();
    expect(await tagged.ran(() => tagged.start(group.id, `@${kai.name} and you?`, line))).toEqual([kai.id]);
  });

  it("names no archived member when an @mention takes the line", async () => {
    const line = reply(ray, "Ray's take");
    store.patchBot(ray.id, { hidden: true });
    const { start, ran } = groupTurn();
    expect(await ran(() => start(group.id, `@${kai.name} thoughts?`, line))).toEqual([kai.id]);
    expect(store.messagesFor(group.threadId).some((message) => message.tool?.name?.includes(archivedLine(ray.name)))).toBe(false);
  });

  it("owes the replied-to member its answer after a restart", () => {
    const answer = reply(zed, "Zed's take");
    const line = store.appendMessage(group.threadId, { role: "user", kind: "text", text: "why that one?", replyToId: answer.id });
    const queueRoomParticipation = vi.fn();
    load("queueOwedRoomTurns", { store, owedRoomResponders, roomRepliers, groupResponders, queueRoomParticipation })(group.id, group.threadId, ray.id, line.id);
    expect(queueRoomParticipation.mock.calls.map((call) => call[0])).toEqual([zed.id]);
  });
});

describe("a host's line to a person in a shared group", () => {
  const hostedTurn = () => {
    const groupQueues = new Map<string, Promise<void>>();
    const runGroupMemberTurn = vi.fn(async (_group: string, _thread: string, _botId: string) => true);
    const start = load("startGroupTurn", {
      store,
      hostSend: (_group: unknown, text: string) => ({ message: store.appendMessage(group.threadId, { role: "user", kind: "text", text }) }),
      peopleOnlyRoom: () => false,
      roomSetupPending: () => false,
      rootForStart: () => null,
      noteTalked: vi.fn(),
      mentionedBots,
      roomResponders,
      groupResponders: (_group: unknown, text: string, members: BotRecord[], rule: GroupRecord["defaultResponder"], replyTo?: Parameters<typeof roomResponders>[3], picked?: readonly string[]) =>
        roomResponders(text, members, rule, replyTo, picked, [{ id: "mina", name: "Mina" }, { id: "bolt", name: "Bolt" }]),
      resumePaneWakes: vi.fn(),
      taskPacketForWrite: () => null,
      seedTaskResumePacket: () => ({ instructionId: "i1" }),
      persistTaskPacket: vi.fn(),
      beginGroupTurnOperation: () => ({ cancelled: false, instructionId: "i1" }),
      finishGroupTurnOperation: vi.fn(),
      groupQueues,
      runGroupMemberTurn,
      roomTurnStillAssigned: load("roomTurnStillAssigned", { store }),
    });
    return async (text: string) => {
      start(group.id, text);
      await groupQueues.get(group.id);
      return runGroupMemberTurn.mock.calls.map((call) => call[2]);
    };
  };
  beforeEach(() => {
    store.patchGroup(group.id, { hosted: { roomId: "r1" }, defaultResponder: { kind: "everyone" } });
  });

  it("wakes none of this PC's bots for a tag to a person or a teammate's bot", async () => {
    expect(await hostedTurn()("@Mina lunch?")).toEqual([]);
    expect(await hostedTurn()("@Bolt can you check?")).toEqual([]);
  });

  it("keeps the room's rule for a line that tags no one, and a bot tag still wins", async () => {
    expect(await hostedTurn()("lunch?")).toEqual([kai.id, ray.id, zed.id]);
    expect(await hostedTurn()(`@Mina and @${ray.name}, lunch?`)).toEqual([ray.id]);
  });

  it("keeps the lead for a person named only inside pasted text", async () => {
    store.patchGroup(group.id, { defaultResponder: { kind: "member", botId: kai.id } });
    const minutes = Array.from({ length: 13 }, (_, i) => "Note " + i + " from the meeting").join("\n");
    const text = composeMessage("Summarize the attached minutes.", [pasteAttachment(minutes + "\nFollow up with @Mina.")]);
    expect(await hostedTurn()(text)).toEqual([kai.id]);
    expect(await hostedTurn()("@Mina " + text)).toEqual([]);
  });
});

describe("two members with one name", () => {
  beforeEach(() => {
    store.patchBot(kai.id, { name: "Mira" });
    store.patchBot(ray.id, { name: "Mira" });
    store.patchGroup(group.id, { defaultResponder: { kind: "mentions" } });
  });

  it("wakes the member picked from the @ menu and keeps the pick on the line", async () => {
    const { start, ran } = groupTurn();
    expect(await ran(() => start(group.id, "@Mira look", undefined, undefined, undefined, undefined, [], undefined, undefined, undefined, undefined, [ray.id]))).toEqual([ray.id]);
    expect(store.messagesFor(group.threadId).find((message) => message.role === "user")).toMatchObject({ text: "@Mira look", mentionIds: [ray.id] });
  });

  it("writes the pick with a shared group's line, never in a later patch", async () => {
    store.patchGroup(group.id, { hosted: { roomId: "r1" } });
    const writes: Array<Message["mentionIds"]> = [];
    store.onChange((change) => {
      if (change.type === "message" && change.message.role === "user") writes.push(change.message.mentionIds);
    });
    const { start, ran } = groupTurn({
      hostSend: (_group: unknown, text: string, _replyTo: unknown, sendId: string, _files: unknown, fields: Partial<Message>) =>
        ({ message: store.appendMessage(group.threadId, { role: "user", kind: "text", text, sendId, ...fields }) }),
      groupResponders: (_group: unknown, text: string, members: BotRecord[], rule: GroupRecord["defaultResponder"], replyTo?: Parameters<typeof roomResponders>[3], picked?: readonly string[]) =>
        roomResponders(text, members, rule, replyTo, picked),
    });
    expect(await ran(() => start(group.id, "@Mira look", undefined, "s1", undefined, undefined, [], undefined, undefined, undefined, undefined, [ray.id]))).toEqual([ray.id]);
    expect(writes).toEqual([[ray.id]]);
  });

  it("takes the picked ids from the send", async () => {
    const startGroupTurn = vi.fn(() => ({ id: "m1" }));
    const routes = createGroupRoutes({
      store,
      groupIsWorking: () => false,
      userName: () => "Edward",
      sendSequencer: new SendSequencer(),
      resolveReplyTarget: () => undefined,
      startGroupTurn,
    } as unknown as Parameters<typeof createGroupRoutes>[0]);
    const res = { writeHead: vi.fn(), end: vi.fn() };
    await routes.postMessage(Readable.from([JSON.stringify({ text: "@Mira hi", mentionIds: [ray.id] })]) as unknown as IncomingMessage, res as unknown as ServerResponse, ["", group.id] as RegExpMatchArray);
    expect(res.writeHead.mock.calls[0][0]).toBe(202);
    expect((startGroupTurn.mock.calls[0] as unknown[])[11]).toEqual([ray.id]);
  });

  it("owes the picked member its answer after a restart", () => {
    const line = store.appendMessage(group.threadId, { role: "user", kind: "text", text: "@Mira look", mentionIds: [ray.id] });
    const queueRoomParticipation = vi.fn();
    load("queueOwedRoomTurns", { store, owedRoomResponders, roomRepliers, groupResponders, queueRoomParticipation })(group.id, group.threadId, zed.id, line.id);
    expect(queueRoomParticipation.mock.calls.map((call) => call[0])).toEqual([ray.id]);
  });
});

it.each([false, true])("publishes a live idle receipt only for a settled room send (working: %s)", async (working) => {
  const broadcast = vi.fn();
  const sendId = "room-send-00000001";
  const startGroupTurn = () => {
    const message = store.appendMessage(group.threadId, { role: "user", kind: "text", text: "hello", sendId });
    broadcast({ kind: "message", threadId: group.threadId, message });
    return message;
  };
  type RouteDeps = Parameters<typeof createGroupRoutes>[0];
  const deps: Pick<RouteDeps, "store" | "groupIsWorking" | "broadcast" | "sendSequencer" | "resolveReplyTarget" | "startGroupTurn"> = {
    store,
    groupIsWorking: () => working,
    broadcast,
    sendSequencer: new SendSequencer(),
    resolveReplyTarget: () => undefined,
    startGroupTurn,
  };
  // SAFETY: only these dependencies are read when posting to this local room.
  const routes = createGroupRoutes(deps as RouteDeps);
  const req = new IncomingMessage(new Socket());
  const res = new ServerResponse(req);
  const writeHead = vi.spyOn(res, "writeHead");
  const end = vi.spyOn(res, "end").mockReturnValue(res);
  const match = `/api/groups/${group.id}/messages`.match(/^\/api\/groups\/([\w-]+)\/messages$/)!;
  const posted = routes.postMessage(req, res, match);
  req.emit("data", JSON.stringify({ text: "hello", sendId }));
  req.emit("end");
  await posted;
  expect(res.statusCode).toBe(202);
  expect(JSON.parse(String(end.mock.calls[0][0]))).toMatchObject({ idle: !working });
  expect(broadcast.mock.calls.map(([frame]) => frame)).toEqual([
    { kind: "message", threadId: group.threadId, message: expect.objectContaining({ sendId }) },
    ...(working ? [] : [{ kind: "group.send.idle", threadId: group.threadId, sendId }]),
  ]);
  if (!working) expect(broadcast.mock.invocationCallOrder[1]).toBeLessThan(writeHead.mock.invocationCallOrder[0]);
});

describe("a tapped question card in a group", () => {
  const ask = () =>
    store.appendMessage(group.threadId, {
      role: "bot",
      kind: "options",
      from: { botId: ray.id, name: ray.name, color: ray.color },
      card: { title: "Question", subtitle: "Ship to prod?", options: ["Yes", "No"], askUser: true },
    });

  it("goes to the member that asked, not into another member's turn", async () => {
    store.patchGroup(group.id, { busyBotId: kai.id });
    const card = ask();
    const steer = vi.fn(async () => true);
    const startGroupTurn = vi.fn(() => ({ id: "m1" }));
    const routes = createGroupRoutes({
      store,
      groupIsWorking: (value: GroupRecord) => Boolean(value.busyBotId),
      instanceForBot: () => ({ adapter: { capabilities: { queueing: true }, steer } }),
      userName: () => "Edward",
      sendSequencer: new SendSequencer(),
      resolveReplyTarget: () => undefined,
      startGroupTurn,
    } as unknown as Parameters<typeof createGroupRoutes>[0]);
    const res = { writeHead: vi.fn(), end: vi.fn() };
    await routes.postMessage(Readable.from([JSON.stringify({ text: "Yes", cardId: card.id, answered: "Yes" })]) as unknown as IncomingMessage, res as unknown as ServerResponse, ["", group.id] as RegExpMatchArray);
    expect(res.writeHead.mock.calls[0][0]).toBe(202);
    expect(steer).not.toHaveBeenCalled();
    expect(startGroupTurn).toHaveBeenCalledWith(group.id, "Yes", undefined, undefined, ray.id, card.id, [], undefined, undefined, undefined, undefined, undefined);
  });

  it("runs the asking bot under a lead rule", async () => {
    store.patchGroup(group.id, { defaultResponder: { kind: "member", botId: kai.id } });
    const { start, ran } = groupTurn();
    expect(await ran(() => start(group.id, "Yes", undefined, undefined, ray.id))).toEqual([ray.id]);
    expect(store.messagesFor(group.threadId).at(-1)).toMatchObject({ role: "user", askedBy: ray.id });
  });
});

describe("a typed answer to an open question in a group", () => {
  const post = async (body: Record<string, unknown>) => {
    const startGroupTurn = vi.fn(() => ({ id: "m1" }));
    const routes = createGroupRoutes({
      store,
      groupIsWorking: (value: GroupRecord) => Boolean(value.busyBotId),
      instanceForBot: () => ({ adapter: { capabilities: { queueing: true }, steer: vi.fn(async () => true) } }),
      userName: () => "Edward",
      sendSequencer: new SendSequencer(),
      resolveReplyTarget: () => undefined,
      startGroupTurn,
    } as unknown as Parameters<typeof createGroupRoutes>[0]);
    const res = { writeHead: vi.fn(), end: vi.fn() };
    await routes.postMessage(Readable.from([JSON.stringify(body)]) as unknown as IncomingMessage, res as unknown as ServerResponse, ["", group.id] as RegExpMatchArray);
    expect(res.writeHead.mock.calls[0][0]).toBe(202);
    return startGroupTurn;
  };

  it("goes to the member that asked, and stays a chat line", async () => {
    store.patchGroup(group.id, { defaultResponder: { kind: "member", botId: kai.id } });
    store.appendMessage(group.threadId, {
      role: "bot",
      kind: "options",
      from: { botId: ray.id, name: ray.name, color: ray.color },
      card: { title: "Question", subtitle: "Which color?", options: [], askUser: true },
    });
    expect(await post({ text: "blue" })).toHaveBeenCalledWith(group.id, "blue", undefined, undefined, ray.id, undefined, [], undefined, undefined, undefined, undefined, undefined);
  });

  it("keeps the room's rule when no question is open", async () => {
    expect(await post({ text: "blue" })).toHaveBeenCalledWith(group.id, "blue", undefined, undefined, undefined, undefined, [], undefined, undefined, undefined, undefined, undefined);
  });

  it("passes a held line's waited mark to the turn it starts", async () => {
    expect(await post({ text: "blue", waited: true })).toHaveBeenCalledWith(group.id, "blue", undefined, undefined, undefined, undefined, [], undefined, true, undefined, undefined, undefined);
  });
});

describe("trashing a bot that is answering in a room", () => {
  it("stops its room turn while the room still names it", () => {
    store.patchGroup(group.id, { busyBotId: kai.id });
    const order: string[] = [];
    const turnEpochByBot = new Map<string, number>();
    const stopMember = vi.fn(async () => { order.push("stop"); turnEpochByBot.set(kai.id, 1); });
    class BotTrash {
      trash(botId: string) {
        order.push("trash");
        store.deleteBot(botId);
        turnEpochByBot.delete(botId);
        return { botId };
      }
    }
    const ServerBotTrash = load("ServerBotTrash", { BotTrash, store, groupRoutes: { stopMember }, stopBotWork: async () => {}, turnEpochByBot, currentTurnEpoch: (id: string) => turnEpochByBot.get(id) ?? 0 });
    new ServerBotTrash().trash(kai.id);
    expect(stopMember).toHaveBeenCalledWith(group.threadId, kai.id);
    expect(order).toEqual(["stop", "trash"]);
    expect(turnEpochByBot.get(kai.id)).toBe(1);
    expect(store.group(group.id)?.busyBotId).toBeNull();
  });
});

describe("a room whose only bot was deleted", () => {
  it("takes a new bot and lets the dead id go", () => {
    const solo = store.createGroup("Solo", [kai.id]);
    store.deleteBot(kai.id);
    const checked = load("checkedMemberIds", { store });
    expect(store.group(solo.id)?.memberIds).toEqual([kai.id]);
    expect(checked([kai.id, ray.id], [kai.id])).toEqual({ ok: true, memberIds: [ray.id] });
    expect(checked([kai.id], [kai.id])).toEqual({ ok: false, error: `unknown channel member: ${kai.id}` });
    expect(checked([ray.id, "missing-bot"], [kai.id])).toEqual({ ok: false, error: "unknown channel member: missing-bot" });
    expect(checked([kai.id, ray.id])).toEqual({ ok: false, error: `unknown channel member: ${kai.id}` });
  });
});

describe("a room turn cut off mid-line", () => {
  const packet = (botId: string, messageId: string) =>
    seedTaskResumePacket({ botId, threadId: group.threadId, text: "plan this", messageId, now: 1, turnsAtWrite: 0 });

  it("stamps the member that was speaking, not the line's first responder", () => {
    const flush = load("flushInterruptedTask", {
      store,
      taskPacketForWrite: (threadId: string) => packet(kai.id, "u1") && { ...packet(kai.id, "u1"), threadId },
      packetAfterInterruption,
      seedFromLastUser: () => null,
      persistTaskPacket: (next: unknown) => next,
    });
    expect(flush(group.threadId, ray.id, "stop")).toMatchObject({ botId: ray.id, flushReason: "stop" });
    expect(flush(kai.threadId, ray.id, "stop")).toMatchObject({ botId: kai.id });
  });

  const owed = (askedBy?: string) => {
    store.patchGroup(group.id, { defaultResponder: { kind: "everyone" } });
    const line = store.appendMessage(group.threadId, { role: "user", kind: "text", text: "plan this", ...(askedBy ? { askedBy } : {}) });
    const queueRoomParticipation = vi.fn();
    const queue = load("queueOwedRoomTurns", { store, owedRoomResponders, roomRepliers, groupResponders, queueRoomParticipation });
    return { line, queueRoomParticipation, run: () => queue(group.id, group.threadId, ray.id, line.id) };
  };

  it("queues the members a restart left owing an answer", () => {
    const { line, queueRoomParticipation, run } = owed();
    reply(kai, "Kai's plan");
    reply(ray, "Ray's half");
    run();
    expect(queueRoomParticipation.mock.calls).toEqual([[zed.id, group.threadId, { groupId: group.id, hop: 0, instructionId: line.id, spoken: new Set([kai.id, ray.id]), ready: expect.any(Function) }]]);
  });

  it("drops a queued member that an earlier recovered one brought in", async () => {
    const { queueRoomParticipation, run } = owed();
    reply(ray, "Ray's half");
    run();
    const ready = Object.fromEntries(queueRoomParticipation.mock.calls.map((call) => [call[0], call[2].ready]));
    reply(kai, "Kai's plan, over to Zed");
    expect(await ready[zed.id]()).toBe(true);
    reply(zed, "Zed's plan");
    expect(await ready[zed.id]()).toBe(false);
  });

  it("skips a member the resumed one brought in itself", () => {
    const { queueRoomParticipation, run } = owed();
    reply(kai, "Kai's plan");
    reply(ray, "Ray's plan, over to Zed");
    reply(zed, "Zed's plan");
    run();
    expect(queueRoomParticipation).not.toHaveBeenCalled();
  });

  it("owes nobody else a card answer, even in an everyone room", () => {
    const { queueRoomParticipation, run } = owed(ray.id);
    reply(ray, "Ray's half");
    run();
    expect(queueRoomParticipation).not.toHaveBeenCalled();
  });

  it("queues them once the resumed turn ends, and not after a Stop or a stall", async () => {
    const queueOwedRoomTurns = vi.fn();
    const groupTaskResumes = new Map();
    const operation = { cancelled: false };
    let ran = true;
    const taskResumes = load("taskResumes", {
      TaskResumeScheduler, groupTaskResumes, store, queueOwedRoomTurns,
      botHasActiveTurn: () => false, hasQueuedSendBefore: () => false, resumePaneWakes: () => {}, rootForStart: () => null,
      runGroupMemberTurn: async () => ran, isBusyRejection: () => false, broadcast: () => {}, drainQueuedSends: () => {},
    });
    const resume = async () => {
      groupTaskResumes.set(`${ray.id}\0${group.threadId}`, { groupId: group.id, operation, prompt: "resume", ready: true, release: () => {}, owedLine: "line-1" });
      await taskResumes.request(ray.id, group.threadId, 0);
    };
    await resume();
    expect(queueOwedRoomTurns.mock.calls).toEqual([[group.id, group.threadId, ray.id, "line-1"]]);
    operation.cancelled = true;
    await resume();
    [operation.cancelled, ran] = [false, false];
    await resume();
    expect(queueOwedRoomTurns).toHaveBeenCalledTimes(1);
  });

  it("leaves the rest alone when Continue follows a Stop", async () => {
    const startGroupCardContinuation = vi.fn();
    const record = { flushReason: "crash", instructionId: "line-1" };
    const deps = {
      store: { bot: () => ({ id: ray.id }), conversationForBot: () => ({ group }) },
      json: (_res: unknown, status: number) => status, cancelUsageWait: () => {}, taskPacketForWrite: () => record, isRecoveryFlushReason: () => true,
      isCompletedTaskRecord: () => false, startGroupCardContinuation, TASK_RESUME_PROMPT: "resume",
      taskResumes: { request: async () => ({ pending: true }) }, queueMark: () => 0, drainQueuedSends: () => {},
    };
    const resumeTask = new Function(...Object.keys(deps), `${resumeTaskCode}\nreturn resumeTask;`)(...Object.values(deps));
    expect(await resumeTask({}, ["", ray.id, group.threadId])).toBe(202);
    record.flushReason = "stop";
    await resumeTask({}, ["", ray.id, group.threadId]);
    expect(startGroupCardContinuation.mock.calls.map((call) => call[4])).toEqual(["line-1", undefined]);
  });
});
