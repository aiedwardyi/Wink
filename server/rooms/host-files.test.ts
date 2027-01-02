import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { removeTestData, testHome } from "../testing/test-home.ts";

import { composeMessage, intakeFiles } from "../../src/lib/composer-attachments.ts";
import { ATTACHMENTS_DIR } from "../attachments.ts";
import { DATA_DIR } from "../config.ts";
import { createGroupRoutes } from "../group-routes.ts";
import { createInternalRoutes } from "../internal-routes.ts";
import { markRelaySocket } from "../phone-relay/via.ts";
import type { BoxFile } from "../../shared/room-routing.ts";
import { SendSequencer } from "../send-idempotency.ts";
import { Store, type BotRecord, type Message } from "../store.ts";
import { createThreadRoutes } from "../thread-routes.ts";
import { turnUnread } from "../turn-reply.ts";
import { askById, closeAsksDb, configureRoomAsks, startAsk, type HostedGroup } from "./asks.ts";
import { addPerson, closeRoomsDb, createRoom, recentRoomEntries, roomPeople } from "./db.ts";
import { doorEntry } from "./door-streams.ts";
import { hostFileRoute } from "./file-routes.ts";
import { listRoomFiles } from "./files.ts";
import { roomFilesRoot } from "./files-folder.ts";
import { addJoinedEntries, closeJoinedDb, saveJoined, saveMyRoomBot, setJoinedState, type JoinedEntry } from "./joined.ts";
import { MyRoomBotTurns, type MyRoomBotDeps } from "./my-room-bots.ts";
import { publishTurnAnswer } from "./multiplayer.ts";
import { captureHostBotPicture, hostedSend, hostRoomFiles, hostSend, type HostFiles } from "./send.ts";
import { addTeamBot } from "./team-bots.ts";

const copying = vi.hoisted(() => ({ before: null as null | (() => Promise<void>) }));
vi.mock("./send.ts", async (actual) => {
  const real = await actual<typeof import("./send.ts")>();
  return { ...real, hostRoomFiles: vi.fn(async (...args: Parameters<typeof real.hostRoomFiles>) => {
    await copying.before?.();
    return real.hostRoomFiles(...args);
  }) };
});

// a share path must never reach the disk: Windows would dial out over SMB
vi.mock("node:fs/promises", async (actual) => {
  const real = await actual<typeof import("node:fs/promises")>();
  return { ...real, open: vi.fn((path: string, ...rest: []) => (/^[\\/]{2}/.test(String(path)) ? Promise.reject(new Error("share opened")) : real.open(path, ...rest))) };
});

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const PDF = Buffer.from("%PDF-1.4\n% host doc\n");

let store: Store;
let group: HostedGroup;
let local: string;

function routes(botCaller = false) {
  return createGroupRoutes({
    broadcast: vi.fn(),
    cancelGroupTurnOperations: vi.fn(),
    closeOpenApprovals: vi.fn(),
    publicGroupState: vi.fn(() => ({})),
    taskResumes: { forgetThread: vi.fn() },
    store,
    sendSequencer: new SendSequencer(),
    resolveReplyTarget: () => undefined,
    groupIsWorking: () => false,
    botCaller: () => botCaller,
    startGroupTurn: (groupId: string, text: string, replyTo?: Message, sendId?: string, _asker?: string, _card?: string, roomFiles?: HostFiles) =>
      hostSend(store.group(groupId) as HostedGroup, text, replyTo, sendId, roomFiles).message,
  } as unknown as Parameters<typeof createGroupRoutes>[0]);
}

async function send(text: string, sendId = "send-0123456789abcdef", botCaller = false, made = routes(botCaller), phone = false, attached?: BoxFile[]) {
  const req = Readable.from([JSON.stringify({ text, sendId, attached })]) as unknown as IncomingMessage;
  if (phone) {
    const socket = new PassThrough();
    markRelaySocket(socket);
    Object.assign(req, { socket });
  }
  const res = { writeHead: vi.fn(), end: vi.fn() };
  await made.postMessage(req, res as unknown as ServerResponse, ["", group.id] as RegExpMatchArray);
  return { status: res.writeHead.mock.calls[0][0] as number, body: JSON.parse(res.end.mock.calls[0][0]) };
}

const put = (name: string, bytes: Buffer) => {
  const path = join(local, name);
  writeFileSync(path, bytes);
  return path;
};
const image = (path: string) => `<attached-image path="${path}" />`;
const file = (path: string, name: string, extra = "") => `<attached-file path="${path}" name="${name}" size="9"${extra} />`;
const lastEntry = () => recentRoomEntries(group.hosted.roomId, 1).at(-1)!;

beforeEach(() => {
  closeRoomsDb();
  closeAsksDb();
  removeTestData(DATA_DIR);
  local = mkdtempSync(join(tmpdir(), "host-files-"));
  store = new Store(() => ({ instanceId: "fake", model: "m" }));
  const wink = store.patchBot(store.createBot().id, { name: "Wink", cwd: local })!.id;
  group = store.createGroup("Team", [wink], false, undefined, undefined, { roomId: createRoom("Team").id }) as HostedGroup;
  addPerson(group.hosted.roomId, "Peter", ["Wink"]);
  configureRoomAsks({ store, hostName: () => "Edward", instance: () => null, dispatch: vi.fn(), stopTurn: vi.fn(async () => {}), endSession: vi.fn(async () => {}) });
});
afterEach(() => {
  copying.before = null;
  vi.mocked(open).mockClear();
  configureRoomAsks(null);
  closeAsksDb();
  closeRoomsDb();
  rmSync(local, { recursive: true, force: true });
});

describe("the host's files in a room with people and bots", () => {
  it("reach teammates as room files, while the bots keep the full text", async () => {
    const text = `look\n\n${image(put("shot.png", PNG))}\n\n${file(put("plan.pdf", PDF), "plan.pdf")}`;
    expect((await send(text)).status).toBe(202);
    const entry = lastEntry();
    expect(entry.text).toBe("look");
    expect(entry.files?.map((each) => [each.name, each.type])).toEqual([["shot.png", "image/png"], ["plan.pdf", "application/pdf"]]);
    const row = store.messagesFor(group.threadId).find((message) => message.roomEntryId === entry.id)!;
    expect(row.text).toBe(text);
    // the host's own bubble draws its local files; the room's copies would show twice
    expect(row.roomFiles).toBeUndefined();
    expect(listRoomFiles(group.hosted.roomId, "Edward").files).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "shot.png", sender: "Edward" }),
      expect.objectContaining({ name: "plan.pdf", sender: "Edward" }),
    ]));
  });

  it("sends several pictures with no words and one file for a big picture's smaller copy", async () => {
    const big = put("big.png", PNG);
    const small = put("big-small.png", PNG);
    const text = [image(put("a.png", PNG)), image(put("b.png", PNG)), image(small), file(big, "big.png", ` preview="${small}"`)].join("\n\n");
    expect((await send(text)).status).toBe(202);
    expect(lastEntry()).toMatchObject({ text: "" });
    expect(lastEntry().files?.map((each) => each.name)).toEqual(["a.png", "b.png", "big.png"]);
  });

  it("sends a file no app here can show beside one it can, both as files", async () => {
    const exe = Buffer.from([0x4d, 0x5a, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e]);
    expect((await send(`here\n\n${file(put("plan.pdf", PDF), "plan.pdf")}\n\n${file(put("tool.exe", exe), "tool.exe")}`)).status).toBe(202);
    expect(lastEntry()).toMatchObject({ text: "here", files: [{ name: "plan.pdf", type: "application/pdf" }, { name: "tool.exe", type: "application/zip", bytes: exe.length }] });
    expect(readFileSync(join(roomFilesRoot(), group.hosted.roomId, lastEntry().files![1]!.id))).toEqual(exe);
  });

  it("sends all 51 pictures in one message", async () => {
    const names = Array.from({ length: 51 }, (_, at) => `${at}.png`);
    expect((await send(names.map((name) => image(put(name, PNG))).join("\n"), "send-many-0123456789")).status).toBe(202);
    expect(lastEntry().files?.map((each) => each.name)).toEqual(names);
    expect(lastEntry().files).toHaveLength(51);
  });

  it("reuses a retried send's files", async () => {
    const text = image(put("shot.png", PNG));
    const first = await hostRoomFiles(group, text, "send-retry-0123456789");
    expect(await hostRoomFiles(group, text, "send-retry-0123456789")).toEqual(first);
    expect(listRoomFiles(group.hosted.roomId, "Edward").files).toHaveLength(1);
  });

  it("refuses a retry whose file changed since its first copy", async () => {
    const path = put("shot.png", PNG);
    await hostRoomFiles(group, image(path), "send-changed-0123456789");
    writeFileSync(path, Buffer.concat([PNG, PNG]));
    await expect(hostRoomFiles(group, image(path), "send-changed-0123456789")).rejects.toMatchObject({ status: 409, code: "ROOM_FILE" });
  });

  it("keeps a Stop pressed while the files copy", async () => {
    const made = routes();
    const before = store.messagesFor(group.threadId).length;
    copying.before = async () => {
      const req = Readable.from([]) as unknown as IncomingMessage;
      await made.interrupt(req, { writeHead: vi.fn(), end: vi.fn() } as unknown as ServerResponse, ["", group.id] as RegExpMatchArray);
    };
    expect(await send(image(put("shot.png", PNG)), undefined, false, made)).toMatchObject({ body: { cancelled: true } });
    expect(store.messagesFor(group.threadId)).toHaveLength(before);
  });

  it("leaves a bot's own call as names", async () => {
    expect((await send(`see ${image(put("shot.png", PNG))}`, undefined, true)).status).toBe(202);
    expect(lastEntry()).toMatchObject({ text: "see [image]" });
    expect(lastEntry().files).toBeUndefined();
    expect(listRoomFiles(group.hosted.roomId, "Edward").files).toEqual([]);
  });
});

describe("the files the message box took", () => {
  const box = (files: BoxFile[], text = files.map((each) => file(each.path, each.name)).join("\n\n"), sendId?: string, botCaller = false) => send(text, sendId, botCaller, routes(botCaller), false, files);
  const at = (folder: string, name: string, bytes: Buffer | string) => {
    const path = join(testHome(), folder, name);
    mkdirSync(join(testHome(), folder), { recursive: true });
    writeFileSync(path, bytes);
    return path;
  };
  const media = (...head: number[]) => Buffer.from([...head, ...Buffer.alloc(40, 1)]);

  it("reach teammates whatever their kind and wherever they lie, under their own names", async () => {
    mkdirSync(ATTACHMENTS_DIR, { recursive: true });
    const upload = join(ATTACHMENTS_DIR, "0b9c1d2e-7a55.png");
    writeFileSync(upload, PNG);
    const files = [
      { path: at("Downloads", "page.html", "<h1>hi</h1>"), name: "page.html" },
      { path: at("Desktop", "run.py", "print(1)\n"), name: "run.py" },
      { path: at("Music", "pack.zip", media(0x50, 0x4b, 3, 4)), name: "pack.zip" },
      { path: at("Music", "clip.mp4", media(0, 0, 0, 0x20, ...Buffer.from("ftypisom"))), name: "clip.mp4" },
      { path: at("Music", "song.mp3", media(0x49, 0x44, 0x33, 4)), name: "song.mp3" },
      { path: upload, name: "우리 여행.png" },
    ];
    const text = `look\n\n${composeMessage("", files.map((each) => ({ kind: "file" as const, id: each.name, ...each, size: 9 })))}`;
    expect((await box(files, text)).status).toBe(202);
    expect(lastEntry().text).toBe("look");
    expect(lastEntry().files?.map((each) => [each.name, each.type])).toEqual([
      ["page.html", "text/plain"], ["run.py", "text/plain"], ["pack.zip", "application/zip"], ["clip.mp4", "video/mp4"], ["song.mp3", "audio/mpeg"], ["우리 여행.png", "image/png"],
    ]);
    expect(store.messagesFor(group.threadId).at(-1)!.text).toBe(text);
  });

  it("are named with the room's copies on the host's own line, and marked there once deleted", async () => {
    const files = [
      { path: at("Downloads", "page.html", "<h1>hi</h1>"), name: "page.html" },
      { path: at("Music", "pack.zip", media(0x50, 0x4b, 3, 4)), name: "pack.zip" },
    ];
    expect((await box(files)).status).toBe(202);
    const kept = lastEntry().files!;
    const own = () => store.messagesFor(group.threadId).at(-1)!;
    expect(kept.map((each) => each.name)).toEqual(["page.html", "pack.zip"]);
    expect(own()).toMatchObject({ roomEntryId: lastEntry().id, roomCopies: kept });
    expect(own().roomFiles).toBeUndefined();
    await hostFileRoute({} as IncomingMessage, { writeHead: vi.fn(), end: vi.fn() } as unknown as ServerResponse, "DELETE",
      new URL(`https://localhost/api/rooms/${group.hosted.roomId}/files/${kept[0]!.id}`), { store, botCaller: false });
    expect(own().roomCopies).toEqual([{ ...kept[0], deleted: true }, kept[1]]);
    expect(own().roomFiles).toBeUndefined();
  });

  it("leave a typed or pasted tag as words, even for an upload or a project file", async () => {
    const page = at("Downloads", "page.html", "<h1>hi</h1>");
    mkdirSync(ATTACHMENTS_DIR, { recursive: true });
    const upload = join(ATTACHMENTS_DIR, "5f0c7a1e-old.png");
    writeFileSync(upload, PNG);
    const typed = `${image(upload)} ${file(put("plan.pdf", PDF), "plan.pdf")}`;
    expect((await box([{ path: page, name: "page.html" }], `${typed}\n\n${file(page, "page.html")}`)).status).toBe(202);
    expect(lastEntry()).toMatchObject({ text: "[image] [file: plan.pdf]", files: [{ name: "page.html" }] });
    expect((await box([], typed, "send-typed-0123456789")).status).toBe(202);
    expect(lastEntry()).toMatchObject({ text: "[image] [file: plan.pdf]" });
    expect(lastEntry().files).toBeUndefined();
  });

  it("send a big picture without its smaller copy", async () => {
    const big = at("Pictures", "big.png", PNG);
    const small = put("big-small.png", PNG);
    expect((await box([{ path: big, name: "big.png" }], [image(small), file(big, "big.png", ` preview="${small}"`)].join("\n\n"))).status).toBe(202);
    expect(lastEntry()).toMatchObject({ text: "", files: [{ name: "big.png" }] });
    expect(lastEntry().files).toHaveLength(1);
  });

  it("reach teammates from the system's temp folder, as a file dragged out of an open zip", async () => {
    const opened = mkdtempSync(join(tmpdir(), "opened-zip-"));
    try {
      writeFileSync(join(opened, "plan.pdf"), PDF);
      expect((await box([{ path: join(opened, "plan.pdf"), name: "plan.pdf" }])).status).toBe(202);
      expect(lastEntry()).toMatchObject({ text: "", files: [{ name: "plan.pdf", type: "application/pdf", bytes: PDF.length }] });
    } finally {
      rmSync(opened, { recursive: true, force: true });
    }
  });

  it.each([
    ["in a dot folder", () => at(".ssh", "id_ed25519", "key")],
    ["in AppData", () => at("AppData/Roaming", "keys.txt", "key")],
    ["in Wink's data", () => { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(join(DATA_DIR, "bots.json"), "[]"); return join(DATA_DIR, "bots.json"); }],
  ])("go without a private one %s, which teammates read by its name only", async (_where, make) => {
    const files = [{ path: make(), name: "mine.txt" }, { path: at("Downloads", "plan.pdf", PDF), name: "plan.pdf" }];
    expect((await box(files, `look\n\n${files.map((each) => file(each.path, each.name)).join("\n\n")}`)).status).toBe(202);
    expect(lastEntry()).toMatchObject({ text: "look\n\n[file: mine.txt]", files: [{ name: "plan.pdf" }] });
    expect(JSON.stringify(doorEntry(lastEntry()))).not.toContain(JSON.stringify(testHome()).slice(1, -1));
    expect(readdirSync(join(roomFilesRoot(), group.hosted.roomId)).filter((name) => readFileSync(join(roomFilesRoot(), group.hosted.roomId, name)).equals(PDF))).toHaveLength(1);
    expect(listRoomFiles(group.hosted.roomId, "Edward").files.map((each) => each.name)).toEqual(["plan.pdf"]);
    expect((await box(files.slice(0, 1), undefined, "send-alone-0123456789")).status).toBe(202);
    expect(lastEntry()).toMatchObject({ text: "[file: mine.txt]" });
    expect(lastEntry().files).toBeUndefined();
  });

  it.each([
    ["gone from the disk", () => join(testHome(), "Downloads", "gone.txt"), 404],
    ["named as a device", () => "\\\\.\\pipe\\wink", 400],
  ])("refuse the whole send over a file %s, naming it", async (_where, make, status) => {
    const before = store.messagesFor(group.threadId).length;
    expect(await box([{ path: make(), name: "mine.txt" }])).toMatchObject({ status, body: { code: "ROOM_FILE", file: "mine.txt" } });
    expect(store.messagesFor(group.threadId)).toHaveLength(before);
    expect(listRoomFiles(group.hosted.roomId, "Edward").files).toEqual([]);
  });

  it("go again with the same line when a failed turn is retried without the box", async () => {
    const page = at("Downloads", "page.html", "<h1>hi</h1>");
    const text = `look ${file(page, "page.html")}`;
    await box([{ path: page, name: "page.html" }], text);
    const ids = lastEntry().files!.map((each) => each.id);
    expect((await send(text, "send-again-0123456789")).status).toBe(202);
    expect(lastEntry()).toMatchObject({ text: "look", files: ids.map((id) => ({ id })) });
  });

  it("are not a bot's to name", async () => {
    const page = at("Downloads", "page.html", "<h1>hi</h1>");
    expect((await box([{ path: page, name: "page.html" }], undefined, undefined, true)).status).toBe(202);
    expect(lastEntry()).toMatchObject({ text: "[file: page.html]" });
    expect(lastEntry().files).toBeUndefined();
  });
});

describe("a host bot's picture in a room with people", () => {
  it("is refused when its bytes are no kind a bot may share", async () => {
    const bot = store.bot(group.memberIds[0]!)!;
    const capture = captureHostBotPicture(store, bot, group.threadId, () => false)!;
    await expect(capture(put("cat.heic", Buffer.from("\0\0\0\x18ftypheic\0\0\0\0")), "cat.heic", "A cat")).rejects.toMatchObject({ status: 415 });
    expect(listRoomFiles(group.hosted.roomId, "Edward").files).toEqual([]);
  });

  async function showCat(caption = " A cat ") {
    const bot = store.bot(group.memberIds[0]!)!;
    const routes = createInternalRoutes({
      readOnlyTurn: () => false,
      cfg: {},
      store,
      connectorThread: () => ({ group }),
      botOutputRoots: () => [local],
      captureRoomPicture: (from: BotRecord, threadId: string) => captureHostBotPicture(store, from, threadId, () => false),
    } as unknown as Parameters<typeof createInternalRoutes>[0]);
    const res = { writeHead: vi.fn(), end: vi.fn() };
    const body = { fromBotId: bot.id, fromThreadId: group.threadId, path: put("cat.png", PNG), caption };
    await routes.showImage(Readable.from([JSON.stringify(body)]) as unknown as IncomingMessage, res as unknown as ServerResponse);
    return { bot, status: res.writeHead.mock.calls[0]![0] as number, body: JSON.parse(res.end.mock.calls[0]![0]) };
  }

  it("reaches teammates as a room file on the bot's own line, and stays inline on the host", async () => {
    mkdirSync(ATTACHMENTS_DIR, { recursive: true });
    const attachments = readdirSync(ATTACHMENTS_DIR);
    const { bot, status, body } = await showCat();
    expect(status).toBe(201);
    const entry = lastEntry();
    expect(entry).toMatchObject({ author: { kind: "bot", id: bot.id, name: "Wink" }, text: "A cat" });
    expect(entry.files?.map((each) => [each.name, each.type])).toEqual([["cat.png", "image/png"]]);
    const rows = store.messagesFor(group.threadId).filter((message) => message.role === "bot");
    expect(rows).toEqual([expect.objectContaining({ kind: "screen", roomFiles: entry.files, text: "A cat", roomEntryId: entry.id, from: expect.objectContaining({ botId: bot.id }) })]);
    expect(rows[0]?.image).toBeUndefined();
    expect(readdirSync(ATTACHMENTS_DIR)).toEqual(attachments);
    expect(body).toEqual({ messageId: rows[0]!.id, url: `/api/rooms/${group.hosted.roomId}/files/${entry.files![0]!.id}/preview` });
    const threadRoutes = createThreadRoutes({ store, dataDir: DATA_DIR } as Parameters<typeof createThreadRoutes>[0]);
    const response = new PassThrough();
    const bytes: Buffer[] = [];
    response.on("data", (chunk: Buffer) => bytes.push(chunk));
    const received = once(response, "end");
    const writeHead = vi.fn();
    await threadRoutes.messageImage({ headers: {} } as Parameters<typeof threadRoutes.messageImage>[0], Object.assign(response, { writeHead }) as unknown as ServerResponse,
      ["", group.threadId, body.messageId] as RegExpMatchArray);
    expect(writeHead).toHaveBeenCalledWith(200, expect.objectContaining({ "content-type": "image/png" }));
    await received;
    expect(Buffer.concat(bytes)).toEqual(PNG);
  });

  it("answers a teammate's ask with a picture alone", async () => {
    const peter = roomPeople(group.hosted.roomId)[0]!;
    const { ask } = hostedSend(group, { kind: "person", id: peter.id }, "@Wink draw a cat");
    expect(startAsk(ask!.id)).toBeTruthy();
    const since = store.messagesFor(group.threadId).length;
    const { bot } = await showCat("");
    publishTurnAnswer(store, group, group.threadId, bot, since, ask!.id);
    expect(askById(ask!.id)?.state).toBe("done");
    expect(recentRoomEntries(group.hosted.roomId, 10).map((each) => each.text)).not.toContain("Wink couldn't finish this.");
  });

  it("marks a picture-only host answer unread when its turn settles", async () => {
    const unread = turnUnread();
    unread.start(group.threadId, "turn-1", store.rowMark(group.threadId));
    expect((await showCat("")).status).toBe(201);
    expect(unread.settle(group.threadId, "turn-1", (start) => store.rowsSince(group.threadId, start))).toBe(true);
  });

  it("links a picture-only answer to the ask in the room log", async () => {
    const peter = roomPeople(group.hosted.roomId)[0]!;
    const { entry, ask } = hostedSend(group, { kind: "person", id: peter.id }, "@Wink draw a cat");
    expect(startAsk(ask!.id)).toBeTruthy();
    const since = store.messagesFor(group.threadId).length;
    const { bot, body } = await showCat("");
    publishTurnAnswer(store, group, group.threadId, bot, since, ask!.id);
    expect(lastEntry()).toMatchObject({ replyToId: entry.id, askId: ask!.id });
    const rows = store.messagesFor(group.threadId);
    expect(rows.find((message) => message.id === body.messageId)?.replyToId).toBe(rows.find((message) => message.roomEntryId === entry.id)?.id);
  });

  it.each([false, true])("removes the host inline picture when its room file is deleted (legacy %s)", async (legacy) => {
    const { status, body } = await showCat();
    expect(status).toBe(201);
    const roomId = group.hosted.roomId;
    const fileId = lastEntry().files![0]!.id;
    const old = join(ATTACHMENTS_DIR, "old.png");
    if (legacy) {
      writeFileSync(old, PNG);
      store.patchMessage(group.threadId, body.messageId, { image: "old.png", roomFiles: undefined });
    }
    const res = { writeHead: vi.fn(), end: vi.fn() };
    await hostFileRoute({} as IncomingMessage, res as unknown as ServerResponse, "DELETE",
      new URL(`https://localhost/api/rooms/${roomId}/files/${fileId}`), { store, botCaller: false });
    expect(res.writeHead).toHaveBeenCalledWith(200, expect.any(Object));
    expect(listRoomFiles(roomId, "Edward").used).toBe(0);
    expect(store.messagesFor(group.threadId).find((message) => message.id === body.messageId)).toMatchObject({
      text: "A cat", roomFiles: [expect.objectContaining({ id: fileId, deleted: true })],
    });
    expect(store.messagesFor(group.threadId).find((message) => message.id === body.messageId)?.image).toBeUndefined();
    expect(existsSync(old)).toBe(false);
  });
});

describe("a host file only shown by name, on a teammate's PC", () => {
  const name = "Minutes with @Pete-Coder.pdf";
  let outside: string;

  beforeEach(() => {
    outside = mkdtempSync(join(tmpdir(), "host-docs-"));
    const roomId = group.hosted.roomId;
    const me = roomPeople(roomId)[0]!;
    const minji = addPerson(roomId, "민지", ["Wink"]);
    const pete = addTeamBot(roomId, me.id, "Pete-Coder", "teal", ["Wink", me.name, minji.name]);
    saveJoined(roomId, "abcdefghijklmnop.wink.test", me, `wkg_${"k".repeat(43)}`);
    setJoinedState(roomId, { version: 1, roomName: "Team", instructions: "", host: "Edward", me, people: [me, minji], bots: [{ id: group.memberIds[0]!, name: "Wink", color: "blue" }], teamBots: [pete] });
    saveMyRoomBot(roomId, pete.id, "local-pete");
  });
  afterEach(() => {
    closeJoinedDb();
    rmSync(outside, { recursive: true, force: true });
  });

  async function joined(typed: string) {
    const path = join(outside, name);
    writeFileSync(path, PDF);
    const pdf = new File([PDF], name, { type: "application/pdf" });
    const { attachments } = await intakeFiles([pdf], { allowImages: true, getPath: () => path, t: () => "" });
    expect(attachments[0]).toMatchObject({ path, name });
    expect((await send(composeMessage(typed, attachments))).status).toBe(202);
    const entry = JSON.parse(JSON.stringify(doorEntry(lastEntry()))) as JoinedEntry;
    addJoinedEntries(group.hosted.roomId, [entry], entry.seq);
    const startTurn = vi.fn(async () => {});
    const deps = {
      client: { botSend: vi.fn(), botPicture: vi.fn(), file: vi.fn() },
      bot: (botId: string) => (botId === "local-pete" ? { id: botId, name: "Pete" } : null),
      busy: () => false,
      hasTask: () => false,
      createTask: () => ({ threadId: "task-1" }),
      startTurn,
      readOnlyTurns: () => true,
      messagesFor: () => [],
      changed: vi.fn(),
      interrupt: vi.fn(async () => {}),
    } as unknown as MyRoomBotDeps;
    new MyRoomBotTurns(deps).heard(group.hosted.roomId, entry);
    await new Promise((resolve) => setImmediate(resolve));
    return { text: entry.text, files: entry.files?.length ?? 0, starts: startTurn.mock.calls.length };
  }

  it("starts no bot from the name, and still shows it", async () => {
    expect(await joined("@민지 check these minutes.")).toEqual({ text: `@민지 check these minutes.\n\n[file: ${name}]`, files: 0, starts: 0 });
  });

  it("still starts a bot the host typed", async () => {
    expect(await joined("@Pete-Coder check these minutes.")).toEqual({ text: `@Pete-Coder check these minutes.\n\n[file: ${name}]`, files: 0, starts: 1 });
  });
});

describe("a host file tag that the composer did not attach", () => {
  const words = (name: string) => `[file: ${name}]`;
  const secret = (folder: string, name: string) => {
    mkdirSync(folder, { recursive: true });
    const path = join(folder, name);
    writeFileSync(path, "-----BEGIN OPENSSH PRIVATE KEY-----");
    return path;
  };

  it("stays as words for a file outside every project and the attachments folder", async () => {
    const outside = mkdtempSync(join(tmpdir(), "host-secret-"));
    try {
      expect((await send(`why ${file(secret(outside, "notes.txt"), "notes.txt")}`)).status).toBe(202);
      expect(lastEntry()).toMatchObject({ text: `why ${words("notes.txt")}` });
      expect(lastEntry().files).toBeUndefined();
      expect(listRoomFiles(group.hosted.roomId, "Edward").files).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("stays as words for a dot folder or Wink's data inside a project", async () => {
    store.patchBot(group.memberIds[0]!, { cwd: testHome() });
    const key = secret(join(testHome(), ".ssh"), "id_ed25519");
    const bots = secret(DATA_DIR, "bots.json");
    const keys = secret(join(testHome(), "AppData", "Roaming"), "keys.txt");
    expect((await send([file(key, "id_ed25519"), file(bots, "bots.json"), file(keys, "keys.txt")].join(", "))).status).toBe(202);
    expect(lastEntry()).toMatchObject({ text: [words("id_ed25519"), words("bots.json"), words("keys.txt")].join(", ") });
    expect(listRoomFiles(group.hosted.roomId, "Edward").files).toEqual([]);
  });

  it("never opens a network share", async () => {
    for (const [at, path] of ["\\\\attacker.invalid\\share\\a.txt", "//attacker.invalid/share/a.txt", "\\\\.\\pipe\\wink", "\\\\?\\C:\\a.txt"].entries()) {
      expect((await send(file(path, "a.txt"), `send-share-${at}-0123456789`)).status).toBe(202);
      expect(lastEntry()).toMatchObject({ text: words("a.txt") });
    }
    expect(vi.mocked(open).mock.calls.map(([path]) => path)).toEqual([]);
  });

  it("is refused the same way from a paired phone", async () => {
    const outside = mkdtempSync(join(tmpdir(), "host-secret-"));
    try {
      expect((await send(file(secret(outside, "id_ed25519"), "id_ed25519"), undefined, false, routes(), true)).status).toBe(202);
      expect(lastEntry()).toMatchObject({ text: words("id_ed25519") });
      expect(listRoomFiles(group.hosted.roomId, "Edward").files).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("still lets the composer's upload through beside a refused tag", async () => {
    mkdirSync(ATTACHMENTS_DIR, { recursive: true });
    const upload = join(ATTACHMENTS_DIR, "0b9c1d2e-upload.png");
    writeFileSync(upload, PNG);
    store.patchBot(group.memberIds[0]!, { cwd: undefined });
    const outside = mkdtempSync(join(tmpdir(), "host-secret-"));
    try {
      expect((await send(`look ${image(upload)} and ${file(secret(outside, "notes.txt"), "notes.txt")}`)).status).toBe(202);
      expect(lastEntry()).toMatchObject({ text: `look  and ${words("notes.txt")}` });
      expect(lastEntry().files?.map((each) => each.name)).toEqual(["0b9c1d2e-upload.png"]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("reaches guests through the composer's copy of a desktop file outside every project", async () => {
    mkdirSync(ATTACHMENTS_DIR, { recursive: true });
    const downloads = join(testHome(), "Downloads");
    mkdirSync(downloads, { recursive: true });
    const pdf = join(downloads, "plan.pdf");
    writeFileSync(pdf, PDF);
    const copy = join(ATTACHMENTS_DIR, "5f0c7a1e-plan.pdf");
    writeFileSync(copy, PDF);
    expect((await send(`plan ${file(pdf, "plan.pdf", ` copy="${copy}"`)}`)).status).toBe(202);
    expect(lastEntry()).toMatchObject({ text: "plan" });
    expect(lastEntry().files?.map((each) => [each.name, each.type])).toEqual([["plan.pdf", "application/pdf"]]);
  });

  it("ignores a copy of a private file, and a copy from outside the attachments folder", async () => {
    mkdirSync(ATTACHMENTS_DIR, { recursive: true });
    const copy = join(ATTACHMENTS_DIR, "5f0c7a1e-key.txt");
    writeFileSync(copy, "key");
    const key = secret(join(testHome(), ".ssh"), "id_ed25519");
    const plan = secret(join(testHome(), "Downloads"), "plan.txt");
    const other = secret(join(testHome(), "Documents"), "taxes.txt");
    const share = "\\attacker.invalid\share\a.txt";
    const text = [file(key, "id_ed25519", ` copy="${copy}"`), file(plan, "plan.txt", ` copy="${other}"`), file(share, "a.txt", ` copy="${copy}"`)].join(", ");
    expect((await send(text)).status).toBe(202);
    expect(lastEntry()).toMatchObject({ text: [words("id_ed25519"), words("plan.txt"), words("a.txt")].join(", ") });
    expect(listRoomFiles(group.hosted.roomId, "Edward").files).toEqual([]);
    expect(vi.mocked(open).mock.calls.map(([path]) => path)).toEqual([]);
  });
});
