import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import { _resetCommsRoots, callerSnapshot } from "./comms-root.ts";
import { scanQuestion } from "../shared/open-question.ts";
import { replayUnits } from "./context-compaction.ts";
import { _resetPeerUserReplies, drainPeerUserReplies, peerUserRuntime, persistPeerUserReply, settlePeerUserReplies } from "./peer-user-reply.ts";
import type { ProviderInstance, RuntimeEvent } from "./contracts.ts";
import { createGroupRoutes } from "./group-routes.ts";
import { steerRoomSend } from "./room-steer.ts";
import { SendSequencer } from "./send-idempotency.ts";
import type { BotRecord, GroupRecord, Message } from "./store.ts";
import { turnRegistry } from "./turn-registry.ts";

const bot = (id: string, name: string, busy: boolean) => ({ id, name, busy, threadId: `t-${id}` }) as BotRecord;

function setup(opts: { queueing?: boolean; steered?: boolean; tells?: boolean; settles?: boolean; leaves?: boolean; path?: Message[]; twin?: boolean } = {}) {
  const bots = [bot("scout", "Scout", true), bot("pixel", "Pixel", false), ...(opts.twin ? [bot("twin", "Scout", false)] : [])];
  let group = { id: "g", threadId: "room-t", memberIds: bots.map((each) => each.id), busyBotId: "scout", defaultResponder: { kind: "everyone" } } as GroupRecord;
  const rows: Message[] = [];
  const steer = vi.fn(async (_slot: string, _text: string, consumed?: (taken: boolean) => void) => {
    if (opts.tells !== undefined) consumed?.(opts.tells);
    if (opts.settles) group = { ...group, busyBotId: null };
    if (opts.leaves) group = { ...group, threadId: "room-next" };
    return opts.steered ?? true;
  });
  const deps = {
    store: {
      bot: (id: string) => bots.find((candidate) => candidate.id === id) ?? null,
      group: () => group,
      appendMessage: (_threadId: string, row: Omit<Message, "id" | "at">) => {
        const saved = { ...row, id: `m${rows.length}`, at: 1 } as Message;
        rows.push(saved);
        return saved;
      },
      patchMessage: () => null,
      groupTaskByThread: () => undefined,
      activePath: () => opts.path ?? [],
    },
    instanceForBot: () => ({ adapter: { capabilities: { queueing: opts.queueing ?? true }, steer } }) as unknown as ProviderInstance,
    userName: () => "Edward",
  };
  return { deps, group, rows, steer };
}

describe("steerRoomSend", () => {
  afterEach(_resetPeerUserReplies);

  it("owes the member's answer in the group when a peer started the turn and neither bot spoke", async () => {
    const { deps, group } = setup({ tells: true });
    const slot = "room-reply-scout";
    const reply = vi.fn(async () => {});
    const work = vi.fn(async () => {});
    const store = { ...deps.store, taskByThread: () => undefined, activePath: () => [row!] };
    const run = { slot, bot: { id: "scout" } };
    const runEvent = { threadId: slot, turnId: "r1", provider: "fake", eventId: "start", createdAt: new Date().toISOString() };
    peerUserRuntime({ ...runEvent, type: "turn.started" });
    const row = await steerRoomSend({ ...deps, replies: { active: () => [run] } }, group, "And the duet?");
    expect(row?.takenBy).toBe("scout");
    peerUserRuntime({ ...runEvent, type: "turn.completed", ok: true });
    settlePeerUserReplies(slot, "r1");
    group.busyBotId = null;
    drainPeerUserReplies(store, work, () => false, null, reply);
    expect(work).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledExactlyOnceWith("scout", expect.stringContaining("And the duet?"), expect.objectContaining({
      threadId: group.threadId, groupId: group.id, excludeMessageIds: [row!.id],
    }));
  });

  it.each([true, false])("keeps an answer addressed only to another member separate, side speaker %s", async side => {
    const { deps, group, rows } = setup({ tells: true });
    const slot = side ? "room-reply-scout" : group.threadId;
    const replies = { active: () => side ? [{ slot, bot: { id: "scout" } }] : [] };
    const store = { ...deps.store, taskByThread: () => undefined, activePath: () => rows };
    const reply = vi.fn(async () => {});
    const row = await steerRoomSend({ ...deps, replies }, group, "And the duet?");
    const item: RuntimeEvent = {
      type: "item.completed", threadId: slot, itemType: "assistant_text", text: "@Pixel, the cover is ready.",
      eventId: "reply", provider: "fake", createdAt: new Date().toISOString(),
    };
    persistPeerUserReply(store, item);
    settlePeerUserReplies(slot);
    group.busyBotId = null;
    drainPeerUserReplies(store, vi.fn(), () => false, null, reply);
    expect(reply).toHaveBeenCalledExactlyOnceWith("scout", expect.any(String), expect.objectContaining({ excludeMessageIds: [row!.id] }));
  });

  it.each([true, false])("answers a line once in a group and takes new orders into that answer, side speaker %s", async side => {
    const { deps, group, rows } = setup({ tells: true });
    const slot = side ? "room-reply-scout" : group.threadId;
    const replies = { active: () => side ? [{ slot, bot: { id: "scout" } }] : [] };
    const store = { ...deps.store, taskByThread: () => undefined, activePath: () => rows };
    const reply = vi.fn(async () => {});
    const send = (text: string) => steerRoomSend({ ...deps, replies }, group, text);
    await send("Which take?");
    settlePeerUserReplies(slot);
    drainPeerUserReplies(store, vi.fn(), () => false, null, reply);
    expect(await send("???")).toMatchObject({ text: "???" });
    const orders = ["Was the bass louder too?", "@Scout Can you verify the fix visually?", "Update the settings page."];
    for (const text of orders) expect(await send(text)).toMatchObject({ text, steered: true });
    settlePeerUserReplies(slot);
    drainPeerUserReplies(store, vi.fn(), () => false, null, reply);
    expect(reply).toHaveBeenCalledTimes(2);
    expect(reply).toHaveBeenLastCalledWith("scout", expect.not.stringContaining("Which take?"), expect.anything());
    for (const text of orders) expect(reply).toHaveBeenLastCalledWith("scout", expect.stringContaining(text), expect.anything());
  });

  it("steers a plain line into the busy member's turn and records it as sent mid-turn", async () => {
    const { deps, group, rows, steer } = setup();
    const row = await steerRoomSend(deps, group, "also the tests", undefined, "send-1");
    expect(steer).toHaveBeenCalledWith("room-t", "also the tests", expect.any(Function), { fromUser: true, approval: "ask" });
    expect(row).toMatchObject({ role: "user", text: "also the tests", sendId: "send-1", steered: true, takenBy: "scout" });
    expect(rows).toHaveLength(1);
  });

  it("marks a tapped choice steered into the asker's turn with its card", async () => {
    const { deps, group, steer } = setup();
    const row = await steerRoomSend(deps, group, "Sure", undefined, "send-2", "ask", undefined, 5_000);
    expect(steer).toHaveBeenCalledWith("room-t", "Sure", expect.any(Function), { fromUser: true, approval: "ask" });
    expect(row).toMatchObject({ text: "Sure", steered: true, answersCard: "ask", actedAt: 5_000 });
  });

  it("keeps a held line's waited mark on the row it steers", async () => {
    const { deps, group } = setup();
    expect(await steerRoomSend(deps, group, "later", undefined, "send-3", undefined, undefined, 5_000, true)).toMatchObject({ steered: true, actedAt: 5_000, waited: true });
  });

  it("keeps a line's send order on the row it steers", async () => {
    const { deps, group } = setup();
    expect(await steerRoomSend(deps, group, "next", undefined, "send-4", undefined, undefined, 5_000, undefined, 2)).toMatchObject({ steered: true, actedAt: 5_000, sendSeq: 2 });
  });

  it("leaves the line to the room's next turn when it can't steer", async () => {
    for (const opts of [{ queueing: false }, { steered: false }]) {
      const { deps, group, rows } = setup(opts);
      expect(await steerRoomSend(deps, group, "later")).toBeNull();
      expect(rows).toEqual([]);
    }
  });

  it("keeps the room's routing for a line to another bot or everyone", async () => {
    for (const text of ["@Pixel take a look", "@Scout @Pixel both", "@everyone stop"]) {
      const { deps, group, steer } = setup();
      expect(await steerRoomSend(deps, group, text)).toBeNull();
      expect(steer).not.toHaveBeenCalled();
    }
  });

  it("steers a reply to the busy member, and leaves a reply to another member to its own turn", async () => {
    const line = (botId: string) => ({ id: `r-${botId}`, role: "bot", kind: "text", text: "earlier", from: { botId, name: botId, color: "" } }) as Message;
    const busy = setup();
    expect(await steerRoomSend(busy.deps, busy.group, "why?", line("scout"))).toMatchObject({ steered: true, replyToId: "r-scout" });
    const other = setup();
    expect(await steerRoomSend(other.deps, other.group, "why?", line("pixel"))).toBeNull();
    expect(other.steer).not.toHaveBeenCalled();
  });

  it("never steers a reply to an archived member or a teammate's bot into the busy member", async () => {
    const archived = setup();
    (archived.deps.store.bot("pixel") as BotRecord).hidden = true;
    const toArchived = { id: "r-pixel", role: "bot", kind: "text", text: "earlier", from: { botId: "pixel", name: "Pixel", color: "" } } as Message;
    expect(await steerRoomSend(archived.deps, archived.group, "why?", toArchived)).toBeNull();
    expect(archived.steer).not.toHaveBeenCalled();
    const team = setup();
    const toTeammate = { id: "r-tb", role: "bot", kind: "text", text: "earlier", from: { botId: "tb-1", name: "Bolt", color: "" }, author: { kind: "bot", id: "tb-1", name: "Bolt", owner: "p-mina" } } as Message;
    expect(await steerRoomSend(team.deps, team.group, "why?", toTeammate)).toBeNull();
    expect(team.steer).not.toHaveBeenCalled();
  });

  it("leaves a line picked for the busy member's namesake to that member's turn", async () => {
    const { deps, group, steer } = setup({ twin: true });
    expect(await steerRoomSend(deps, group, "@Scout look", undefined, "send-5", undefined, undefined, undefined, undefined, undefined, undefined, ["twin"])).toBeNull();
    expect(steer).not.toHaveBeenCalled();
  });

  it("keeps the pick on the row it steers", async () => {
    const { deps, group } = setup({ twin: true });
    expect(await steerRoomSend(deps, group, "@Scout look", undefined, "send-6", undefined, undefined, undefined, undefined, undefined, undefined, ["scout"])).toMatchObject({ steered: true, mentionIds: ["scout"] });
  });

  it.each([true, undefined])("records a line the member took as its turn ended, told: %s", async (tells) => {
    const { deps, group, rows } = setup({ settles: true, tells });
    expect(await steerRoomSend(deps, group, "just in time", undefined, "send-7")).toMatchObject({ steered: true, sendId: "send-7" });
    expect(rows).toHaveLength(1);
  });

  it("leaves a line the member dropped to the room's next turn", async () => {
    for (const settles of [true, false]) {
      const { deps, group, rows } = setup({ settles, tells: false });
      expect(await steerRoomSend(deps, group, "too late")).toBeNull();
      expect(rows).toEqual([]);
    }
  });

  it("refuses to record a steer in a task the room left", async () => {
    const { deps, group, rows } = setup({ leaves: true });
    await expect(steerRoomSend(deps, group, "too late")).rejects.toMatchObject({ status: 409 });
    expect(rows).toEqual([]);
  });
});

const card = (botId: string) => ({ id: `c-${botId}`, at: 1, role: "bot", kind: "options", from: { botId, name: botId, color: "" },
  card: { title: "Q", subtitle: "Publish it?", options: ["Yes", "No"], askUser: true, staysOpen: true } }) as Message;

describe("typed answer in a busy room", () => {
  it("steers the asker's turn with the close reminder", async () => {
    const { deps, group, steer } = setup({ path: [card("scout")] });
    expect(await steerRoomSend(deps, group, "Publish it tomorrow morning.")).toMatchObject({ steered: true });
    const [, prompt] = steer.mock.calls[0] as unknown as [string, string];
    expect(prompt).toContain('"Publish it?"');
    expect(prompt).toContain("ask_user close:true");
    expect(prompt.endsWith("Publish it tomorrow morning.")).toBe(true);
  });

  it("leaves a line to another member's open card for that member, and a mention still steers", async () => {
    const other = setup({ path: [card("pixel")] });
    expect(await steerRoomSend(other.deps, other.group, "Publish it tomorrow morning.")).toBeNull();
    expect(other.steer).not.toHaveBeenCalled();
    const mention = setup({ path: [card("pixel")] });
    expect(await steerRoomSend(mention.deps, mention.group, "@Scout also the tests")).toMatchObject({ steered: true });
  });

  it("starts the asker's turn from the route when another member is working", async () => {
    const { deps, group, steer } = setup({ path: [card("pixel")] });
    const room = { ...group, dm: true };
    const startGroupTurn = vi.fn();
    const routes = createGroupRoutes({
      ...deps,
      store: { ...deps.store, group: () => room, messagesFor: () => [card("pixel")], loaded: () => true },
      sendSequencer: new SendSequencer(),
      resolveReplyTarget: () => undefined,
      startGroupTurn,
      groupIsWorking: () => true,
    } as unknown as Parameters<typeof createGroupRoutes>[0]);
    const res = { writeHead: vi.fn(), end: vi.fn() };
    const body = JSON.stringify({ text: "Publish it tomorrow morning.", sendId: "send-0123456789abcdef" });
    await routes.postMessage(Readable.from([body]) as unknown as IncomingMessage, res as unknown as ServerResponse, ["", room.id] as RegExpMatchArray);
    expect(steer).not.toHaveBeenCalled();
    expect(startGroupTurn).toHaveBeenCalledWith(room.id, "Publish it tomorrow morning.", undefined, "send-0123456789abcdef", "pixel", undefined, undefined, undefined, undefined, undefined, undefined, undefined);
  });
});

describe("room send route", () => {
  it.each([false, true])("keeps a bot's line separate from a person's (bot caller %s)", async caller => {
    const { deps, group, steer } = setup();
    const room = { ...group, dm: true };
    const routes = createGroupRoutes({
      ...deps, botCaller: () => caller,
      store: { ...deps.store, group: () => room, messagesFor: () => [], loaded: () => true },
      instanceForBot: () => ({ adapter: { provider: "codex", capabilities: { queueing: true }, steer } }),
      sendSequencer: new SendSequencer(), resolveReplyTarget: () => undefined, groupIsWorking: () => true,
    } as unknown as Parameters<typeof createGroupRoutes>[0]);
    const res = { writeHead: vi.fn(), end: vi.fn() };
    const body = JSON.stringify({ text: "also the tests", sendId: "send-0123456789abcdef" });
    await routes.postMessage(Readable.from([body]) as unknown as IncomingMessage, res as unknown as ServerResponse, ["", group.id] as RegExpMatchArray);
    expect(steer).toHaveBeenCalledWith("room-t", "also the tests", expect.any(Function), { fromUser: !caller, approval: "ask" });
  });

  it("sends a line picked for the busy member's namesake to that member", async () => {
    const { deps, group, steer } = setup({ twin: true });
    const room = { ...group, dm: true };
    const startGroupTurn = vi.fn();
    const routes = createGroupRoutes({
      ...deps,
      store: { ...deps.store, group: () => room, messagesFor: () => [], loaded: () => true },
      sendSequencer: new SendSequencer(),
      resolveReplyTarget: () => undefined,
      startGroupTurn,
      groupIsWorking: () => true,
    } as unknown as Parameters<typeof createGroupRoutes>[0]);
    const res = { writeHead: vi.fn(), end: vi.fn() };
    const body = JSON.stringify({ text: "@Scout look", sendId: "send-0123456789abcdef", mentionIds: ["twin"] });
    await routes.postMessage(Readable.from([body]) as unknown as IncomingMessage, res as unknown as ServerResponse, ["", room.id] as RegExpMatchArray);
    expect(steer).not.toHaveBeenCalled();
    expect(startGroupTurn).toHaveBeenCalledWith(room.id, "@Scout look", undefined, "send-0123456789abcdef", undefined, undefined, undefined, undefined, undefined, undefined, undefined, ["twin"]);
  });

  it("hands the line back when a Stop lands during the steer", async () => {
    const { deps, group } = setup();
    const room = { ...group, dm: true };
    const startGroupTurn = vi.fn();
    const routes = createGroupRoutes({
      ...deps,
      store: { ...deps.store, group: () => room, messagesFor: () => [], loaded: () => true },
      instanceForBot: () => ({ adapter: { capabilities: { queueing: true }, steer: async () => {
        room.busyBotId = null;
        await routes.interrupt(Readable.from([]) as unknown as IncomingMessage, { writeHead: vi.fn(), end: vi.fn() } as unknown as ServerResponse, ["", room.id] as RegExpMatchArray);
        return false;
      } } }),
      sendSequencer: new SendSequencer(),
      resolveReplyTarget: () => undefined,
      startGroupTurn,
      cancelGroupTurnOperations: vi.fn(),
      taskResumes: { forgetThread: vi.fn() },
      closeOpenApprovals: vi.fn(),
    } as unknown as Parameters<typeof createGroupRoutes>[0]);
    const res = { writeHead: vi.fn(), end: vi.fn() };
    const body = JSON.stringify({ text: "also the tests", sendId: "send-0123456789abcdef" });
    await routes.postMessage(Readable.from([body]) as unknown as IncomingMessage, res as unknown as ServerResponse, ["", room.id] as RegExpMatchArray);
    expect(startGroupTurn).not.toHaveBeenCalled();
    expect(JSON.parse(res.end.mock.calls[0][0])).toMatchObject({ cancelled: true });
  });
});

describe("a line sent as the working bot's turn ends", () => {
  type Read = (read: boolean) => void;

  /** A group with Scout at work; `engine` answers each line it is handed. */
  function busyRoom(engine: (room: GroupRecord, read: Read) => boolean) {
    const cancel = vi.fn();
    const flush = vi.fn();
    const interrupt = vi.fn(async () => {});
    const bots = [bot("scout", "Scout", true), bot("pixel", "Pixel", false)];
    const tasks = [{ threadId: "room-t" }, { threadId: "room-2" }];
    const room = { id: "g", threadId: "room-t", tasks, memberIds: bots.map((each) => each.id), busyBotId: "scout", defaultResponder: { kind: "everyone" } } as unknown as GroupRecord;
    const threads: Record<string, Message[]> = { "room-t": [], "room-2": [] };
    const append = (threadId: string, row: Omit<Message, "id" | "at">) => {
      const saved = { ...row, id: `m${threads[threadId]!.length}`, at: 1 } as Message;
      threads[threadId]!.push(saved);
      return saved;
    };
    /** Every time a bot is handed the person's words. */
    const handed: string[] = [];
    const row = (threadId: string, id: string) => threads[threadId]!.find((line) => line.id === id);
    let read: Read | undefined;
    const routes = createGroupRoutes({
      store: {
        bot: (id: string) => bots.find((candidate) => candidate.id === id) ?? null,
        group: () => room,
        groupByThread: () => room,
        groupTaskByThread: (_id: string, threadId: string) => tasks.find((task) => task.threadId === threadId),
        appendMessage: append,
        row,
        patchRow: (threadId: string, id: string, patch: Partial<Message>) => Object.assign(row(threadId, id)!, patch),
        activePath: (threadId: string) => threads[threadId],
        messagesFor: (threadId: string) => threads[threadId],
        loaded: () => true,
      },
      instanceForBot: () => ({ adapter: { capabilities: { queueing: true, steerConsumed: true }, interruptTurn: interrupt, steer: async (_slot: string, text: string, consumed: Read) => {
        handed.push(`running turn: ${text}`);
        read = consumed;
        return engine(room, consumed);
      } } }) as unknown as ProviderInstance,
      userName: () => "Person",
      sendSequencer: new SendSequencer(),
      resolveReplyTarget: () => undefined,
      startGroupTurn: (_group: string, text: string, _reply?: Message, sendId?: string) => {
        handed.push(`new turn: ${text}`);
        return append(room.threadId, { role: "user", kind: "text", text, sendId });
      },
      cancelGroupTurnOperations: cancel, taskResumes: { forgetThread: vi.fn() },
      startUnreadLine: (_group: string, threadId: string, botId: string, line: Message) => handed.push(`${botId}'s own turn in ${threadId}: ${line.text}`),
      groupIsWorking: () => Boolean(room.busyBotId),
      broadcast: vi.fn(), closeOpenApprovals: vi.fn(), bumpTurnEpoch: () => 1, markThreadInterrupted: vi.fn(), flushInterruptedTask: flush, releaseInterruptedBot: vi.fn(),
    } as unknown as Parameters<typeof createGroupRoutes>[0]);
    const post = async (questionId?: string) => {
      const res = { writeHead: vi.fn(), end: vi.fn() };
      const body = JSON.stringify({ questionId, text: "also the tests", threadId: "room-t", sendId: "send-0123456789abcdef" });
      try {
        await routes.postMessage(Readable.from([body]) as unknown as IncomingMessage, res as unknown as ServerResponse, ["", room.id] as RegExpMatchArray);
      } catch (error) {
        return { status: (error as { status?: number }).status ?? 500, error: (error as Error).message };
      }
      const { message } = JSON.parse(String(res.end.mock.calls[0]![0]));
      return { status: Number(res.writeHead.mock.calls[0]![0]), row: message?.id, takenBy: message?.takenBy };
    };
    return { room, routes, cancel, flush, interrupt, handed, post, rows: () => threads["room-t"]!, read: (taken: boolean) => read?.(taken) };
  }

  it.each(["cancel", "flush"] as const)("interrupts the room before reporting a failed cancellation (%s)", async step => {
    const app = busyRoom(() => true);
    app[step].mockImplementationOnce(() => { throw new Error("disk full"); });
    await expect(app.routes.stopGroup(app.room)).rejects.toThrow("disk full");
    expect(app.interrupt).toHaveBeenCalledOnce();
  });

  it.each([
    ["the turn ended", (room: GroupRecord) => { room.busyBotId = null; }],
    ["another task was opened", (room: GroupRecord) => { room.busyBotId = null; room.threadId = "room-2"; }],
  ])("stays in the group once and reaches the bot once, Retry included, when %s before the engine's yes was back", async (_when, change) => {
    const app = busyRoom((room, read) => { read(true); change(room); return true; });
    const first = await app.post();
    const retry = await app.post();
    expect({ first, retry, handed: app.handed, rows: app.rows().length }).toEqual({
      first: { status: 202, row: "m0" }, retry: { status: 202, row: "m0" }, handed: ["running turn: also the tests"], rows: 1,
    });
  });

  it("gives the owner's request only to the turn that read the line", async () => {
    const began = (turnId: string) => {
      turnRegistry.prepare({ botId: "scout", threadId: "room-t", owner: "room", depth: 0, rootId: null });
      turnRegistry.started(turnId, "room-t");
    };
    const root = () => callerSnapshot("scout", "room-t")?.rootId ?? null;
    const steered = async (reports: boolean) => {
      let read = (_taken: boolean) => {};
      const { deps, group } = setup();
      const steer = async (_slot: string, _text: string, consumed: typeof read) => { read = consumed; return true; };
      deps.instanceForBot = () => ({ adapter: { capabilities: { queueing: true, steerConsumed: reports }, steer } }) as unknown as ProviderInstance;
      await steerRoomSend(deps, group, "also ask Pixel", undefined, `send-${reports}`);
      return (taken: boolean) => read(taken);
    };
    try {
      began("guest-1");
      const unread = await steered(true);
      expect(root()).toBeNull();
      unread(false);
      expect(root()).toBeNull();
      const late = await steered(true);
      began("guest-2");
      late(true);
      expect(root()).toBeNull();
      (await steered(true))(true);
      expect(root()).toEqual(expect.any(String));
      // an engine that never reports counts the line as read once it took it
      began("guest-3");
      expect(root()).toBeNull();
      await steered(false);
      expect(root()).toEqual(expect.any(String));
    } finally {
      for (const turnId of ["guest-1", "guest-2", "guest-3"]) turnRegistry.settle(turnId);
      _resetCommsRoots();
    }
  });

  it("gets a turn of its own when the engine dropped it with the turn", async () => {
    const app = busyRoom((room, read) => { read(false); room.busyBotId = null; return true; });
    const statuses = [(await app.post()).status, (await app.post()).status];
    expect({ statuses, handed: app.handed, rows: app.rows().length }).toEqual({
      statuses: [202, 202], handed: ["running turn: also the tests", "new turn: also the tests"], rows: 1,
    });
  });

  it.each([true, false])("closes a question after Stop only for a read answer, read: %s", async (read) => {
    const app = busyRoom(() => true);
    const rows = app.rows();
    rows.push({ id: "ask", at: 1, role: "bot", kind: "options", from: { botId: "scout", name: "Scout", color: "blue" },
      card: { title: "Scout", askUser: true, subtitle: "What else?", staysOpen: true, options: ["also the tests"] } });
    expect((await app.post("ask")).status).toBe(202);
    await app.routes.stopGroup(app.room);
    app.read(read);
    expect(rows).toHaveLength(2);
    expect(Boolean(rows[1]!.stopped)).toBe(!read);
    expect(scanQuestion(rows)?.id).toBe(read ? undefined : "ask");
    expect(replayUnits(rows, new Set(), "Owner", rows, true).some((unit) => unit.id === rows[1]!.id)).toBe(read);
    expect(app.handed).toHaveLength(1);
  });

  it("keeps the line once without restarting when it comes back unread after room Stop", async () => {
    const app = busyRoom(() => true);
    expect((await app.post()).status).toBe(202);
    app.room.busyBotId = null;
    await app.routes.stopGroup(app.room);
    app.read(false);
    expect(app.handed).toEqual(["running turn: also the tests"]);
    expect(app.rows().map(row => row.text)).toEqual(["also the tests"]);
  });

  it("gets a turn of its bot when the engine drops it later, and none once it was read or stopped", async () => {
    const dropped = busyRoom(() => true);
    await dropped.post();
    dropped.read(false);
    expect(dropped.handed).toEqual(["running turn: also the tests", "scout's own turn in room-t: also the tests"]);
    const read = busyRoom(() => true);
    await read.post();
    read.read(true);
    expect(read.handed).toHaveLength(1);
    const stopped = busyRoom(() => true);
    await stopped.post();
    await stopped.routes.stopMember("room-t", "scout");
    stopped.read(false);
    expect(stopped.handed).toHaveLength(1);
  });
});
