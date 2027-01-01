import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";

import { prepareModelContext } from "./context-compaction.ts";
import { createGroupRoutes } from "./group-routes.ts";
import { closeRoomsDb, recentRoomEntries } from "./rooms/db.ts";
import { closeInvitesDb } from "./rooms/invites.ts";
import { shareGroup } from "./rooms/share.ts";
import { guestLinkRoute } from "./rooms/visitor-routes.ts";
import { addVisitor, mayRead, visitorJoins } from "./rooms/visitors.ts";
import { Store, type GroupRecord, type Message } from "./store.ts";

const defaults = () => ({ instanceId: "fake", model: "m" });
const HOST = "abcdefghijklmnop.wink.test";

afterEach(() => {
  closeInvitesDb();
  closeRoomsDb();
});

async function create(options: object) {
  const store = new Store(defaults);
  store.createBot({ name: "Other" });
  const bot = store.createBot({ name: "Nova" });
  const startGroupTurn = vi.fn();
  const routes = createGroupRoutes({
    store,
    startGroupTurn,
    checkedMemberIds: (memberIds: string[]) => ({ ok: true, memberIds }),
    checkedGroupResponder: (responder: unknown) => responder,
    publicGroupState: (group: GroupRecord) => group,
    groupWithThread: async (group: GroupRecord) => ({ ...group, messages: store.messagesFor(group.threadId) }),
    clientMessage: (message: Message) => message,
  } as unknown as Parameters<typeof createGroupRoutes>[0]);
  const setup = { bulletin: "", defaultResponder: { kind: "everyone" } };
  const start = async (status = 200) => {
    const req = Readable.from([JSON.stringify({ name: "Team", memberIds: [bot.id], setup, ...options })]) as unknown as IncomingMessage;
    const res = { writeHead: vi.fn(), end: vi.fn() };
    await routes.create(req, res as unknown as ServerResponse);
    expect(res.writeHead.mock.calls[0][0]).toBe(status);
    return JSON.parse(res.end.mock.calls[0][0]).group;
  };
  const group = await start(201);
  expect(group.messages).toEqual([]);
  const deps = { store, hostName: () => "Edward", relayHost: () => HOST, groupIsWorking: () => false };
  const { roomId } = shareGroup(deps, group.id);
  const link = async (host: string | null = HOST) => {
    const res = { writeHead: vi.fn(), end: vi.fn() };
    await guestLinkRoute(res as unknown as ServerResponse, "POST", `/api/rooms/${roomId}/guest-link`, { ...deps, relayHost: () => host, botCaller: false });
    const status = res.writeHead.mock.calls[0][0];
    expect(status).toBe(host ? 200 : 409);
    const body = JSON.parse(res.end.mock.calls[0][0]);
    expect(Boolean(body.url)).toBe(Boolean(host));
    expect(startGroupTurn).not.toHaveBeenCalled();
    return body.hello;
  };
  return { bot, store, roomId, threadId: group.threadId, link, start };
}

it("Start multiplayer opens with one saved invitation from the selected bot", async () => {
  const { bot, store, roomId, threadId, link } = await create({ friend: true, duo: false, locale: "en" });
  await link(null);
  expect(store.messagesFor(threadId)).toEqual([]);
  expect(recentRoomEntries(roomId, 10)).toEqual([]);

  const first = await link();
  const rows = store.messagesFor(threadId);
  expect(rows).toHaveLength(1);
  const [hello] = rows;
  expect(first).toEqual(hello);
  expect(hello).toMatchObject({ role: "bot", from: { botId: bot.id, name: bot.name } });
  expect(hello.text).toMatch(/friend/i);
  expect(hello.text).toMatch(/link/i);
  expect(hello.text).toMatch(/together/i);
  expect(hello.text).toMatch(/bot/i);
  const context = await prepareModelContext({ messages: store.activePath(threadId), contextWindow: 32_000, includeSpeakers: true, taskRecordText: "" });
  expect(context).toMatchObject({ status: "ready", transcript: [{ role: "assistant", text: expect.stringContaining(hello.text!) }] });
  await link();
  store.flushSaves();
  expect(new Store(defaults).messagesFor(threadId)).toMatchObject([{ id: hello.id, text: hello.text, from: hello.from }]);
  expect(recentRoomEntries(roomId, 10)).toMatchObject([{ id: hello.roomEntryId, author: { kind: "bot", id: bot.id, name: bot.name }, text: hello.text }]);
  const { visitor } = addVisitor(roomId, "Kim");
  expect(mayRead(visitor, recentRoomEntries(roomId, 1)[0])).toBe(false);
  addVisitor(roomId, "Lee");
  expect(visitorJoins(visitor)).toMatchObject([{ name: "Lee", afterId: null }]);
});

it("two windows open the same group and get the same Korean greeting", async () => {
  const { store, roomId, threadId, link, start } = await create({ friend: true, locale: "ko" });
  const [a, b] = await Promise.all([link(), link()]);
  expect(a.text).toContain("링크를 친구에게");
  expect(b.id).toBe(a.id);
  expect(await start()).toMatchObject({ threadId, messages: [a] });
  expect(store.messagesFor(threadId)).toHaveLength(1);
  expect(recentRoomEntries(roomId, 10)).toHaveLength(1);
});

it.each([["ordinary", {}], ["duo", { duo: true, locale: "en" }]] as const)("leaves a shared %s group empty", async (_name, options) => {
  const { store, threadId, roomId, link } = await create(options);
  await link();
  expect(store.messagesFor(threadId)).toEqual([]);
  expect(recentRoomEntries(roomId, 10)).toEqual([]);
});
