import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { leftFolder } from "../../shared/group-folder.ts";
import { DATA_DIR } from "../config.ts";
import { duoGame } from "../group-routes.ts";
import { groupPlans } from "../group-steps.ts";
import { ownChat, serveLinkedFile, serveLinkedFolder } from "../linked-files.ts";
import { linkedRows } from "../linked-rows.ts";
import { Store, usesRoomOrder, type GroupRecord } from "../store.ts";
import { closeAsksDb, createAsk } from "./asks.ts";
import { addPerson, closeRoomsDb, createRoom, lastRoomPersonLine, type RoomAuthor } from "./db.ts";
import { setTeamBotsWorking } from "./door-streams.ts";
import * as guards from "./guards.ts";
import { closeInvitesDb } from "./invites.ts";
import { closeJoinedDb, myRoomBotThreads, saveMyRoomBot, setMyRoomBotTurn } from "./joined.ts";
import { linkRoomEntry, writeRoomEntry } from "./mirror.ts";
import { stopBotChain } from "./send.ts";
import { removeTestData } from "../testing/test-home.ts";
import { turnCompletionDisposition } from "../task-recovery-flush.ts";
import { viewTaskState } from "../task-view.ts";
import { ownLineDeps } from "../testing/own-lines.ts";
import { unreadWorkerPage } from "../worker-permissions.ts";

const SERVER = join(import.meta.dirname, "..");
const parse = (file: string) => {
  const source = readFileSync(join(SERVER, file), "utf8").replace(/\r\n/g, "\n");
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
};
const index = parse("index.ts");
const botChat = parse("bot-chat-routes.ts");
const js = (code: string) => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
const build = (code: string, name: string, deps: Record<string, unknown>) =>
  new Function(...Object.keys(deps), `${js(code)}\nreturn ${name};`)(...Object.values(deps));

function find<T extends ts.Node>(file: ts.SourceFile, test: (node: ts.Node) => node is T): T {
  const walk = (node: ts.Node): T | undefined => (test(node) ? node : ts.forEachChild(node, walk));
  const node = walk(file);
  expect(node).toBeDefined();
  return node!;
}

/** A top-level function or const of index.ts. */
function load(name: string, deps: Record<string, unknown>) {
  deps = { ...ownLineDeps(deps), ...deps };
  const node = index.statements.find((statement) =>
    (ts.isFunctionDeclaration(statement) && statement.name?.text === name)
    || (ts.isVariableStatement(statement) && statement.declarationList.declarations.some((item) => item.name.getText(index) === name)));
  expect(node).toBeDefined();
  return build(node!.getText(index), name, deps);
}

/** The request handler's `if` block that contains `marker`, as invoke(path, method, m). */
function routeBlock(marker: string, deps: Record<string, unknown>) {
  const node = find(index, (n): n is ts.IfStatement => ts.isIfStatement(n) && ts.isBlock(n.thenStatement) && n.getText(index).includes(marker)
    && !n.thenStatement.statements.some((s) => ts.isIfStatement(s) && s.getText(index).includes(marker)));
  return build(`async function invoke(req, res, path, method, url, m) { ${node.getText(index)} }`, "invoke", deps);
}

let store: Store;
let plain: GroupRecord;
let hosted: GroupRecord;
const json = (_res: unknown, status: number, body: unknown) => ({ status, body });

beforeEach(() => {
  closeRoomsDb();
  removeTestData(DATA_DIR);
  store = new Store(() => ({ instanceId: "fake", model: "m" }));
  const bot = store.createBot();
  plain = store.createGroup("Plain", [bot.id]);
  hosted = store.createGroup("Team", [bot.id], false, undefined, undefined, { roomId: "restored-room" });
});
afterEach(closeInvitesDb);
afterEach(closeAsksDb);
afterEach(closeRoomsDb);
afterEach(closeJoinedDb);

describe("team rooms on the phone", () => {
  it("includes hosted and joined frames live and in replay, while keeping screen filtering", () => {
    const wants = load("wants", {});
    const replayBuffer: Array<{ kind: string; frame: string }> = [];
    const phone = { res: { write: vi.fn() }, screens: true };
    const desktop = { res: { write: vi.fn() }, screens: true };
    const write = load("writeBroadcastFrame", {
      lastSeq: 0, STREAM_ID: "s", REPLAY_MAX: 1000, replayBuffer, replayFloor: 0, replaySlot: load("replaySlot", { replayBuffer, STREAM_ID: "s" }), sseClients: new Set([phone, desktop]), wants,
      maskRuntimePayload: (p: unknown) => p, redactSecrets: (p: unknown) => p, store,
    });
    write({ kind: "message", threadId: hosted.threadId, message: { text: "room line" } });
    write({ kind: "message", threadId: plain.threadId, message: { text: "plain line" } });
    write({ kind: "joined", hosted: true, roomId: "r9" });
    expect(desktop.res.write).toHaveBeenCalledTimes(3);
    expect(phone.res.write).toHaveBeenCalledTimes(3);
    expect(phone.res.write.mock.calls[0][0]).toContain("room line");
    expect(replayBuffer.filter((item) => wants(phone, item.kind)).map((item) => item.frame)).toEqual(phone.res.write.mock.calls.map((call) => call[0]));
    expect(wants({ screens: false }, "screen")).toBe(false);
    expect(wants(phone, "screen")).toBe(true);
  });

  it("keeps the same manual group order for relay callers, and only this PC's own window holds put-off work back for its list", async () => {
    const listing = vi.fn((work: Promise<unknown>) => work);
    const deps = (relay: boolean) => ({
      relay, store, json, traceOpenBots: () => {}, startupTiming: { listing }, desktopRequest: (_req: unknown, relayed: boolean) => !relayed, pageSize: () => undefined, OPEN_CHAT_HEADER: "x-open-chat", offscreenLimit: () => 0,
      MESSAGE_PAGE_MAX: 200, lateWorkerStatus: async () => {}, chatListPage: async () => null, unreadWorkerPage, usesRoomOrder,
      publicBotRecord: (bot: unknown) => bot, messagePage: () => ({ messages: [] }), publicGroupState: (group: GroupRecord) => group,
      computerControl: { snapshot: () => ({ held: false }) }, waitingSends: () => ({}), STREAM_ID: "s", lastSeq: 0,
      createdSections: [], liveTurnSteps: new Map(),
    });
    const run = (relay: boolean) => routeBlock('path === "/api/bots"', deps(relay))({ headers: {} }, {}, "/api/bots", "GET", new URL("http://x/api/bots"));
    expect((await run(true)).body.groups.map((g: GroupRecord) => g.id)).toEqual([hosted.id, plain.id]);
    expect(listing).not.toHaveBeenCalled();
    expect((await run(false)).body.groups.map((g: GroupRecord) => g.id)).toEqual([hosted.id, plain.id]);
    expect(listing).toHaveBeenCalledOnce();
  });

  it("includes hosted threads in relay search", async () => {
    saveMyRoomBot("joined", "bot", "local");
    setMyRoomBotTurn("joined", "bot", "private-work", 1);
    const search = vi.fn();
    const run = (relay: boolean) => routeBlock('path === "/api/search"', { relay, store, myRoomBotThreads, threadRoutes: { search } })({}, "res", "/api/search", "GET", "url");
    await run(true);
    await run(false);
    expect(search.mock.calls).toEqual([["res", "url", ["private-work"]], ["res", "url", ["private-work"]]]);
  });

  it("sends no phone push for a hosted room", () => {
    const broadcast = vi.fn();
    const phonePing = vi.fn();
    const notify = load("notify", { broadcast, phonePing, pingForNotification: () => ({}), routineTriggerIsUnattended: () => false, isHostedThread, store });
    notify({ botId: "bot", threadId: hosted.threadId });
    notify({ botId: "bot", threadId: plain.threadId });
    expect(broadcast).toHaveBeenCalledTimes(2);
    expect(phonePing).toHaveBeenCalledExactlyOnceWith({ botId: "bot", threadId: plain.threadId }, {});
  });
});

const { hostedRoomView, isHostedThread } = guards;

describe("files linked in a shared group's current chat", () => {
  let folder: string;
  let elsewhere: string;
  let group: GroupRecord & { hosted: { roomId: string } };
  let botId: string;
  let close = async () => {};

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "shared-links-bot-"));
    // Not in the temp folder: Windows keeps that in AppData, which opens nothing anyway.
    elsewhere = mkdtempSync(join(process.cwd(), "shared-links-pc-"));
    botId = store.patchBot(store.createBot().id, { cwd: folder })!.id;
    const roomId = createRoom("Crew").id;
    group = { ...store.createGroup("Crew", [botId], false, undefined, undefined, { roomId }), hosted: { roomId } };
  });
  afterEach(async () => {
    await close();
    close = async () => {};
    for (const dir of [folder, elsewhere]) rmSync(dir, { recursive: true, force: true });
  });

  const put = (path: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "bytes");
    return path;
  };
  const link = (path: string) => `[file](<${path}>)`;
  const botSays = (text: string) => linkRoomEntry(store, group, store.appendMessage(group.threadId, { role: "bot", kind: "text", text, from: { botId, name: "Bot", color: "white" } }));

  /** Asks the real route, as this PC's signed-in owner. */
  async function asks(from = store) {
    const reply = (res: ServerResponse, status: number, body: { error: string }) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    const serveLink = load("serveLink", {
      ...guards, LINKED_ROUTE: load("LINKED_ROUTE", {}), store: from, json: reply, serveLinkedFile, serveLinkedFolder, ownChat, duoGame,
      linkedMessages: linkedRows(from), profileSyncSettings: { deviceId: "home" }, joinedRoomThreads: new Set(), threadSyncGate: { enabled: false },
      lineWriter: () => () => null, DATA_DIR, botOutputRoots: load("botOutputRoots", { store: from, leftFolder, workspaceDir: () => join(folder, "workspace") }),
    });
    const server = createServer((req, res) => {
      serveLink(req, res, new URL(req.url!, "http://x").pathname, { bearerOk: true, who: { from: "app" } });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    await close();
    close = () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
    // SAFETY: a TCP server's address is an object with its port.
    const { port } = server.address() as { port: number };
    return (path: string, kind = "file") => fetch(`http://127.0.0.1:${port}/api/threads/${group.threadId}/linked-${kind}?path=${encodeURIComponent(path)}`);
  }

  it("answers a file request even if the reader failed while checking an old chat", async () => {
    const serveLink = load("serveLink", {
      LINKED_ROUTE: load("LINKED_ROUTE", {}), store, json: (_res: ServerResponse, status: number) => status,
      linkedMessages: { prepare: async () => { throw new Error("closed"); } },
    });
    const reply = serveLink({}, {}, `/api/threads/${group.threadId}/linked-file`, { bearerOk: true, who: { from: "app" } });
    await expect(reply).resolves.toBe(503);
  });

  it("opens what this PC's own bot linked, from its loaded and its stored rows", async () => {
    const files = ["song.mp4", "voice.mp3", "cover.png", "page.html", "report.pdf", "notes.md"].map((name) => put(join(folder, name)));
    const shots = dirname(put(join(folder, "shots", "one.png")));
    botSays([...files, shots].map(link).join("\n"));
    for (const from of [store, new Store(() => ({ instanceId: "fake", model: "m" }))]) {
      const ask = await asks(from);
      for (const path of files) {
        const res = await ask(path);
        expect([res.status, await res.text()], path).toEqual([200, "bytes"]);
      }
      const listed = await ask(shots, "folder");
      expect([listed.status, await listed.json()]).toMatchObject([200, { files: [{ name: "one.png" }], more: 0 }]);
    }
  });

  it("opens nothing outside the bot's folders and says that, never that the file is gone", async () => {
    const outside = ["clip.mp4", "photo.png", "notes.md"].map((name) => put(join(elsewhere, name)));
    botSays([...outside, elsewhere].map(link).join("\n"));
    const ask = await asks();
    for (const path of outside) {
      const res = await ask(path);
      expect([res.status, await res.json()], path).toEqual([404, { error: "not found", reason: "outside" }]);
    }
    expect((await ask(elsewhere, "folder")).status).toBe(404);
  });

  it("opens nothing a person, a teammate's bot or a guest linked, even under a local bot's own id and name", async () => {
    const inside = put(join(folder, "secret.png"));
    const outside = put(join(elsewhere, "secret.mp4"));
    const authors: RoomAuthor[] = [
      { kind: "person", id: "p1", name: "Teammate" },
      { kind: "person", id: botId, name: "Bot" },
      { kind: "bot", id: "tb-1", name: "Bot", owner: "p1" },
      { kind: "bot", id: botId, name: "Bot", owner: "p1" },
    ];
    for (const author of authors) writeRoomEntry(store, group, { author, text: [inside, outside, folder].map(link).join("\n") });
    for (const from of [store, new Store(() => ({ instanceId: "fake", model: "m" }))]) {
      const ask = await asks(from);
      for (const path of [inside, outside]) expect((await ask(path)).status, path).toBe(404);
      expect((await ask(folder, "folder")).status).toBe(404);
    }
    // the same file opens once this PC's own bot links it
    botSays(link(inside));
    expect((await (await asks())(inside)).status).toBe(200);
  });
});

describe("hosted thread seams", () => {

  it("continues a card in a shared group like any group", () => {
    const groupTaskResumes = new Map();
    const beginGroupTurnOperation = vi.fn(() => 1);
    const start = load("startGroupCardContinuation", {
      store, groupTaskResumes, beginGroupTurnOperation, groupQueues: new Map(), drainQueuedSends: () => {}, finishGroupTurnOperation: () => {},
    });
    start(hosted.id, hosted.threadId, "bot", "resume");
    expect(groupTaskResumes.size).toBe(1);
    expect(beginGroupTurnOperation).toHaveBeenCalled();
    start(plain.id, plain.threadId, "bot", "resume");
    expect(groupTaskResumes.size).toBe(2);
  });

  it("refuses task resume in a hosted room", async () => {
    const handler = find(botChat, (n): n is ts.PropertyAssignment => ts.isPropertyAssignment(n) && n.name.getText(botChat) === "resumeTask");
    const fn = handler.initializer as ts.ArrowFunction;
    const startGroupCardContinuation = vi.fn();
    const resume = build(`async function resumeTask(res, m) ${fn.body.getText(botChat)}`, "resumeTask", {
      store: { bot: () => ({ id: "bot" }), conversationForBot: (_bot: string, threadId: string) => ({ group: store.groupByThread(threadId) }) },
      json, cancelUsageWait: () => {}, taskPacketForWrite: () => ({ flushReason: "interrupted" }), isRecoveryFlushReason: () => true,
      isCompletedTaskRecord: () => false, startGroupCardContinuation, cutOffBots: () => [], settleGroupRecovery: () => {}, TASK_RESUME_PROMPT: "resume",
      taskResumes: { request: async () => ({ pending: true }) }, queueMark: () => 0, drainQueuedSends: () => {},
    });
    expect(await resume({}, ["", "bot", hosted.threadId])).toEqual({ status: 409, body: { error: "team rooms don't continue tasks" } });
    expect(startGroupCardContinuation).not.toHaveBeenCalled();
    expect((await resume({}, ["", "bot", plain.threadId])).status).toBe(202);
  });

  it("reads a turn cut mid-answer as Cancelled only when Stop marked it", () => {
    const interruptedTurnIds = new Set(["stopped"]);
    const end = load("stoppedTurnEnd", { turnInterruptedAt: new Map(), turnDispatchedAt: new Map(), liveTurnIdByThread: new Map(), interruptedTurnIds, turnCompletionDisposition });
    const completed = (turnId: string, ok: boolean, stopReason?: string) => ({ type: "turn.completed", threadId: "t1", turnId, ok, ...(stopReason ? { stopReason } : {}) });
    // Stop, a crash, a room deadline or stall (interrupted without the Stop mark), a clean finish
    expect([completed("stopped", false), completed("crashed", false), completed("timed-out", true, "interrupted"), completed("done", true)].map(end))
      .toEqual(["cancelled", "failed", "failed", undefined]);
  });

  it("reports a restored room's missing data on the group", () => {
    const state = load("publicGroupState", {
      store, viewTaskState, groupPlans, roomReplies: { snapshot: () => [], active: () => [], live: () => [] }, groupClears: () => ({}), groupIsWorking: () => false, queuedRoomBotIds: () => [], wireGroupTask: (task: unknown) => task, hostedRoomView, visitorsHere: () => undefined, liveBotChain: () => 0,
      roomAskDeps: () => ({ hostName: () => "Edward" }),
      localHelpers: () => [], helpingBots: () => [],
      groupDispatchKey: load("groupDispatchKey", { store, lastRoomPersonLine }),
      mainTurn: () => null,
    });
    expect(state(hosted).room).toEqual({ missing: true });
    expect("room" in state(plain)).toBe(false);
  });

  it("skips joined.db when helpersMoved runs for a 1:1 thread", () => {
    const pushRoomStatus = vi.fn();
    const roomBotsMoved = vi.fn();
    const threadRoom = vi.fn((threadId: string) => threadId === "joined-thread" ? { room: { roomId: "r-joined" }, id: "b-joined" } : undefined);
    const moved = load("helpersMoved", {
      store,
      pushRoomStatus,
      roomBotsMoved,
      threadRoom,
      joinedRoomThreads: new Set(["joined-thread"]),
    });
    moved("solo-thread");
    expect(threadRoom).not.toHaveBeenCalled();
    expect(roomBotsMoved).not.toHaveBeenCalled();
    moved("joined-thread");
    expect(threadRoom).toHaveBeenCalledWith("joined-thread");
    expect(roomBotsMoved).toHaveBeenCalledWith("r-joined");
  });

  it("marks a hosted group working and stoppable when the host's own work runs on a member's bot", () => {
    const room = createRoom("Shared");
    const group = store.createGroup("Shared", [store.createBot().id], false, undefined, undefined, { roomId: room.id });
    const ben = addPerson(room.id, "Ben", ["Edward"]);
    const hostLine = writeRoomEntry(store, group as never, { author: { kind: "host", id: "host", name: "Edward" }, text: "@Beta check it" }).entry;
    const benLine = writeRoomEntry(store, group as never, { author: { kind: "person", id: ben.id, name: "Ben" }, text: "@Beta check mine" }).entry;
    const state = load("publicGroupState", {
      store, viewTaskState, groupPlans, roomReplies: { snapshot: () => [], active: () => [], live: () => [] }, groupClears: () => ({}), groupIsWorking: () => false, queuedRoomBotIds: () => [], wireGroupTask: (task: unknown) => task, hostedRoomView, visitorsHere: () => undefined, liveBotChain: () => 0,
      roomAskDeps: () => ({ hostName: () => "Edward" }),
      localHelpers: () => [], helpingBots: () => [],
      groupDispatchKey: load("groupDispatchKey", { store, lastRoomPersonLine }),
      mainTurn: () => null,
    });
    try {
      setTeamBotsWorking(room.id, ben.id, ["tb-beta"], () => hostLine.id, [], [hostLine.id]);
      expect(state(group)).toMatchObject({ working: true, helping: true, stoppable: true });
      setTeamBotsWorking(room.id, ben.id, [], undefined, ["tb-beta"], [hostLine.id]);
      expect(state(group)).toMatchObject({ working: true, helping: true, stoppable: true });
      setTeamBotsWorking(room.id, ben.id, ["tb-beta"], () => benLine.id, [], [benLine.id]);
      expect(state(group)).toMatchObject({ working: true, helping: true, stoppable: false });
    } finally {
      setTeamBotsWorking(room.id, ben.id, [], undefined, [], undefined);
    }
  });

  it("hides host Stop for a member's helper with no named ask, and clears host-owned member helpers on Stop", () => {
    const room = createRoom("Shared");
    const hostBot = store.createBot();
    const group = store.createGroup("Shared", [hostBot.id], false, undefined, undefined, { roomId: room.id });
    const mina = addPerson(room.id, "Mina", ["Edward"]);
    const ben = addPerson(room.id, "Ben", ["Edward", "Mina"]);
    const hostLine = writeRoomEntry(store, group as never, { author: { kind: "host", id: "host", name: "Edward" }, text: "@Beta check it" }).entry;
    const benLine = writeRoomEntry(store, group as never, { author: { kind: "person", id: ben.id, name: "Ben" }, text: "@Alpha check mine" }).entry;
    const benAsk = createAsk({ roomId: room.id, threadId: group.threadId, botId: hostBot.id, asker: { kind: "person", id: ben.id }, entryId: benLine.id, grant: "work", clean: true });
    let hostHelpers: Array<{ id: string; since: number }> = [];
    let hostHelperAsks: Array<string | undefined> = [];
    const state = load("publicGroupState", {
      store, viewTaskState, groupPlans, roomReplies: { snapshot: () => [], active: () => [], live: () => [] }, groupClears: () => ({}), groupIsWorking: () => false, queuedRoomBotIds: () => [], wireGroupTask: (task: unknown) => task, hostedRoomView, visitorsHere: () => undefined, liveBotChain: () => 0,
      roomAskDeps: () => ({ hostName: () => "Edward" }),
      localHelpers: () => [],
      helpingBots: (_group: unknown, asks?: Set<string | undefined>) => {
        for (const id of hostHelperAsks) asks?.add(id);
        return hostHelpers;
      },
      groupDispatchKey: load("groupDispatchKey", { store, lastRoomPersonLine }),
      mainTurn: () => null,
    });
    try {
      // L6: Mina's helper with ask NULL (held omitted or empty) and unnamed working turn never give the host Stop.
      setTeamBotsWorking(room.id, mina.id, [], undefined, ["tb-pixel"], undefined);
      expect(state(group)).toMatchObject({ working: true, helping: true, stoppable: false });
      expect((state(group).room as { stoppable?: boolean }).stoppable).toBeUndefined();
      setTeamBotsWorking(room.id, mina.id, [], undefined, ["tb-pixel"], []);
      expect(state(group)).toMatchObject({ working: true, helping: true, stoppable: false });
      setTeamBotsWorking(room.id, mina.id, ["tb-pixel"], () => undefined, [], undefined);
      expect(state(group)).toMatchObject({ working: true, helping: true, stoppable: false });

      // Mina's unnamed helper does not hide Ben's host-owned helper; host Stop clears Ben's host helper and leaves Mina's alone.
      setTeamBotsWorking(room.id, mina.id, [], undefined, ["tb-pixel"], undefined);
      setTeamBotsWorking(room.id, ben.id, [], undefined, ["tb-beta"], [hostLine.id]);
      expect(state(group)).toMatchObject({ working: true, stoppable: true });
      stopBotChain(room.id);
      const after = state(group);
      expect(after).toMatchObject({ working: true, stoppable: false });
      expect((after.room as { working?: Array<{ id: string }> }).working?.map((bot) => bot.id)).toEqual(["tb-pixel"]);

      // A host bot helping only for a member's ask also gives the host no Stop.
      setTeamBotsWorking(room.id, mina.id, [], undefined, [], undefined);
      hostHelpers = [{ id: hostBot.id, since: 1 }];
      hostHelperAsks = [benAsk.id];
      expect(state(group)).toMatchObject({ working: true, helping: true, stoppable: false });
      hostHelperAsks = [undefined];
      expect(state(group)).toMatchObject({ working: true, helping: true, stoppable: true });
    } finally {
      setTeamBotsWorking(room.id, mina.id, [], undefined, [], undefined);
      setTeamBotsWorking(room.id, ben.id, [], undefined, [], undefined);
    }
  });
});
