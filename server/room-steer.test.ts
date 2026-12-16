import { type IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";

import type { ProviderInstance } from "./contracts.ts";
import { createGroupRoutes } from "./group-routes.ts";
import { steerRoomSend } from "./room-steer.ts";
import { SendSequencer } from "./send-idempotency.ts";
import { Store, type BotRecord, type GroupRecord, type Message } from "./store.ts";

const bot = (id: string, name: string, busy: boolean) => ({ id, name, busy, threadId: `t-${id}` }) as BotRecord;

function setup(opts: { queueing?: boolean; steered?: boolean; settles?: boolean; path?: Message[]; twin?: boolean } = {}) {
  const bots = [bot("scout", "Scout", true), bot("pixel", "Pixel", false), ...(opts.twin ? [bot("twin", "Scout", false)] : [])];
  let group = { id: "g", threadId: "room-t", memberIds: bots.map((each) => each.id), busyBotId: "scout", defaultResponder: { kind: "everyone" } } as GroupRecord;
  const rows: Message[] = [];
  const steer = vi.fn(async () => {
    if (opts.settles) group = { ...group, busyBotId: null };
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
      activePath: () => opts.path ?? [],
    },
    instanceForBot: () => ({ adapter: { capabilities: { queueing: opts.queueing ?? true }, steer } }) as unknown as ProviderInstance,
    userName: () => "Edward",
  };
  return { deps, group, rows, steer };
}

describe("steerRoomSend", () => {
  it("steers a plain line into the busy member's turn and records it as sent mid-turn", async () => {
    const { deps, group, rows, steer } = setup();
    const row = await steerRoomSend(deps, group, "also the tests", undefined, "send-1");
    expect(steer).toHaveBeenCalledWith("room-t", "also the tests", undefined, { fromUser: true });
    expect(row).toMatchObject({ role: "user", text: "also the tests", sendId: "send-1", steered: true });
    expect(rows).toHaveLength(1);
  });

  it("marks a tapped choice steered into the asker's turn with its card", async () => {
    const { deps, group, steer } = setup();
    const row = await steerRoomSend(deps, group, "Sure", undefined, "send-2", "ask", [], 5_000);
    expect(steer).toHaveBeenCalledWith("room-t", "Sure", undefined, { fromUser: true });
    expect(row).toMatchObject({ text: "Sure", steered: true, answersCard: "ask", actedAt: 5_000 });
  });

  it("keeps a held line's waited mark on the row it steers", async () => {
    const { deps, group } = setup();
    expect(await steerRoomSend(deps, group, "later", undefined, "send-3", undefined, [], 5_000, true)).toMatchObject({ steered: true, actedAt: 5_000, waited: true });
  });

  it("keeps a line's send order on the row it steers", async () => {
    const { deps, group } = setup();
    expect(await steerRoomSend(deps, group, "next", undefined, "send-4", undefined, [], 5_000, undefined, 2)).toMatchObject({ steered: true, actedAt: 5_000, sendSeq: 2 });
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
    expect(await steerRoomSend(deps, group, "@Scout look", undefined, "send-5", undefined, [], undefined, undefined, undefined, undefined, ["twin"])).toBeNull();
    expect(steer).not.toHaveBeenCalled();
  });

  it("keeps the pick on the row it steers", async () => {
    const { deps, group } = setup({ twin: true });
    expect(await steerRoomSend(deps, group, "@Scout look", undefined, "send-6", undefined, [], undefined, undefined, undefined, undefined, ["scout"])).toMatchObject({ steered: true, mentionIds: ["scout"] });
  });

  it("refuses to record a steer the turn settled under", async () => {
    const { deps, group, rows } = setup({ settles: true });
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
    expect(startGroupTurn).toHaveBeenCalledWith(room.id, "Publish it tomorrow morning.", undefined, "send-0123456789abcdef", "pixel", undefined, [], undefined, undefined, undefined, undefined, undefined);
  });
});

describe("room send route", () => {
  it("delivers rapid questions once each to the same working speaker, including a retry", async () => {
    const { deps, steer } = setup();
    const store = new Store(() => ({ instanceId: "claude", model: "opus" }));
    const speaker = store.createBot({ name: "Scout" }, { seedMessages: false });
    const other = store.createBot({ name: "Pixel" }, { seedMessages: false });
    const room = store.createGroup("Launch", [speaker.id, other.id]);
    store.setActivity(speaker.id, "working", room.threadId);
    store.patchGroup(room.id, { busyBotId: speaker.id });
    const instanceForBot = vi.fn(deps.instanceForBot);
    const startGroupTurn = vi.fn();
    const delivery: Partial<Parameters<typeof createGroupRoutes>[0]> = {
      store, instanceForBot, userName: deps.userName,
      sendSequencer: new SendSequencer(),
      resolveReplyTarget: () => undefined,
      startGroupTurn,
      groupIsWorking: () => true,
    };
    // SAFETY: This loaded room exercises only message delivery and duplicate receipt lookup.
    const routes = createGroupRoutes(delivery as Parameters<typeof createGroupRoutes>[0]);
    const send = async (text: string, n: number) => {
      const body = JSON.stringify({ text, sendId: "room-questions-0000" + n });
      // SAFETY: Only the JSON body stream and group ID capture are read by this handler.
      const req = Readable.from([body]) as IncomingMessage;
      const res = new ServerResponse(req);
      await routes.postMessage(req, res, room.id.match(/(.+)/)!);
      expect(res.statusCode).toBe(202);
    };
    const questions = ["What port is in the config?", "Which branch is checked out?"];
    await Promise.all(questions.map(send));
    await send(questions[0]!, 0);
    const rows = store.activePath(room.threadId);
    expect(instanceForBot).toHaveBeenCalledTimes(2);
    expect(instanceForBot).toHaveBeenCalledWith(speaker, room.threadId);
    expect(steer.mock.calls).toEqual(questions.map(text => [room.threadId, text, undefined, { fromUser: true }]));
    expect(rows.map(row => row.text)).toEqual(questions);
    expect(rows.every(row => row.steered && !row.quick)).toBe(true);
    expect(startGroupTurn).not.toHaveBeenCalled();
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
    expect(startGroupTurn).toHaveBeenCalledWith(room.id, "@Scout look", undefined, "send-0123456789abcdef", undefined, undefined, [], undefined, undefined, undefined, undefined, ["twin"]);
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
