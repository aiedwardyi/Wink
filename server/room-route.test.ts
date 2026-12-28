import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { en, ko } from "../src/lib/i18n-catalog.ts";
import { HOST_LABELS } from "../shared/room-routing.ts";
import { composeMessage, fileAttachment } from "../src/lib/composer-attachments.ts";
import { ATTACHMENTS_DIR } from "./attachments.ts";
import { DATA_DIR } from "./config.ts";
import type { ProviderInstance } from "./contracts.ts";
import { groupResponders } from "./group-responders.ts";
import { createGroupRoutes } from "./group-routes.ts";
import { closeAsksDb, configureRoomAsks, type HostedGroup } from "./rooms/asks.ts";
import { addPerson, closeRoomsDb, createRoom } from "./rooms/db.ts";
import { closeInvitesDb, joinRoom, ownerRoomCode } from "./rooms/invites.ts";
import { createPeopleOnlyRoom, peopleOnlyRoom } from "./rooms/people-only.ts";
import { hostSend } from "./rooms/send.ts";
import { addTeamBot } from "./rooms/team-bots.ts";
import { SendSequencer } from "./send-idempotency.ts";
import { mentionedBots, roomResponders, Store, type BotRecord } from "./store.ts";
import { removeTestData } from "./testing/test-home.ts";
import { ownLineDeps } from "./testing/own-lines.ts";

const index = ts.createSourceFile("index.ts", readFileSync(join(import.meta.dirname, "index.ts"), "utf8").replace(/\r\n/g, "\n"), ts.ScriptTarget.Latest, true);

function load(name: string, deps: Record<string, unknown>) {
  deps = { ...ownLineDeps(deps), ...deps };
  const node = index.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === name);
  const code = ts.transpileModule(node!.getText(index), { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
  return new Function(...Object.keys(deps), `${code}\nreturn ${name};`)(...Object.values(deps));
}

let store: Store;
let group: HostedGroup;
let lead: BotRecord;
let sends = 0;

beforeEach(() => {
  closeRoomsDb();
  closeAsksDb();
  closeInvitesDb();
  removeTestData(DATA_DIR);
  store = new Store(() => ({ instanceId: "fake", model: "m" }));
  lead = store.patchBot(store.createBot().id, { name: "Lead" })!;
  const helper = store.patchBot(store.createBot().id, { name: "Helper" })!;
  group = store.createGroup("Team", [lead.id, helper.id], false, undefined, undefined, { roomId: createRoom("Team").id }) as HostedGroup;
  store.patchGroup(group.id, { defaultResponder: { kind: "member", botId: lead.id } });
  addPerson(group.hosted.roomId, "민지", ["Lead", "Helper"]);
  configureRoomAsks({ store, hostName: () => "Edward", instance: () => null, dispatch: vi.fn(), stopTurn: vi.fn(async () => {}), endSession: vi.fn(async () => {}) });
});
afterEach(() => {
  configureRoomAsks(null);
  closeAsksDb();
  closeInvitesDb();
  closeRoomsDb();
});

/** The host's Send through the room route, with a recording adapter on the lead. */
function room(busy: boolean) {
  if (busy) {
    store.patchBot(lead.id, { busy: true });
    store.patchGroup(group.id, { busyBotId: lead.id });
  }
  const steer = vi.fn(async () => true);
  const groupQueues = new Map<string, Promise<void>>();
  const runGroupMemberTurn = vi.fn(async (_group: string, _thread: string, _botId: string) => true);
  const startGroupTurn = vi.fn(load("startGroupTurn", {
    store,
    hostSend,
    peopleOnlyRoom,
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
    roomTurnStillAssigned: () => true,
  }));
  const routes = createGroupRoutes({
    store,
    instanceForBot: () => ({ adapter: { capabilities: { queueing: true }, steer } }) as unknown as ProviderInstance,
    sendSequencer: new SendSequencer(),
    resolveReplyTarget: (threadId: string, id: unknown) => store.messagesFor(threadId).find((message) => message.id === id),
    startGroupTurn,
    groupIsWorking: () => busy,
    broadcast: vi.fn(),
    userName: () => "Edward",
  } as unknown as Parameters<typeof createGroupRoutes>[0]);
  const send = async (text: string, mentionIds?: string[], status = 202, replyToId?: string, mentionAt?: number[], retryOf?: string) => {
    const res = { writeHead: vi.fn(), end: vi.fn() };
    await routes.postMessage(Readable.from([JSON.stringify({ text, mentionIds, mentionAt, retryOf, replyToId, sendId: `send-${String(++sends).padStart(16, "0")}` })]) as unknown as IncomingMessage, res as unknown as ServerResponse, ["", group.id] as RegExpMatchArray);
    await groupQueues.get(group.id);
    expect(res.writeHead.mock.calls[0]?.[0]).toBe(status);
    return {
      woke: runGroupMemberTurn.mock.calls.map((call) => call[2]),
      steered: store.messagesFor(group.threadId).filter((message) => message.steered),
    };
  };
  return { send, steer, startGroupTurn };
}

describe("a host's line in a shared group with a person", () => {
  it.each([false, true])("keeps a departed person's tag away from the namesake and quoted bot (busy: %s)", async (busy) => {
    const { send, steer } = room(busy);
    const quote = store.appendMessage(group.threadId, { role: "bot", kind: "text", text: "when?", from: { botId: lead.id, name: "Lead", color: "blue" } });
    expect((await send("@Lead check", ["departed"], 202, quote.id, [0])).woke).toEqual([]);
    expect(steer).not.toHaveBeenCalled();
    expect(store.messagesFor(group.threadId).at(-1)?.responderIds).toEqual([]);
  });

  it("saves a teammate selection from the host even when no local bots are members", async () => {
    const roomId = createPeopleOnlyRoom("Crew").id;
    group = store.createGroup("Crew", [], false, undefined, undefined, { roomId }) as HostedGroup;
    const sam = addPerson(roomId, "Sam", []);
    const lee = addTeamBot(roomId, sam.id, "Sam Lee", "teal", []);
    const { send } = room(false);
    for (const id of [sam.id, lee.id]) {
      expect((await send("[@Sam Lee] check", [id], 202, undefined, [0])).woke).toEqual([]);
      expect(store.messagesFor(group.threadId).at(-1)?.responderIds).toEqual(id === sam.id ? [] : [lee.id]);
    }
  });

  it("retries the original responder after a rename", async () => {
    const helper = group.memberIds[1]!;
    const line = store.appendMessage(group.threadId, { role: "user", kind: "text", text: "@Lead check", responderIds: [helper] });
    expect((await room(false).send(line.text!, undefined, 202, undefined, undefined, line.id)).woke).toEqual([helper]);
  });

  it("wakes the lead for a file whose name tags the person, and the file goes with the line", async () => {
    mkdirSync(ATTACHMENTS_DIR, { recursive: true });
    const path = join(ATTACHMENTS_DIR, "minutes.pdf");
    writeFileSync(path, "%PDF-1.4\n");
    const text = composeMessage("Summarize this PDF.", [fileAttachment("Minutes with @민지.pdf", path, 9, "application/pdf")]);
    const { send, startGroupTurn } = room(false);
    expect((await send(text)).woke).toEqual([lead.id]);
    expect(startGroupTurn.mock.calls[0]?.[1]).toBe(text);
    expect(startGroupTurn.mock.calls[0]?.[6]).toMatchObject({ ids: [expect.any(String)] });
  });

  it("wakes no bot for a line to the person, idle or busy, and steers nothing", async () => {
    const idle = room(false);
    expect(await idle.send("@민지 다음 회의는 몇 시예요?")).toEqual({ woke: [], steered: [] });
    const busy = room(true);
    expect(await busy.send("@민지 다음 회의는 몇 시예요?")).toEqual({ woke: [], steered: [] });
    expect(busy.steer).not.toHaveBeenCalled();
  });

  it("wakes no bot for a line to the owner's other PC, while a bot tag or an untagged line wakes the lead once", async () => {
    const device = "owner-pc-0123456789";
    const { id, secret } = ownerRoomCode(group.hosted.roomId, device);
    expect(joinRoom(id, secret, ["Edward", "Lead", "Helper"], { device }).ok).toBe(true);
    expect(await room(false).send("@Edward are we meeting here?")).toEqual({ woke: [], steered: [] });
    expect((await room(false).send("@Lead are we meeting here?")).woke).toEqual([lead.id]);
    expect((await room(false).send("are we meeting here?")).woke).toEqual([lead.id]);
  });

  const ownerIs = (name: string) =>
    configureRoomAsks({ store, hostName: () => name, instance: () => null, dispatch: vi.fn(), stopTurn: vi.fn(async () => {}), endSession: vi.fn(async () => {}) });

  it.each([["The host", "Host"], ["The host", "호스트"], ["Lead Kim", "Lead Kim"]])("wakes no bot for a line to the owner %s as @%s", async (name, tag) => {
    ownerIs(name);
    expect((await room(false).send(`@${tag} meeting today?`)).woke).toEqual([]);
    const busy = room(true);
    expect((await busy.send(`@${tag} meeting today?`)).steered).toEqual([]);
    expect(busy.steer).not.toHaveBeenCalled();
  });

  it("sends a tag to whoever was picked when the owner and a bot share a name", async () => {
    ownerIs("Lead");
    expect((await room(false).send("@Lead meeting today?", ["host"])).woke).toEqual([]);
    expect((await room(false).send("@Lead meeting today?", [lead.id])).woke).toEqual([lead.id]);
  });

  it("wakes no bot for the picked owner in a reply to a bot, while a typed tag keeps the reply", async () => {
    const answer = store.appendMessage(group.threadId, { role: "bot", kind: "text", from: { botId: lead.id, name: lead.name, color: lead.color }, text: "Wednesday at noon." });
    expect((await room(false).send("@Edward can you confirm the time?", ["host"], 202, answer.id)).woke).toEqual([]);
    expect((await room(false).send("@Edward can you confirm the time?", undefined, 202, answer.id)).woke).toEqual([lead.id]);
  });

  it("knows the owner by the label every picker shows", () => {
    expect(HOST_LABELS).toEqual([en["teamRoom.host"], ko["teamRoom.host"]]);
  });

  it("refuses a line past the limit before it steers, wakes or posts", async () => {
    const busy = room(true);
    expect(await busy.send("가".repeat(20_001), undefined, 413)).toEqual({ woke: [], steered: [] });
    expect(busy.steer).not.toHaveBeenCalled();
    expect(store.messagesFor(group.threadId)).toEqual([]);
  });

  it.each(["mentions", "everyone", "helper"])("gives a line the busy lead's turn refused to the lead alone, when a plain line goes to %s", async (rule) => {
    const helper = store.bots.find((bot) => bot.name === "Helper")!;
    store.patchGroup(group.id, { defaultResponder: rule === "helper" ? { kind: "member", botId: helper.id } : { kind: rule as "mentions" | "everyone" } });
    const { send, steer } = room(true);
    steer.mockResolvedValueOnce(false);
    expect(await send("also the tests")).toEqual({ woke: [lead.id], steered: [] });
    steer.mockResolvedValueOnce(false);
    expect((await send("@Helper look at this")).woke).toEqual([lead.id, helper.id]);
  });

  it("still steers a plain line into the busy lead", async () => {
    const { send, steer } = room(true);
    expect((await send("also the tests")).steered).toHaveLength(1);
    expect(steer).toHaveBeenCalledTimes(1);
  });
});
