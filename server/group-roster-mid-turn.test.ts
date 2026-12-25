import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import ts from "typescript";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { autoVerdict } from "./auto-approve.ts";
import { createGroupRoutes } from "./group-routes.ts";
import { Store, type BotRecord, type GroupRecord } from "./store.ts";
import { deferred } from "./testing/fragile.ts";
import { TurnRegistry } from "./turn-registry.ts";
import { ownLineDeps } from "./testing/own-lines.ts";

const index = ts.createSourceFile("index.ts", readFileSync(join(import.meta.dirname, "index.ts"), "utf8").replace(/\r\n/g, "\n"), ts.ScriptTarget.Latest, true);

/** A top-level function of index.ts, built against `deps`. */
function load(name: string, deps: Record<string, unknown>) {
  deps = { ...ownLineDeps(deps), ...deps };
  const node = index.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === name);
  const code = ts.transpileModule(node!.getText(index), { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
  return new Function(...Object.keys(deps), `${code}\nreturn ${name};`)(...Object.values(deps));
}

let store: Store;
let kai: BotRecord;
let ray: BotRecord;
let zed: BotRecord;
let group: GroupRecord;
let interruptTurn: ReturnType<typeof vi.fn>;
let releaseInterruptedBot: ReturnType<typeof vi.fn>;

beforeEach(() => {
  store = new Store(() => ({ instanceId: "fake", model: "m" }));
  [kai, ray, zed] = [store.createBot(), store.createBot(), store.createBot()];
  group = store.createGroup("Launch", [kai.id, ray.id]);
  store.patchGroup(group.id, { busyBotId: kai.id });
  interruptTurn = vi.fn(async () => {});
  releaseInterruptedBot = vi.fn((botId: string) => {
    if (store.group(group.id)?.busyBotId === botId) store.patchGroup(group.id, { busyBotId: null });
  });
});

async function patch(body: object) {
  const routes = createGroupRoutes({
    store,
    groupIsWorking: (value: GroupRecord) => Boolean(value.busyBotId),
    publicGroupState: (value: GroupRecord) => value,
    checkedGroupResponder: (value: unknown) => value,
    checkedMemberIds: (value: string[]) => ({ ok: true, memberIds: value }),
    registry: { get: () => ({ adapter: { interruptTurn } }) },
    bumpTurnEpoch: () => 1,
    markThreadInterrupted: vi.fn(),
    flushInterruptedTask: vi.fn(),
    closeOpenApprovals: vi.fn(),
    releaseInterruptedBot,
  } as unknown as Parameters<typeof createGroupRoutes>[0]);
  const res = { writeHead: vi.fn(), end: vi.fn() };
  await routes.patch(Readable.from([JSON.stringify(body)]) as unknown as IncomingMessage, res as unknown as ServerResponse, ["", group.id] as RegExpMatchArray);
  return { status: res.writeHead.mock.calls[0][0] as number, body: JSON.parse(res.end.mock.calls[0][0]) };
}

describe("a group's roster while a member is answering", () => {
  it("adds a bot and leaves the running turn alone", async () => {
    expect((await patch({ memberIds: [kai.id, ray.id, zed.id] })).status).toBe(200);
    expect(store.group(group.id)).toMatchObject({ memberIds: [kai.id, ray.id, zed.id], busyBotId: kai.id });
    expect(interruptTurn).not.toHaveBeenCalled();
  });

  it("removes a bot that is not answering and leaves the running turn alone", async () => {
    expect((await patch({ memberIds: [kai.id] })).status).toBe(200);
    expect(store.group(group.id)).toMatchObject({ memberIds: [kai.id], busyBotId: kai.id });
    expect(interruptTurn).not.toHaveBeenCalled();
  });

  it("removes the answering bot from the roster saved now, so a bot another device just added stays", async () => {
    expect((await patch({ memberIds: [kai.id, ray.id, zed.id] })).status).toBe(200);
    expect((await patch({ removeMemberId: kai.id })).status).toBe(200);
    expect(interruptTurn).toHaveBeenCalledWith(group.threadId);
    expect(store.group(group.id)).toMatchObject({ memberIds: [ray.id, zed.id], busyBotId: null });
  });

  it("keeps a bot added while the departing bot's interrupt is pending", async () => {
    const stopping = deferred<void>();
    const stopped = deferred<void>();
    interruptTurn.mockImplementation(() => {
      stopping.resolve();
      return stopped.promise;
    });
    const removal = patch({ removeMemberId: kai.id });
    await Promise.race([stopping.promise, removal]);
    expect(interruptTurn).toHaveBeenCalledWith(group.threadId);
    const added = await patch({ memberIds: [kai.id, ray.id, zed.id] });
    stopped.resolve();
    expect(added.status).toBe(200);
    expect((await removal).status).toBe(200);
    expect(store.group(group.id)).toMatchObject({ memberIds: [ray.id, zed.id], busyBotId: null });
  });

  it("stops the answering bot's reply, then removes it", async () => {
    const rosterAtStop: string[][] = [];
    interruptTurn.mockImplementation(async () => { rosterAtStop.push([...store.group(group.id)!.memberIds]); });
    expect((await patch({ memberIds: [ray.id] })).status).toBe(200);
    expect(interruptTurn).toHaveBeenCalledWith(group.threadId);
    expect(rosterAtStop).toEqual([[kai.id, ray.id]]);
    expect(releaseInterruptedBot).toHaveBeenCalledWith(kai.id, group.threadId, false);
    expect(store.group(group.id)).toMatchObject({ memberIds: [ray.id], busyBotId: null });
  });

  it("still refuses a bulletin edit, in group words", async () => {
    const refused = await patch({ bulletin: "new rules" });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/group/);
    expect(refused.body.error).not.toMatch(/channel/);
  });

  it("skips a queued responder removed before its turn, and the rest still answer", async () => {
    store.patchGroup(group.id, { memberIds: [kai.id, ray.id, zed.id], busyBotId: null });
    const groupQueues = new Map<string, Promise<void>>();
    const runGroupMemberTurn = vi.fn(async (_group: string, _thread: string, botId: string) => {
      if (botId === kai.id) store.patchGroup(group.id, { memberIds: [kai.id, zed.id] });
      return true;
    });
    const start = load("startGroupTurn", {
      store,
      peopleOnlyRoom: () => false,
      roomSetupPending: () => false,
      rootForStart: () => null,
      noteTalked: vi.fn(),
      mentionedBots: () => [],
      groupResponders: () => [kai, ray, zed].map((bot) => store.bot(bot.id)),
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
    start(group.id, "everyone go");
    await groupQueues.get(group.id);
    expect(runGroupMemberTurn.mock.calls.map((call) => call[2])).toEqual([kai.id, zed.id]);
  });

  it("rechecks the roster after a member's turn setup, right before it claims the bot", () => {
    const node = index.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "runClaimedGroupMemberTurn")!;
    const body = node.getText(index);
    const claim = body.indexOf("store.patchGroup(group.id, { busyBotId: (member && store.group(group.id)?.busyBotId) || bot.id })");
    const recheck = body.indexOf("if (!roomTurnStillAssigned(groupId, threadId, bot.id)) return true;");
    expect(recheck).toBeGreaterThan(body.lastIndexOf("await ", claim));
    expect(recheck).toBeLessThan(claim);
  });
});

it("passes attendance to a peer only from the exact live group reply", async () => {
  const turnRegistry = new TurnRegistry();
  const threadId = group.threadId;
  turnRegistry.start("reply", { threadId, botId: kai.id, owner: "room", attended: true, depth: 0 }, "reply-slot");
  const startTurn = vi.fn(async (_id: string, _text: string, options: { unattended: boolean }) => options);
  const ask = load("askBotAndWait", {
    store, startTurn, peerTurnSource: new Map(), peerReplies: { start: vi.fn() },
    ownTurnReply: () => ({}), staleTurnEvent: vi.fn(), peerAttribution: vi.fn(),
    waitForPeerReply: async ({ start }: { start: () => Promise<void> }) => { await start(); return { replied: true }; },
    findDelegationReceipt: (turnId: string) => ({ source: { turnId } }),
    isUnattended: load("isUnattended", { turnRegistry }),
  });
  for (const taskId of ["other", "reply"]) {
    await ask(zed.id, "Check the desktop", 0, kai.id, { sender: kai, sourceThreadId: threadId, taskId, webhook: false });
    const unattended = startTurn.mock.calls.at(-1)![2].unattended;
    const verdict = autoVerdict({ autoApprove: true }, "mcp__computer__click", "Click", { scope: "local-computer", unattended });
    expect({ unattended, ...verdict }).toMatchObject(taskId === "reply"
      ? { unattended: false, source: "auto-mode", approve: "auto-approved mcp__computer__click" }
      : { unattended: true, source: "away-desktop-deny", approve: null });
  }
});

it("stops a bot that is still getting ready beside another, and never the other one for it", async () => {
  const finish = vi.fn();
  const beside = [{ id: "r1", slot: "room-reply-r1", bot: ray, finish }];
  const closeOpenApprovals = vi.fn();
  const routes = createGroupRoutes(Object.assign(JSON.parse("{}"), {
    store, registry: { get: () => ({ adapter: { interruptTurn } }) }, bumpTurnEpoch: () => 1, markThreadInterrupted: vi.fn(), flushInterruptedTask: vi.fn(),
    closeOpenApprovals, releaseInterruptedBot, replies: { in: () => beside, active: () => [] },
  }));
  await routes.stopMember(group.threadId, ray.id);
  expect(interruptTurn.mock.calls).toEqual([["room-reply-r1"]]);
  expect(finish).toHaveBeenCalledWith("cancelled");
  beside.length = 0;
  await routes.stopMember(group.threadId, ray.id);
  expect(interruptTurn).toHaveBeenCalledTimes(1);
  expect(store.group(group.id)!.busyBotId).toBe(kai.id);
  expect(closeOpenApprovals.mock.calls).toEqual([[group.threadId, undefined, ray.id], [group.threadId, undefined, ray.id]]);
});
