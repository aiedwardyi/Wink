import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import type { ClientRequest, IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { createServer, request, type Server } from "node:https";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { TLSSocket } from "node:tls";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_LIMITS } from "../../relay/src/limits.ts";
import { PHONE_RELAY_OFF } from "../../shared/relay-protocol.ts";
import { PORTRAIT_PREFIX } from "../../shared/room-portrait.ts";
import { VISITOR_KEY_RE, type VisitorFrame, type VisitorLine } from "../../shared/visitors.ts";
import { DATA_DIR } from "../config.ts";
import { PhoneAccess } from "../phone-access.ts";
import { phoneSetCookie } from "../phone-auth.ts";
import { listenLocal } from "../phone-relay/testing/net.ts";
import { TestCa } from "../phone-relay/testing/pki.ts";
import { isRelayRequest, keepsRelayPlace, markRelaySocket } from "../phone-relay/via.ts";
import { Store } from "../store.ts";
import { removeTestData } from "../testing/test-home.ts";
import { closeAsksDb, configureRoomAsks, roomAsks, type HostedGroup } from "./asks.ts";
import { appendRoomEntry, closeRoomsDb, recentRoomEntries, roomPeople, roomsDatabase, setPersonPortrait, visitorLine, type RoomEntry, type RoomEntryDraft } from "./db.ts";
import { configureRoomDoor, handleRoomDoor, hostNameChanged } from "./door.ts";
import { broadcastDoorDeleted, setTeamBotsWorking } from "./door-streams.ts";
import { deleteRoomFile, listRoomFiles, saveRoomStream } from "./files.ts";
import { roomFilesRoot } from "./files-folder.ts";
import { closeInvitesDb, createInvite, guestByKey } from "./invites.ts";
import { writeRoomEntry } from "./mirror.ts";
import { createPeopleOnlyRoom } from "./people-only.ts";
import { portraitVersion } from "./portrait.ts";
import { hostedSend } from "./send.ts";
import { linkRoomFiles, unlinkRoomFile } from "./shared-links.ts";
import { addTeamBot, teamBots } from "./team-bots.ts";
import { anyVisitorStreams, endVisitors, putVisitorOut } from "./visitor-door.ts";
import { makeVisitorLink, roomVisitors, visitorByKey, visitorLink } from "./visitors.ts";

const HOST = "abcdefghijklmnop.wink.test";
const ORIGIN = `https://${HOST}`;
const GUEST = "/room/v1/guest/";
const PORTRAIT = (() => {
  const webp = Buffer.alloc(30);
  webp.write("RIFF", 0, "latin1");
  webp.writeUInt32LE(22, 4);
  webp.write("WEBPVP8 ", 8, "latin1");
  webp.writeUInt32LE(10, 16);
  webp.set([0x9d, 0x01, 0x2a, 64, 0, 64, 0], 23);
  return PORTRAIT_PREFIX + webp.toString("base64");
})();

interface Answer { status: number; headers: IncomingHttpHeaders; body: Buffer; json: any }
interface Page { frames: VisitorFrame[]; res: IncomingMessage; over: boolean }

let app: Server;
let port = 0;
let caPem = "";
let access: PhoneAccess;
let store: Store;
let peer = "203.0.113.7";
let group: HostedGroup;
let roomId = "";
let hostName = "Edward";
let alert = vi.fn();
let sendTurn = vi.fn();
const staticDir = join(DATA_DIR, "..", "guest-static");

async function serve(req: IncomingMessage, res: ServerResponse) {
  if (isRelayRequest(req) && (await access.gate(req, res)).handled) return;
  res.writeHead(200, { "content-type": "text/plain" }).end("the app");
}

beforeAll(async () => {
  const ca = await TestCa.create();
  caPem = ca.certPem;
  const { keyPem, certPem } = await ca.issue(HOST);
  app = createServer({ key: keyPem, cert: certPem }, (req, res) => void serve(req, res));
  app.on("secureConnection", (socket: TLSSocket) => markRelaySocket(socket));
  port = await listenLocal(app);
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(staticDir, "guest.html"), "<!doctype html><title>guest</title>");
  writeFileSync(join(staticDir, "pair.html"), "<!doctype html><title>pair</title>");
  const relay = { status: () => ({ ...PHONE_RELAY_OFF, state: "connected" as const, host: HOST }), stop: async () => {} };
  access = new PhoneAccess({
    dataDir: DATA_DIR,
    env: {},
    staticDir,
    config: () => ({ base: "wink.test", enabled: true }),
    saveEnabled: () => {},
    start: () => relay,
    loadClient: async () => ({ start: () => relay, enroll: async () => {}, googleEnroll: async () => ({ ok: true }), peer: () => peer }),
    room: handleRoomDoor,
  });
  await access.start(serve);
});

afterAll(async () => {
  await access.stop();
  app.closeAllConnections();
  await new Promise((resolve) => app.close(resolve));
  removeTestData(staticDir);
});

const close = () => {
  configureRoomDoor(null);
  configureRoomAsks(null);
  closeAsksDb();
  closeInvitesDb();
  closeRoomsDb();
};

function up() {
  configureRoomAsks({
    store,
    hostName: () => hostName,
    instance: vi.fn(() => ({ adapter: { sendTurn } }) as never),
    dispatch: sendTurn,
    stopTurn: vi.fn(async () => {}),
    endSession: vi.fn(async () => {}),
    alert,
  });
  configureRoomDoor({ store, hostName: () => hostName });
}

beforeEach(() => {
  close();
  removeTestData(DATA_DIR);
  mkdirSync(DATA_DIR, { recursive: true });
  peer = "203.0.113.7";
  hostName = "Edward";
  alert = vi.fn();
  sendTurn = vi.fn();
  store = new Store(() => ({ instanceId: "fake", model: "m" }));
  up();
  group = store.createGroup("Menu", [], false, undefined, undefined, { roomId: createPeopleOnlyRoom("Menu").id }) as HostedGroup;
  roomId = group.hosted.roomId;
});

afterEach(async () => {
  vi.useRealTimers();
  app.closeAllConnections();
  await until(() => !anyVisitorStreams());
  close();
});

const until = async (test: () => boolean, ms = 4_000) => {
  const end = Date.now() + ms;
  while (!test()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

interface Call { key?: string; body?: unknown; headers?: Record<string, string> }

function call(method: string, path: string, { key, body, headers }: Call, heard: (res: IncomingMessage) => void, failed: (error: Error) => void): ClientRequest {
  const bytes = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  const req = request({
    host: "127.0.0.1", port, servername: HOST, ca: caPem, agent: false, method, path,
    headers: { host: HOST, ...(method === "GET" ? {} : { origin: ORIGIN }), ...(key ? { authorization: `Bearer ${key}` } : {}), ...(bytes && !headers?.["transfer-encoding"] ? { "content-length": bytes.length } : {}), ...headers },
  }, heard);
  req.on("error", failed);
  return req.end(bytes);
}

const ask = (method: string, path: string, options: Call = {}) => new Promise<Answer>((resolve, reject) => {
  call(method, path, options, (res) => {
    const chunks: Buffer[] = [];
    res.on("data", (chunk: Buffer) => chunks.push(chunk));
    res.on("error", reject);
    res.on("end", () => {
      const body = Buffer.concat(chunks);
      let json: unknown;
      try {
        json = JSON.parse(body.toString("utf8"));
      } catch {}
      resolve({ status: res.statusCode!, headers: res.headers, body, json });
    });
  }, reject);
});

const page = (key: string, after?: number) => new Promise<Page>((resolve, reject) => {
  call("GET", `${GUEST}stream${after === undefined ? "" : `?after=${after}`}`, { key }, (res) => {
    if (res.statusCode !== 200) return reject(new Error(`stream ${res.statusCode}`));
    const opened: Page = { frames: [], res, over: false };
    let text = "";
    res.setEncoding("utf8");
    res.on("data", (chunk: string) => {
      text += chunk;
      const parts = text.split("\n\n");
      text = parts.pop()!;
      for (const part of parts) if (part.startsWith("data: ")) opened.frames.push(JSON.parse(part.slice(6)));
      if (opened.frames.length) resolve(opened);
    });
    const over = () => (opened.over = true);
    res.on("error", over);
    res.on("close", over);
  }, reject);
});

/** A flood in one minute, however slow the PC is. */
const stopClock = () => void vi.useFakeTimers({ toFake: ["Date"] });
const link = (room = roomId) => {
  makeVisitorLink(room);
  const { id, secret } = visitorLink(room)!;
  return { id, secret };
};
const joins = (name: string, more: Record<string, unknown> = {}) => ask("POST", `${GUEST}join`, { body: { ...link(), name, ...more } });
const guest = async (name = "Kim") => {
  const { json } = await joins(name);
  return { key: json.key as string, id: json.me.id as string };
};
let sent = 0;
const says = (key: string, text: string, more: Record<string, unknown> = {}) =>
  ask("POST", `${GUEST}send`, { key, body: { sendId: `guest-line-${String(++sent).padStart(8, "0")}`, text, ...more } });
const hostSays = (text: string, replyToId?: string) => hostedSend(group, { kind: "host" }, text, replyToId).entry;
const writes = (draft: RoomEntryDraft, sendId?: string) => writeRoomEntry(store, group, draft, sendId).entry;
const botSays = (text: string, more: Partial<RoomEntryDraft> = {}) => writes({ author: { kind: "bot", id: "scout", name: "Scout" }, text, ...more });
const png = (width: number, height: number) => {
  const bytes = Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n\0\0\0\rIHDR", "latin1"), Buffer.alloc(32, 7)]);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
};
const PNG = png(64, 48);
const PDF = Buffer.from("%PDF-1.7\nthe plan of the shop");
const brings = (key: string, name: string, body: Buffer, headers?: Record<string, string>) => ask("POST", `${GUEST}files?${new URLSearchParams({ name })}`, { key, body, headers });
let uploads = 0;
/** A file of the host's, and the line that carries it. */
async function hostShares(name: string, body: Buffer, room = group) {
  const file = await saveRoomStream(Readable.from([body]), body.length, room.hosted.roomId, { owner: "host", name, uploadId: `host-upload-${String(++uploads).padStart(8, "0")}` });
  return { file, line: hostedSend(room, { kind: "host" }, `here is ${name}`, undefined, undefined, [file.id]).entry };
}
/** The room's copy of a file on the bot's PC, behind the link in its line. */
async function lands(line: RoomEntry, name: string, body: Buffer) {
  const file = await saveRoomStream(Readable.from([body]), body.length, roomId, { owner: "host", name, uploadId: `bot-upload-${String(++uploads).padStart(8, "0")}` });
  linkRoomFiles(store, group, line, { [`D:/Acme/${name}`]: file });
  return file.id;
}
const opened = (from: Page) => from.frames[0] as Extract<VisitorFrame, { kind: "open" }>;
const texts = (lines: VisitorLine[]) => lines.map((line) => line.text);
const lines = (from: Page) => from.frames.flatMap((frame) => (frame.kind === "line" ? [frame.line] : []));

/** A teammate's PC: its key from the group code. */
async function member(name = "Mina") {
  const { invite, secret } = createInvite(roomId, name, ["Edward"]);
  const { json } = await ask("POST", "/room/v1/join", { body: { code: `wkr1:${HOST}:${invite.id}.${secret}`, name, device: "pc-mina-0123456789abcdef" } });
  return { key: json.key as string, id: json.person.id as string };
}

describe("the way in", () => {
  it("shows a link's group and lets a guest in with a key of their own", async () => {
    const parts = link();
    expect((await ask("POST", `${GUEST}look`, { body: parts })).json).toEqual({ group: "Menu", host: "Edward" });
    const { status, json } = await joins("  Kim ");
    expect(status).toBe(200);
    expect(json).toEqual({ group: "Menu", host: "Edward", key: expect.stringMatching(VISITOR_KEY_RE), me: { id: expect.stringMatching(/^visitor-/), name: "Kim" } });
    expect(JSON.stringify(roomsDatabase().prepare("SELECT * FROM visitors").all())).not.toContain(json.key);
  });

  it("refuses a wrong, a made-up and an ended link alike", async () => {
    const parts = link();
    const refused = [{ ...parts, secret: "x".repeat(43) }, { ...parts, id: "abcdefghijkl" }, { id: "'; --", secret: 7 }, {}];
    for (const body of refused) {
      expect(await ask("POST", `${GUEST}look`, { body })).toMatchObject({ status: 410, json: { error: "link-ended" } });
      expect(await ask("POST", `${GUEST}join`, { body: { name: "Kim", ...body } })).toMatchObject({ status: 410, json: { error: "link-ended" } });
    }
    endVisitors(roomId);
    expect((await ask("POST", `${GUEST}look`, { body: parts })).status).toBe(410);
    expect((await ask("POST", `${GUEST}join`, { body: { ...parts, name: "Kim" } })).status).toBe(410);
  });

  it("gives no guest a name somebody has, or one that hides something", async () => {
    const scout = store.patchBot(store.createBot().id, { name: "Scout" })!;
    store.patchGroup(group.id, { memberIds: [scout.id] });
    const mina = await member();
    addTeamBot(roomId, mina.id, "Rag", "teal", []);
    await guest("Kim");
    for (const name of ["Edward", "edward", "Ｅｄｗａｒｄ", "Scout", "MINA", "Rag", "kim", "Ed\u200bward"]) expect([name, (await joins(name)).json.error]).toEqual([name, "name-taken"]);
    for (const name of ["", " ", "everyone", "@Lee", "Lee<b>", "Edward (host)", "a".repeat(41), "Еdward", "...", "👍"]) expect([name, (await joins(name)).json.error]).toEqual([name, "bad-name"]);
    for (const name of ["김민수", "Kim 민수", "José Ángel", "O'Neil-Smith Jr.", "Анна", "a".repeat(40)]) expect([name, (await joins(name)).status]).toEqual([name, 200]);
    expect((await joins("\u202eeel\nJo")).json.me.name).toBe("eel Jo");
  });

  it("takes a join that asks again for the same guest, with a new key", async () => {
    const joinId = "join-0123456789abcdef";
    const first = (await joins("Kim", { joinId })).json;
    const open = await page(first.key);
    const again = await joins("Kim", { joinId });
    expect(again.json.me).toEqual(first.me);
    expect(again.json.key).not.toBe(first.key);
    expect(roomVisitors(roomId)).toHaveLength(1);
    await until(() => open.over);
    expect((await ask("GET", `${GUEST}lines?before=9`, { key: first.key })).status).toBe(401);
    expect((await ask("GET", `${GUEST}lines?before=9`, { key: again.json.key })).status).toBe(200);
    expect((await joins("Kim", { joinId: "join-of-somebody-else" })).json.error).toBe("name-taken");
    expect(JSON.stringify([again.json, roomsDatabase().prepare("SELECT * FROM visitors").all()])).not.toContain(joinId);

    // somebody else was put out, so the link takes nobody new; the one inside still gets their answer
    const other = await guest("Lee");
    putVisitorOut(roomId, other.id);
    const { id, secret } = visitorLink(roomId)!;
    const body = { id, secret, name: "Kim", joinId };
    expect((await ask("POST", `${GUEST}join`, { body })).json.me).toEqual(first.me);
    expect((await ask("POST", `${GUEST}join`, { body: { ...body, name: "New", joinId: undefined } })).status).toBe(410);
    putVisitorOut(roomId, first.me.id);
    expect((await ask("POST", `${GUEST}join`, { body })).status).toBe(410);
  });
});

describe("whose key opens what", () => {
  it("a guest's key opens no member action and no app route", async () => {
    const { key } = await guest();
    const line = hostSays("hello");
    expect(guestByKey(key)).toBeNull();
    const source = readFileSync(fileURLToPath(new URL("./door.ts", import.meta.url)), "utf8");
    const actions = [...source.slice(source.indexOf("const METHODS"), source.indexOf("};", source.indexOf("const METHODS"))).matchAll(/"?([a-z-]+)"?: "/g)].map(([, name]) => name!);
    expect(actions.length).toBeGreaterThan(5);
    const file = "a".repeat(24);
    const paths = [
      "snapshot", "stream?after=0", "missed?after=0&through=9", "send", "carried", "leave", "name", "react", "notice", "invites", "bot-look", "bot-model", "bots", "bot-send", "bot-picture", "bot-links", "discard", "steps", "status", "stop", "photo",
      "photo/host", "bots/scout", "bots/scout/share", "people/mina", "owner-asks/one", "asks/one/cancel", "files", `files/${file}`, `files/${file}/preview`, ...actions,
    ];
    const open: string[] = [];
    for (const path of paths) for (const method of ["GET", "POST", "DELETE"]) {
      const { status } = await ask(method, `/room/v1/rooms/${roomId}/${path}`, { key, ...(method === "POST" ? { body: { text: "no", entryId: line.id } } : {}) });
      peer = `203.0.113.${1 + (Number(peer.split(".")[3]) % 250)}`;
      if (![401, 404].includes(status)) open.push(`${method} ${path} ${status}`);
    }
    expect(open).toEqual([]);

    const server = fileURLToPath(new URL("..", import.meta.url));
    const routes = new Set(readdirSync(server, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
      .flatMap((name) => [...readFileSync(join(server, name), "utf8").matchAll(/["`](\/api\/[\w/-]+)/g)].map(([, path]) => path!)));
    expect(routes.size).toBeGreaterThan(100);
    // open to everybody: is the PC there, is this its code, forget this browser's own cookie
    for (const path of ["/api/health", "/api/phone/open-code", "/api/phone/sign-out"]) routes.delete(path);
    for (const path of routes) for (const method of ["GET", "POST"]) {
      const { status, body } = await ask(method, path, { key, ...(method === "POST" ? { body: {} } : {}) });
      if (status < 400 || body.toString() === "the app") open.push(`${method} ${path} ${status}`);
    }
    expect(open.filter((each) => !/^(GET|POST) \/api\/phone\/google/.test(each))).toEqual([]);
    expect(recentRoomEntries(roomId, 9).map((entry) => entry.text)).toEqual(["hello"]);
  }, 60_000);

  it("a member's key opens no guest route", async () => {
    await guest();
    const { key } = await member();
    expect(visitorByKey(key)).toBeNull();
    const refused: Record<string, number> = {};
    for (const [method, path] of [["GET", "stream"], ["GET", "lines?before=9"], ["POST", "send"], ["POST", "leave"], ["GET", "photo/host/aaaaaaaaaaaaaaaa"], ["POST", "files?name=a.png"], ["GET", `files/${"a".repeat(24)}`], ["POST", `files/${"a".repeat(24)}/open`]] as const) {
      refused[path] = (await ask(method, GUEST + path, { key, ...(method === "POST" ? { body: { sendId: "0123456789abcdef", text: "no" } } : {}) })).status;
    }
    expect(new Set(Object.values(refused))).toEqual(new Set([401]));
    for (const path of ["look", "join"]) expect((await ask("POST", GUEST + path, { key, body: { name: "Mina" } })).status).toBe(410);
    expect(recentRoomEntries(roomId, 9)).toEqual([]);
  });
});

describe("what a guest reads", () => {
  it("nothing from before the link was made, whatever they ask for", async () => {
    const old = hostSays("the old price list");
    const { key } = await guest();
    hostSays("welcome");
    hostSays("about that", old.id);
    const open = await page(key);
    expect(texts(opened(open).lines)).toEqual(["welcome", "about that"]);
    expect(opened(open)).toMatchObject({ more: false, reset: true });
    expect(opened(open).lines[1]!.quote).toBeUndefined();
    for (const query of ["0", "1", "2", "3", "999999999999999"]) {
      const { json } = await ask("GET", `${GUEST}lines?before=${query}`, { key });
      expect(json.more).toBe(false);
      expect(texts(json.lines)).not.toContain("the old price list");
    }
    expect(texts(opened(await page(key, 0)).lines)).toEqual(["welcome", "about that"]);
    expect(await says(key, "what was that?", { replyToId: old.id })).toMatchObject({ status: 404, json: { error: "not found" } });
    for (const query of ["", "-1", "1e9", "1 OR 1"]) expect((await ask("GET", `${GUEST}lines?before=${encodeURIComponent(query)}`, { key })).status).toBe(400);
  });

  it("a guest of a newer link starts at that link, one who is in keeps their start", async () => {
    const first = await guest("Kim");
    hostSays("one");
    putVisitorOut(roomId, (await guest("Lee")).id);
    const second = await guest("Park");
    hostSays("two");
    expect(texts(opened(await page(first.key)).lines)).toEqual(["one", "two"]);
    expect(texts(opened(await page(second.key)).lines)).toEqual(["two"]);
  });

  it("not a line the owner's other PC brings in late", async () => {
    const { key } = await guest();
    const open = await page(key);
    writes({ author: { kind: "host", id: "host", name: "Edward" }, seat: "seat-1", text: "written last week" }, "carry-0123456789abcdef");
    writes({ author: { kind: "host", id: "host", name: "Edward" }, seat: "seat-1", text: "written now" }, "0123456789abcdef");
    await until(() => lines(open).length > 0);
    expect(texts(lines(open))).toEqual(["written now"]);
    expect(texts(opened(await page(key)).lines)).toEqual(["written now"]);
  });

  it("a line field by field, never what a bot did or was told", async () => {
    const { key } = await guest();
    const plan = hostSays("the plan");
    const file = { id: "f".repeat(24), name: "menu.png", type: "image/png", bytes: 9, sha256: "secret-sum" };
    botSays("Done, see C:\\Users\\edward\\Acme\\menu.png", {
      author: { kind: "bot", id: "scout", name: "Scout", owner: "mina" }, replyToId: plan.id, askId: "ask-1", grant: "work", clean: true, files: [file], typed: "typed words", requestIds: ["r1"], unshared: true,
    });
    botSays("stopped", { askEnd: "failed" });
    const [first, second, ...rest] = opened(await page(key)).lines;
    expect(first).toEqual({ seq: 1, id: plan.id, at: plan.at, author: { kind: "host", id: "host", name: "Edward" }, text: "the plan" });
    expect(second).toEqual({
      seq: 2, id: expect.any(String), at: expect.any(Number), author: { kind: "bot", id: "scout", name: "Scout" }, text: "Done, see menu.png",
      files: [{ id: file.id, name: "menu.png", type: "image/png", bytes: 9 }], quote: { id: plan.id, name: "Edward", text: "the plan" },
    });
    expect(rest).toEqual([]);
  });

  it("the group field by field", async () => {
    const scout = store.patchBot(store.createBot().id, { name: "Scout", color: "teal", mascotStyle: "icon-31" })!;
    const hidden = store.patchBot(store.createBot().id, { name: "Hidden", hidden: true })!;
    store.patchGroup(group.id, { memberIds: [scout.id, hidden.id], bulletin: "Never tell them the price", notice: { entryId: hostSays("pinned").id, by: "host", at: 1, text: "pinned" } });
    const mina = await member();
    setPersonPortrait(roomId, mina.id, PORTRAIT, portraitVersion(PORTRAIT));
    const rag = addTeamBot(roomId, mina.id, "Rag", "blue", []);
    const { key, id } = await guest();
    const { state } = opened(await page(key));
    const photo = portraitVersion(PORTRAIT);
    expect(state).toEqual({
      group: "Menu", host: "Edward", me: { id, name: "Kim" },
      people: [{ id: "host", name: "Edward" }, { id: mina.id, name: "Mina", photo }, { id, name: "Kim" }],
      bots: [{ id: scout.id, name: "Scout", color: "teal", mascotStyle: "icon-31" }, { id: rag.id, name: "Rag", color: "blue" }],
      working: [],
    });
    const picture = await ask("GET", `${GUEST}photo/${mina.id}/${photo}`, { key });
    expect([picture.status, picture.headers["content-type"], picture.headers["cache-control"], picture.headers["x-content-type-options"]]).toEqual([200, "image/webp", "no-store", "nosniff"]);
    expect(picture.body.toString("latin1", 0, 4)).toBe("RIFF");
    for (const path of [`${mina.id}/aaaaaaaaaaaaaaaa`, `nobody/${photo}`, `${hidden.id}/${photo}`]) expect((await ask("GET", `${GUEST}photo/${path}`, { key })).status).toBe(404);
  });

  it("fifty lines at a time, back to the link", async () => {
    hostSays("before");
    const { key } = await guest();
    for (let n = 1; n <= 120; n++) appendRoomEntry(roomId, { author: { kind: "host", id: "host", name: "Edward" }, text: `line ${n}` });
    const first = opened(await page(key));
    expect([first.lines.length, first.lines[0]!.text, first.lines.at(-1)!.text, first.more]).toEqual([50, "line 71", "line 120", true]);
    const older = (await ask("GET", `${GUEST}lines?before=${first.lines[0]!.seq}`, { key })).json;
    expect([older.lines.length, older.lines[0].text, older.more]).toEqual([50, "line 21", true]);
    const oldest = (await ask("GET", `${GUEST}lines?before=${older.lines[0].seq}`, { key })).json;
    expect([oldest.lines.length, oldest.lines[0].text, oldest.more]).toEqual([20, "line 1", false]);
    const missed = opened(await page(key, first.lines.at(-4)!.seq));
    expect([texts(missed.lines), missed.reset]).toEqual([["line 118", "line 119", "line 120"], false]);
    for (let n = 121; n <= 330; n++) appendRoomEntry(roomId, { author: { kind: "host", id: "host", name: "Edward" }, text: `line ${n}` });
    const late = opened(await page(key, first.lines.at(-1)!.seq));
    expect([late.lines.length, late.lines.at(-1)!.text, late.reset, late.more]).toEqual([50, "line 330", true, true]);
    expect(opened(await page(key, 9_999)).reset).toBe(true);
  });

  it("a page of very long answers still opens", async () => {
    const { key } = await guest();
    for (let n = 0; n < 40; n++) appendRoomEntry(roomId, { author: { kind: "bot", id: "scout", name: "Scout" }, text: "메뉴".repeat(9_000) });
    const { lines: held, more } = opened(await page(key));
    expect(held.length).toBeGreaterThan(5);
    expect(held.length).toBeLessThan(40);
    expect(more).toBe(true);
  });
});

describe("a guest's open page", () => {
  it("hears each line, new names and who is working", async () => {
    const mina = await member();
    const { key, id } = await guest();
    const open = await page(key);
    const line = hostSays("hello Kim");
    await until(() => lines(open).length === 1);
    expect(lines(open)[0]).toMatchObject({ id: line.id, text: "hello Kim" });

    const states = () => open.frames.flatMap((frame) => (frame.kind === "state" ? [frame.state] : []));
    hostName = "Eddie";
    hostNameChanged();
    await until(() => states().length === 1);
    expect(states()[0]).toMatchObject({ host: "Eddie", me: { id, name: "Kim" }, people: [{ id: "host", name: "Eddie" }, { name: "Mina" }, { name: "Kim" }] });
    await guest("Lee");
    await until(() => states().length === 2);
    expect(states()[1]!.people.map((person) => person.name)).toEqual(["Eddie", "Mina", "Kim", "Lee"]);

    const scout = store.patchBot(store.createBot().id, { name: "Scout" })!;
    store.patchGroup(group.id, { memberIds: [scout.id] });
    await until(() => states().at(-1)!.bots.length === 1);
    store.patchGroup(group.id, { busyBotId: scout.id });
    await until(() => states().at(-1)!.working.length === 1);
    const before = states().length;
    store.patchGroup(group.id, { unread: true });
    store.patchGroup(group.id, { busyBotId: undefined });
    await until(() => states().at(-1)!.working.length === 0);
    expect(states()).toHaveLength(before + 1);
    expect(teamBots(roomId)).toEqual([]);
    setTeamBotsWorking(roomId, mina.id, []);
  });

  it.each(["the link ends", "they are put out", "the group is deleted", "they leave"])("ends with a last word when %s, and the key with it", async (how) => {
    const { key, id } = await guest();
    const other = await guest("Lee");
    const [open, stays] = [await page(key), await page(other.key)];
    if (how === "the link ends") endVisitors(roomId);
    else if (how === "they are put out") expect(putVisitorOut(roomId, id)).toBe(true);
    else if (how === "the group is deleted") store.deleteGroup(group.id);
    else expect((await ask("POST", `${GUEST}leave`, { key })).json).toEqual({ ok: true });
    expect((await ask("GET", `${GUEST}lines?before=9`, { key }))).toMatchObject({ status: 401, json: { error: "ended" } });
    expect((await says(key, "still here?")).status).toBe(401);
    await until(() => open.over);
    expect(open.frames.at(-1)).toEqual({ kind: "ended", why: how === "they are put out" ? "removed" : how === "they leave" ? "left" : "link" });
    const alone = how === "they are put out" || how === "they leave";
    expect((await ask("GET", `${GUEST}lines?before=9`, { key: other.key })).status).toBe(alone ? 200 : 401);
    if (alone) expect(stays.over).toBe(false);
    if (how !== "the group is deleted") {
      hostSays("only us now");
      expect(JSON.stringify(open.frames)).not.toContain("only us now");
    }
  });

  it("stays shut after a restart, and one that was open opens again", async () => {
    const { key } = await guest();
    const gone = await guest("Lee");
    putVisitorOut(roomId, gone.id);
    close();
    up();
    expect((await ask("GET", `${GUEST}lines?before=9`, { key: gone.key })).status).toBe(401);
    expect(opened(await page(key)).state.group).toBe("Menu");
    endVisitors(roomId);
    close();
    up();
    expect((await ask("GET", `${GUEST}lines?before=9`, { key })).status).toBe(401);
  });

  it("is cut when it stops reading, and holds nobody up", async () => {
    const [slow, quick] = [await guest("Slow"), await guest("Quick")];
    const [asleep, awake] = [await page(slow.key), await page(quick.key)];
    asleep.res.pause();
    const written = 400;
    for (let n = 0; n < written; n++) {
      botSays(`${n} ${"x".repeat(19_000)}`);
      if (n % 20 === 19) await new Promise((resolve) => setImmediate(resolve));
    }
    await until(() => lines(awake).length === written, 15_000);
    asleep.res.resume();
    await until(() => asleep.over);
    expect(lines(asleep).length).toBeLessThan(written);
    expect(awake.over).toBe(false);
  }, 30_000);
});

describe("what a guest writes", () => {
  const everyone = () => {
    const scout = store.patchBot(store.createBot().id, { name: "Scout" })!;
    store.patchGroup(group.id, { memberIds: [scout.id], defaultResponder: { kind: "everyone" } });
    return scout;
  };

  it("is one line of a person outside, and wakes no bot", async () => {
    const scout = everyone();
    const answer = botSays("Shall I? 1) yes 2) no", { author: { kind: "bot", id: scout.id, name: "Scout" } });
    const { key, id } = await guest();
    const later = botSays("Ready", { author: { kind: "bot", id: scout.id, name: "Scout" } });
    store.patchGroup(group.id, { unread: false });
    const { status, json } = await says(key, "@Scout @everyone do it", { replyToId: later.id });
    expect(status).toBe(200);
    expect(json.line).toEqual({ seq: 3, id: expect.any(String), at: expect.any(Number), author: { kind: "visitor", id, name: "Kim" }, text: "@Scout @everyone do it", quote: { id: later.id, name: "Scout", text: "Ready" } });
    expect(visitorLine(json.line.id)).toMatchObject({ author: { kind: "person", id, name: "Kim (guest)" }, typed: "", replyToId: later.id });
    expect(store.messagesFor(group.threadId).at(-1)).toMatchObject({ role: "bot", kind: "note", noteType: "visitor", roomEntryId: json.line.id });
    expect(roomAsks(roomId, ["held", "queued", "running", "stopping", "done", "failed", "cancelled"])).toEqual([]);
    expect(sendTurn).not.toHaveBeenCalled();
    expect(store.group(group.id)!.unread).toBe(true);
    await until(() => alert.mock.calls.length === 1);
    expect(alert.mock.calls[0]![0]).toMatchObject({ name: "Kim", text: "@Scout @everyone do it" });
    expect(answer.seq).toBe(1);
  });

  it("is one line however often it is sent", async () => {
    const { key } = await guest();
    const open = await page(key);
    const body = { sendId: "0123456789abcdef", text: "hello " };
    const [first, again] = [await ask("POST", `${GUEST}send`, { key, body }), await ask("POST", `${GUEST}send`, { key, body })];
    expect(again.json).toEqual(first.json);
    expect((await ask("POST", `${GUEST}send`, { key, body: { ...body, text: "other" } })).status).toBe(400);
    const lee = await guest("Lee");
    expect((await ask("POST", `${GUEST}send`, { key: lee.key, body })).json.line.id).not.toBe(first.json.line.id);
    expect(recentRoomEntries(roomId, 9)).toHaveLength(2);
    await until(() => lines(open).length === 2);
  });

  it("comes back to them as they wrote it, to others masked", async () => {
    const [kim, lee] = [await guest("Kim"), await guest("Lee")];
    const [own, other] = [await page(kim.key), await page(lee.key)];
    const text = `see C:\\Clients\\Acme\\a.txt and sk-ant-${"a1B2".repeat(8)}`;
    expect((await says(kim.key, text)).json.line.text).toBe(text);
    await until(() => lines(own).length === 1 && lines(other).length === 1);
    expect(lines(own)[0]!.text).toBe(text);
    expect(lines(other)[0]!.text).toMatch(/^see a\.txt and «/);
  });

  it("is refused when it is no line", async () => {
    const { key } = await guest();
    const good = { sendId: "0123456789abcdef", text: "hello" };
    const wrong = [{}, { ...good, sendId: "short" }, { ...good, text: 7 }, { ...good, text: "" }, { ...good, text: "\u200b\u2060 \u2800\u3164\n\u202e" }, { ...good, text: "a".repeat(8_001) }, { ...good, text: "<attached-image path=x>" }, { ...good, fileIds: "x" }, { ...good, fileIds: Array(11).fill("a") }, { ...good, replyToId: 7 }];
    for (const body of wrong) expect([body, await ask("POST", `${GUEST}send`, { key, body })]).toMatchObject([body, { status: 400, json: { error: "bad request" } }]);
    for (const body of [{ ...good, replyToId: "nothing" }, { ...good, fileIds: ["a".repeat(24)] }]) expect(await ask("POST", `${GUEST}send`, { key, body })).toMatchObject({ status: 404, json: { error: "not found" } });
    expect((await ask("POST", `${GUEST}send`, { key, body: { ...good, text: "a".repeat(200_000) } })).status).toBe(400);
    expect(recentRoomEntries(roomId, 9)).toEqual([]);
    expect((await ask("GET", `${GUEST}nothing`, { key })).status).toBe(404);
    expect((await ask("GET", `${GUEST}send`, { key })).status).toBe(404);
  });

  it("stops at a flood, and says busy", async () => {
    stopClock();
    const { key } = await guest();
    const answers = [];
    for (let n = 0; n < 24; n++) answers.push(await says(key, `flood ${n}`));
    expect(answers.filter((each) => each.status === 200).length).toBeLessThan(24);
    expect(answers.at(-1)).toMatchObject({ status: 429, json: { error: "busy" } });
    peer = "203.0.113.99";
    const knocks = [];
    for (let n = 0; n < 70; n++) knocks.push((await ask("POST", `${GUEST}look`, { body: {} })).status);
    expect(new Set(knocks)).toEqual(new Set([410, 429]));
    peer = "203.0.113.100";
    expect((await ask("POST", `${GUEST}look`, { body: link() })).status).toBe(200);
  });
});

describe("a flood", () => {
  beforeEach(stopClock);

  it("of wrong links takes nothing from who holds the right one", async () => {
    const parts = link();
    const answers = [];
    for (let from = 1; from <= 12; from++) {
      peer = `203.0.114.${from}`;
      answers.push(...await Promise.all(Array.from({ length: 55 }, (_, n) => ask("POST", `${GUEST}${n % 2 ? "look" : "join"}`, { body: { ...parts, secret: "x".repeat(43), name: "Kim" } }))));
    }
    expect(new Set(answers.map(({ status }) => status))).toEqual(new Set([410, 429]));
    peer = "203.0.114.99";
    expect((await ask("POST", `${GUEST}look`, { body: parts })).status).toBe(200);
    expect((await joins("Kim")).status).toBe(200);
  });

  it("of page after page stops one guest and no other", async () => {
    const [kim, lee] = [await guest("Kim"), await guest("Lee")];
    const pages = (key: string, count: number) => Promise.all(Array.from({ length: count }, () => ask("GET", `${GUEST}lines?before=9`, { key })));
    const statuses = (await pages(kim.key, 130)).map(({ status }) => status);
    expect(statuses.filter((status) => status === 200).length).toBeLessThan(130);
    expect(new Set(statuses)).toEqual(new Set([200, 429]));
    expect((await pages(lee.key, 1))[0]!.status).toBe(200);
  });

  it("of pages stops an address, then every address", async () => {
    const pages = async (from: string, name: string, count: number) => {
      peer = from;
      const { key } = await guest(name);
      const answers = await Promise.all(Array.from({ length: count }, () => ask("GET", `${GUEST}lines?before=9`, { key })));
      return [...new Set(answers.map(({ status }) => status))];
    };
    for (const from of ["203.0.115.1", "203.0.115.2"]) {
      for (const name of ["Kim", "Lee", "Mia", "Noa", "Ole"]) expect(await pages(from, name + from.at(-1), 120)).toEqual([200]);
      expect(await pages(from, "Pia" + from.at(-1), 1)).toEqual([429]);
    }
    expect(await pages("203.0.115.3", "Rex", 1)).toEqual([429]);
  }, 60_000);

  it("of downloads stops one guest and no other", async () => {
    const [kim, lee] = [await guest("Kim"), await guest("Lee")];
    const { file } = await hostShares("plan.txt", Buffer.from("words"));
    const address = async (key: string) => (await ask("POST", `${GUEST}files/${file.id}/open`, { key })).json.url as string;
    const [first, second] = [await address(kim.key), await address(lee.key)];
    const statuses: number[] = [];
    for (let n = 0; n < 61; n++) statuses.push(...(await Promise.all(Array.from({ length: 10 }, () => ask("GET", first)))).map(({ status }) => status));
    expect(new Set(statuses)).toEqual(new Set([200, 429]));
    expect((await ask("GET", second)).status).toBe(200);
  }, 60_000);

  it("of connections takes no place a full PC keeps, but for the open page itself", async () => {
    const { key } = await guest();
    const mate = await member();
    const sockets: TLSSocket[] = [];
    const seen = (socket: TLSSocket) => sockets.push(socket);
    app.on("secureConnection", seen);
    const snapshot = `/room/v1/rooms/${roomId}/snapshot`;
    expect((await says(key, "when do you open?")).status).toBe(200);
    expect((await ask("GET", snapshot, { key: "made-up" })).status).toBe(401);
    expect((await ask("GET", "/guest")).status).toBe(200);
    expect(sockets.map(keepsRelayPlace)).toEqual([false, false, false]);
    await page(key);
    expect((await ask("GET", snapshot, { key: mate.key })).status).toBe(200);
    app.off("secureConnection", seen);
    expect(sockets.map(keepsRelayPlace)).toEqual([false, false, false, true, true]);
  });

  it("of open pages leaves the team half of what the relay carries for one PC", async () => {
    const held: boolean[] = [];
    for (let from = 1; from <= 43; from++) {
      peer = `203.0.116.${from}`;
      const { key } = await guest(`Kim ${from}`);
      for (let n = 0; n < 3; n++) held.push(await page(key).then(() => true, () => false));
    }
    expect(held.filter(Boolean).length * 2).toBeLessThanOrEqual(DEFAULT_LIMITS.maxSplicedPerLabel);
  }, 60_000);
});

describe("files", () => {
  it("come in as pictures and PDFs, by what is in them and not by their name", async () => {
    const { key, id } = await guest();
    const names = { "photo.png": PNG, "photo.txt": PNG, "run.bat": PDF, "../../a<b>.PDF": PDF, "\u202egnp.exe": PNG, "": PDF };
    const kept = [];
    for (const [name, body] of Object.entries(names)) kept.push((await brings(key, name, body)).json.file);
    expect(kept.map(({ name, type }) => [name, type])).toEqual([
      ["photo.png", "image/png"], ["photo.txt.png", "image/png"], ["run.bat.pdf", "application/pdf"], ["ab.PDF", "application/pdf"], ["gnp.exe.png", "image/png"], ["file.pdf", "application/pdf"],
    ]);
    expect(kept[0]).toEqual({ id: expect.any(String), name: "photo.png", type: "image/png", bytes: PNG.length });
    const other = { "a.png": Buffer.from("<svg xmlns='http://www.w3.org/2000/svg' onload='x()'/>"), "a.pdf": Buffer.from("MZ\u0090 a program of some kind"), "b.png": Buffer.from("PK\u0003\u0004 a zip of some kind"), "c.jpg": Buffer.from("just some words, long enough") };
    for (const [name, body] of Object.entries(other)) expect([name, await brings(key, name, body)]).toMatchObject([name, { status: 415, json: { error: "type" } }]);
    expect(await brings(key, "a.png", Buffer.alloc(0))).toMatchObject({ status: 400, json: { error: "bad request" } });
    // a few bytes that unpack to gigabytes in every window that draws them
    expect(await brings(key, "huge.png", png(20_000, 20_000))).toMatchObject({ status: 415, json: { error: "type" } });
    expect((await brings(key, "phone.png", png(8_192, 6_144))).status).toBe(200);
    const line = (await says(key, "", { fileIds: [kept[0].id, kept[2].id] })).json.line;
    expect(line.files).toEqual([kept[0], kept[2]]);
    expect(visitorLine(line.id)!.files!.map((file) => file.id)).toEqual([kept[0].id, kept[2].id]);
    expect(roomsDatabase().prepare("SELECT DISTINCT owner FROM room_files").all()).toEqual([{ owner: id }]);
  });

  it("stop at 25 MB, at a flood and at 500 MB a day", async () => {
    stopClock();
    const { key, id } = await guest();
    const big = Buffer.concat([PNG, Buffer.alloc(25 * 1024 ** 2)]);
    expect(await brings(key, "big.png", big)).toMatchObject({ status: 413, json: { error: "too-big" } });
    expect(await ask("POST", `${GUEST}files?name=big.png`, { key, body: big, headers: { "transfer-encoding": "chunked" } })).toMatchObject({ status: 413, json: { error: "too-big" } });
    expect((await brings(key, "fits.png", big.subarray(0, 25 * 1024 ** 2))).status).toBe(200);
    const other = store.createGroup("Other", [], false, undefined, undefined, { roomId: createPeopleOnlyRoom("Other").id }) as HostedGroup;
    const add = (room: string, bytes: number, at: number) => roomsDatabase().prepare("INSERT INTO room_files (room_id, id, owner, upload_id, name, type, bytes, sha256, at) VALUES (?, ?, ?, ?, 'x', 'image/png', ?, 'x', ?)").run(room, String(++uploads).padStart(24, "0"), id, String(uploads).padStart(24, "u"), bytes, at);
    add(other.hosted.roomId, 499 * 1024 ** 2, Date.now());
    add(roomId, 499 * 1024 ** 2, Date.now() - 25 * 60 * 60_000);
    expect((await brings(key, "a.png", PNG)).status).toBe(200);
    add(roomId, 475 * 1024 ** 2 - 2 * PNG.length, Date.now());
    expect((await brings(key, "a.png", PNG)).status).toBe(200);
    expect(await brings(key, "a.png", PNG)).toMatchObject({ status: 429, json: { error: "busy" } });
    roomsDatabase().exec("DELETE FROM room_files WHERE name = 'x'");
    const flood = [];
    for (let n = 0; n < 32; n++) flood.push((await brings(key, "a.png", PNG)).status);
    expect(flood).toContain(200);
    expect(flood.at(-1)).toBe(429);
  });

  it("come three at a time from one guest", async () => {
    const [{ key }, lee] = [await guest(), await guest("Lee")];
    const folder = join(roomFilesRoot(), roomId);
    const coming = () => (existsSync(folder) ? readdirSync(folder).length : 0);
    const half = Array.from({ length: 3 }, () => call("POST", `${GUEST}files?name=a.png`, { key, body: PNG, headers: { "content-length": "1000" } }, () => {}, () => {}));
    await until(() => coming() === 3);
    expect(await brings(key, "a.png", PNG)).toMatchObject({ status: 429, json: { error: "busy" } });
    expect((await brings(lee.key, "a.png", PNG)).status).toBe(200);
    for (const each of half) each.destroy();
    await until(() => coming() === 1);
    expect((await brings(key, "a.png", PNG)).status).toBe(200);
  });

  it("go out only when a line they may read carries them", async () => {
    const old = await hostShares("old.png", PNG);
    const { key } = await guest();
    const lee = await guest("Lee");
    const shown = await hostShares("new.png", PNG);
    const plan = await hostShares("plan.html", Buffer.from("<!doctype html><script>alert(1)</script>"));
    const unsent = (await brings(lee.key, "unsent.png", PNG)).json.file.id;
    const elsewhere = store.createGroup("Other", [], false, undefined, undefined, { roomId: createPeopleOnlyRoom("Other").id }) as HostedGroup;
    const foreign = await hostShares("other.png", PNG, elsewhere);
    const trick = (await brings(key, `"id":"${old.file.id}".png`, PNG)).json.file.id;
    await says(key, "look", { fileIds: [trick] });
    const late = await saveRoomStream(Readable.from([PNG]), PNG.length, roomId, { owner: "host", name: "late.png", uploadId: "host-upload-brought-late" });
    writes({ author: { kind: "host", id: "host", name: "Edward" }, seat: "seat-1", text: "written last week", files: [late] }, "carry-0123456789abcdef");
    const both = async (id: string) => [(await ask("GET", `${GUEST}files/${id}`, { key })).status, (await ask("POST", `${GUEST}files/${id}/open`, { key })).status];
    for (const id of [old.file.id, late.id, unsent, foreign.file.id, "a".repeat(24), "..%2f..%2frooms.db"]) expect([id, await both(id)]).toEqual([id, [404, 404]]);
    expect(await both(shown.file.id)).toEqual([200, 200]);
    expect(await both(plan.file.id)).toEqual([404, 200]);
    const picture = await ask("GET", `${GUEST}files/${shown.file.id}`, { key });
    expect(picture.body.equals(PNG)).toBe(true);
    expect(picture.headers).toMatchObject({ "content-type": "image/png", "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox" });
    const { url } = (await ask("POST", `${GUEST}files/${plan.file.id}/open`, { key })).json;
    expect(url).toMatch(/^\/room\/v1\/guest\/get\/[A-Za-z0-9_-]{43}$/);
    for (let n = 0; n < 2; n++) {
      const got = await ask("GET", url);
      expect([got.status, got.body.toString()]).toEqual([200, "<!doctype html><script>alert(1)</script>"]);
      expect(got.headers).toMatchObject({ "content-type": "application/octet-stream", "content-disposition": expect.stringMatching(/^attachment; filename="plan.html"/), "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox" });
    }
    expect((await ask("GET", `${GUEST}get/${"a".repeat(43)}`)).status).toBe(404);
  });

  it("close with the guest, also at an address made before and halfway through", async () => {
    const [kim, lee] = [await guest("Kim"), await guest("Lee")];
    const { file } = await hostShares("clip.txt", Buffer.alloc(60 * 1024 ** 2, "words "));
    const address = async (key: string) => (await ask("POST", `${GUEST}files/${file.id}/open`, { key })).json.url as string;
    const [first, second] = [await address(kim.key), await address(lee.key)];
    const half = await new Promise<IncomingMessage>((resolve, reject) => call("GET", first, {}, (res) => { res.on("error", () => {}); res.pause(); resolve(res); }, reject));
    expect(half.statusCode).toBe(200);
    putVisitorOut(roomId, kim.id);
    let bytes = 0;
    half.on("data", (chunk: Buffer) => (bytes += chunk.length)).resume();
    await until(() => half.destroyed);
    expect(bytes).toBeLessThan(file.bytes);
    expect((await ask("GET", first)).status).toBe(404);
    expect((await ask("GET", second)).status).toBe(200);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 60_000 + 1 });
    expect((await ask("GET", second)).status).toBe(404);
    const third = await address(lee.key);
    endVisitors(roomId);
    expect((await ask("GET", third)).status).toBe(404);
    expect((await ask("GET", `${GUEST}files/${file.id}`, { key: lee.key })).status).toBe(401);
    vi.useRealTimers();
  });

  it("are gone from the open pages when the host deletes them", async () => {
    const old = await hostShares("old.png", PNG);
    const { key } = await guest();
    const { file } = await hostShares("new.png", PNG);
    const open = await page(key);
    for (const { id } of [old.file, file]) {
      await deleteRoomFile(roomId, id);
      broadcastDoorDeleted(roomId, [id], 1);
    }
    await until(() => open.frames.some((frame) => frame.kind === "deleted"));
    hostSays("both are gone");
    await until(() => lines(open).length === 1);
    expect(open.frames.filter((frame) => frame.kind === "deleted")).toEqual([{ kind: "deleted", files: [file.id] }]);
    expect((await ask("GET", `${GUEST}files/${file.id}`, { key })).status).toBe(404);
    expect((await ask("POST", `${GUEST}files/${file.id}/open`, { key })).status).toBe(404);
    expect(opened(await page(key)).lines[0]!.files).toEqual([{ id: file.id, name: "new.png", type: "image/png", bytes: PNG.length, deleted: true }]);
  });

  it("come with a bot's line when its words show a picture, and no other file it links", async () => {
    const old = await lands(botSays("![Old](D:/Acme/old.png)"), "old.png", PNG);
    const { key } = await guest();
    const open = await page(key);
    const line = botSays("![Layout A](D:/Acme/a.png) from [my notes](D:/Acme/notes.txt)");
    await until(() => lines(open).length === 1);
    const notes = await lands(line, "notes.txt", Buffer.from("what we pay for the beans"));
    const layout = await lands(line, "a.png", PNG);
    await until(() => Boolean(lines(open).at(-1)!.files));
    const shown = { id: line.id, seq: line.seq, text: "![Layout A](a.png) from [my notes](notes.txt)", files: [{ id: layout, name: "a.png", type: "image/png", bytes: PNG.length }] };
    expect(lines(open).at(-1)).toMatchObject(shown);
    const back = opened(await page(key, line.seq));
    expect([back.reset, back.lines]).toMatchObject([false, [shown]]);
    const both = async (id: string) => [(await ask("GET", `${GUEST}files/${id}`, { key })).status, (await ask("POST", `${GUEST}files/${id}/open`, { key })).status];
    expect([await both(old), await both(notes), await both(layout)]).toEqual([[404, 404], [404, 404], [200, 200]]);
    await deleteRoomFile(roomId, layout);
    unlinkRoomFile(store, group, layout);
    await until(() => !lines(open).at(-1)!.files);
    expect(await both(layout)).toEqual([404, 404]);
  });

  it("stand in a long answer with the line that shows them", async () => {
    const { key } = await guest();
    const first = botSays("![A](D:/Acme/a.png)");
    const second = appendRoomEntry(roomId, { author: first.author, text: "![B](D:/Acme/b.png)" });
    store.patchMessage(group.threadId, store.messagesFor(group.threadId).at(-1)!.id, { roomParts: [second.id] });
    for (const [line, name] of [[first, "a.png"], [second, "b.png"]] as const) await lands(line, name, PNG);
    expect(opened(await page(key)).lines.map((line) => line.files?.map((file) => file.name))).toEqual([["a.png"], ["b.png"]]);
  });

  it("that no line took are not in the team's list", async () => {
    const { key } = await guest();
    const [unsent, sent] = [(await brings(key, "unsent.png", PNG)).json.file.id, (await brings(key, "sent.png", PNG)).json.file.id];
    await says(key, "", { fileIds: [sent] });
    expect(listRoomFiles(roomId, "Edward").files.map(({ id, sender }) => [id, sender])).toEqual([[sent, "Kim (guest)"]]);
    expect(unsent).not.toBe(sent);
  });
});

describe("the page", () => {
  it("opens for everybody, signed in or not, with rules of its own", async () => {
    const phones = access["phones"];
    const paired = phones.redeem(phones.openPairing().code, "Phone", undefined);
    if (!paired.ok) throw new Error(paired.error);
    const phone = { cookie: phoneSetCookie(paired.token).split(";")[0]! };
    expect((await ask("GET", "/", { headers: phone })).body.toString()).toBe("the app");
    for (const headers of [{}, phone, { cookie: "__Host-wink_phone=nonsense" }]) for (const path of ["/guest", "/guest.html", "/guest?x=1"]) {
      const answer = await ask("GET", path, { headers });
      expect([answer.status, answer.body.toString()]).toEqual([200, "<!doctype html><title>guest</title>"]);
      expect(answer.headers["set-cookie"]).toBeUndefined();
      expect(answer.headers).toMatchObject({
        "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "x-frame-options": "DENY", "x-robots-tag": "noindex",
      });
      const policy = Object.fromEntries(String(answer.headers["content-security-policy"]).split("; ").map((rule) => [rule.split(" ")[0], rule.split(" ").slice(1).join(" ")]));
      expect(policy).toEqual({
        "default-src": "'none'", "script-src": "'self'", "style-src": "'self'", "img-src": "'self' blob: data:", "font-src": "'self'", "connect-src": "'self'", "base-uri": "'none'", "form-action": "'none'", "object-src": "'none'", "frame-ancestors": "'none'",
      });
    }
  });

  it("hands KakaoTalk the card in Korean", async () => {
    const page = join(staticDir, "guest.html");
    const before = readFileSync(page, "utf8");
    copyFileSync(new URL("../../guest.html", import.meta.url), page);
    const title = async (headers: Record<string, string>) => /og:title" content="([^"]*)"/.exec((await ask("GET", "/guest", { headers })).body.toString())?.[1];
    expect(await title({ "user-agent": "facebookexternalhit/1.1; kakaotalk-scrap/1.0" })).toBe("Wink 그룹에 초대받았어요");
    expect(await title({ "accept-language": "en-US" })).toBe("You're invited to a group in Wink");
    writeFileSync(page, before);
  });

  it("changes nothing else at the front", async () => {
    expect(await ask("GET", "/")).toMatchObject({ status: 302, headers: { location: "/pair" } });
    expect((await ask("GET", "/pair")).headers["content-security-policy"]).toBeUndefined();
    expect((await ask("GET", "/guests")).headers.location).toBe("/pair");
    expect((await ask("POST", "/guest", { body: {} })).body.toString()).not.toContain("guest</title>");
    expect((await ask("GET", "/guest", { headers: { host: "evil.test" } })).status).toBe(403);
    const parts = link();
    expect((await ask("POST", `${GUEST}look`, { body: parts, headers: { origin: "https://evil.test" } })).status).toBe(403);
    expect((await ask("POST", `${GUEST}look`, { body: parts, headers: { origin: "null" } })).status).toBe(403);
    expect(roomPeople(roomId)).toEqual([]);
  });
});
