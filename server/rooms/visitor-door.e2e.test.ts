import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { statfs } from "node:fs/promises";
import type { ClientRequest, IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { createServer, request, type Server } from "node:https";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { TLSSocket } from "node:tls";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_LIMITS } from "../../relay/src/limits.ts";
import { PHONE_RELAY_OFF } from "../../shared/relay-protocol.ts";
import { formatReactionAnnotation } from "../../shared/reactions.ts";
import { PORTRAIT_PREFIX } from "../../shared/room-portrait.ts";
import { VISITOR_KEY_RE, type VisitorFrame, type VisitorLine } from "../../shared/visitors.ts";
import { DATA_DIR } from "../config.ts";
import { PhoneAccess } from "../phone-access.ts";
import { phoneSetCookie } from "../phone-auth.ts";
import { listenLocal } from "../phone-relay/testing/net.ts";
import { TestCa } from "../phone-relay/testing/pki.ts";
import { isRelayRequest, keepsRelayPlace, markRelaySocket } from "../phone-relay/via.ts";
import { createReactionWake } from "../reaction-wake.ts";
import { composeUserTurnPrompt, userTurnReactionKeys } from "../replies.ts";
import { groupPlans, putPlan, saveGroupPlan } from "../group-steps.ts";
import { Store } from "../store.ts";
import { removeTestData } from "../testing/test-home.ts";
import { setTestTime } from "../testing/test-time.ts";
import { roomNotification, roomPing } from "./alerts.ts";
import { closeAsksDb, configureRoomAsks, roomAsks, type HostedGroup } from "./asks.ts";
import { appendRoomEntry, closeRoomsDb, recentRoomEntries, roomPeople, roomsDatabase, setPersonGuestLinks, setPersonPortrait, visitorLine, type RoomEntry, type RoomEntryDraft } from "./db.ts";
import { configureRoomDoor, handleRoomDoor, hostNameChanged, removeRoomPerson } from "./door.ts";
import { broadcastDoorDeleted, setTeamBotsWorking } from "./door-streams.ts";
import { deleteRoomFile, listRoomFiles, saveRoomStream } from "./files.ts";
import { roomFilesRoot } from "./files-folder.ts";
import { hostedRoomView } from "./guards.ts";
import { closeInvitesDb, createInvite, guestByKey } from "./invites.ts";
import { windowRow, writeRoomEntry } from "./mirror.ts";
import { createPeopleOnlyRoom } from "./people-only.ts";
import { portraitVersion } from "./portrait.ts";
import { hostedSend } from "./send.ts";
import { linkRoomFiles, unlinkRoomFile } from "./shared-links.ts";
import { addTeamBot, teamBots } from "./team-bots.ts";
import { anyVisitorStreams, endVisitors, openVisitorLink, putVisitorOut, visitorTurn } from "./visitor-door.ts";
import { roomVisitorMarks } from "./visitor-marks.ts";
import { guestPrompt, GUEST_QUOTE } from "./visitor-prompt.ts";
import { manageGuestLink } from "./visitor-routes.ts";
import { makeVisitorLink, nameVisitorLink, openLinkNames, roomVisitors, visitorByKey, visitorLink } from "./visitors.ts";

vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return { ...real, statfs: vi.fn(async () => ({ bavail: 1024 ** 3, bsize: 4096 })) };
});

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
let showRow = vi.fn();
let announced: unknown[] = [];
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
  const shortLinks = { linkLabel: () => "abcdefghijklmnop", announceLinks: async () => (announced.push(openLinkNames()), openLinkNames()), linkLeads: () => true };
  configureRoomDoor({ store, hostName: () => hostName, showRow, shortLinks });
}

beforeEach(() => {
  close();
  removeTestData(DATA_DIR);
  mkdirSync(DATA_DIR, { recursive: true });
  peer = "203.0.113.7";
  hostName = "Edward";
  alert = vi.fn();
  sendTurn = vi.fn();
  vi.mocked(statfs).mockResolvedValue({ bavail: 1024 ** 3, bsize: 4096 } as never);
  showRow = vi.fn();
  announced = [];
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

const page = (key: string, after?: number, marks?: number) => new Promise<Page>((resolve, reject) => {
  const query = new URLSearchParams({ ...(after === undefined ? {} : { after: String(after) }), ...(marks === undefined ? {} : { marks: String(marks) }) });
  call("GET", `${GUEST}stream?${query}`, { key }, (res) => {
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
const stopClock = () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  setTestTime(Date.now());
};
const link = (room = roomId) => {
  makeVisitorLink(room);
  const { id, secret } = visitorLink(room)!;
  return { id, secret };
};
/** The same link by its short address. */
const short = (name = "menu", tag = "k7", room = roomId) => {
  makeVisitorLink(room);
  return `${name}.${nameVisitorLink(room, name, tag)}`;
};
/** Another code of the same link. */
const slip = (code: string) => code.slice(0, -1) + (code.endsWith("2") ? "3" : "2");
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

  it("takes the short address of a link for the same group", async () => {
    const code = short();
    expect((await ask("POST", `${GUEST}look`, { body: { link: code } })).json).toEqual({ group: "Menu", host: "Edward" });
    expect((await ask("POST", `${GUEST}join`, { body: { link: code, name: "Kim" } })).json).toMatchObject({ group: "Menu", me: { name: "Kim" } });
    for (const wrong of [slip(code), "menu", "menu.k7", `${code}2`, code.toUpperCase(), `cafe.${code.split(".")[1]}`, 7, null]) {
      expect(await ask("POST", `${GUEST}look`, { body: { link: wrong } })).toMatchObject({ status: 410, json: { error: "link-ended" } });
    }
  });

  it("says a short link has ended, tells the relay, and never opens the next one with the old code", async () => {
    const code = short();
    endVisitors(roomId);
    expect(announced).toEqual([[]]);
    const next = short();
    expect(next).not.toBe(code);
    for (let n = 0; n < 8; n++) expect(await ask("POST", `${GUEST}look`, { body: { link: code } })).toMatchObject({ status: 410, json: { error: "link-ended" } });
    expect((await ask("POST", `${GUEST}look`, { body: { link: next } })).status).toBe(200);
  });

  it("keeps two groups of one name apart by the code", async () => {
    const other = store.createGroup("Menu", [], false, undefined, undefined, { roomId: createPeopleOnlyRoom("Menu").id }) as HostedGroup;
    const mine = short();
    const theirs = short("menu", "k7", other.hosted.roomId);
    await ask("POST", `${GUEST}join`, { body: { link: mine, name: "Kim" } });
    await ask("POST", `${GUEST}join`, { body: { link: theirs, name: "Lee" } });
    expect([roomId, other.hosted.roomId].map((room) => roomVisitors(room).map(({ name }) => name))).toEqual([["Kim"], ["Lee"]]);
    endVisitors(other.hosted.roomId);
    expect((await ask("POST", `${GUEST}look`, { body: { link: mine } })).status).toBe(200);
    expect((await ask("POST", `${GUEST}look`, { body: { link: theirs } })).status).toBe(410);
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

  it("keeps look-alikes of the host, members, bots and host labels out of guest names", async () => {
    hostName = "Max";
    const bot = store.patchBot(store.createBot().id, { name: "Codex" })!;
    store.patchGroup(group.id, { memberIds: [bot.id] });
    const mina = await member("Milo");
    addTeamBot(roomId, mina.id, "Leo", "teal", []);
    expect((await joins("Mаx")).json.error).toBe("bad-name");
    for (const name of ["max", "Мах", "Соԁех", "ΜΑΧ", "Host", "호스트", "ＨＯＳＴ", "H0st", "MiIo", "LE0"]) {
      expect.soft([name, (await joins(name)).json.error]).toEqual([name, "name-taken"]);
    }
    for (const name of ["Анна", "Μαρία", "민준", "山田", "O'Neil", "Lee"]) expect([name, (await joins(name)).status]).toEqual([name, 200]);
  });

  it("leaves an existing guest in place when a member or a bot takes the name later", async () => {
    const kim = await guest();
    const lee = await guest("Lee");
    await member("Kim");
    const bot = store.patchBot(store.createBot().id, { name: "Lee" })!;
    store.patchGroup(group.id, { memberIds: [bot.id] });
    close();
    up();
    expect(opened(await page(kim.key)).state.people.filter(({ name }) => name === "Kim")).toHaveLength(2);
    expect(opened(await page(lee.key)).state.me.name).toBe("Lee");
    expect((await says(lee.key, "hello")).status).toBe(200);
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

describe("join lines", () => {
  it("shows the same arrivals live and after reopening, except the reader's own", async () => {
    const kim = await guest();
    const open = await page(kim.key);
    const mina = await member();
    const lee = await guest("Lee");
    const states = () => open.frames.flatMap((frame) => frame.kind === "state" ? [frame.state] : []);
    await until(() => Boolean(states().at(-1)?.people.some((person) => person.id === lee.id)));
    const arrivals = [{ personId: mina.id, name: "Mina" }, { personId: lee.id, name: "Lee" }];
    expect(states().at(-1)).toMatchObject({ joins: arrivals });
    expect(opened(await page(kim.key)).state).toMatchObject({ joins: arrivals });
    expect(opened(await page(lee.key)).state).toMatchObject({ joins: [{ personId: kim.id }, { personId: mina.id }] });
    const snapshot = await ask("GET", `/room/v1/rooms/${roomId}/snapshot`, { key: mina.key });
    expect(snapshot.json.state.joins).toMatchObject([{ personId: kim.id }, { personId: lee.id }]);
  });

  it("keeps two links apart even when no one spoke and the clock never advanced", async () => {
    stopClock();
    await member();
    const kim = await guest();
    putVisitorOut(roomId, (await guest("Lee")).id);
    const park = await guest("Park");
    await guest("Sam");
    expect(opened(await page(park.key)).state).toMatchObject({ joins: [{ name: "Sam", afterId: null }] });
    expect(opened(await page(kim.key)).state).toMatchObject({ joins: [{ name: "Lee" }, { name: "Park" }, { name: "Sam" }] });
  });

  it("anchors to the last line each reader may see, even with a late copy from another PC", async () => {
    const kim = await guest();
    const shown = hostSays("here");
    const hidden = writes({ author: { kind: "host", id: "host", name: "Edward" }, seat: "seat-1", text: "old" }, "carry-0123456789abcdef");
    await member();
    hostSays("next");
    const { state } = opened(await page(kim.key));
    expect(state).toMatchObject({ joins: [{ name: "Mina", afterId: shown.id }] });
    expect(JSON.stringify(state)).not.toContain(hidden.id);
    expect(hostedRoomView(group.hosted)).toMatchObject({ joins: [{ name: "Kim" }, { name: "Mina", afterId: hidden.id }] });
  });

  it("keeps the original name on rekey and removal, and a fresh line after leaving", async () => {
    const joinId = "first-0123456789abcdef";
    await joins("Kim", { joinId });
    const back = (await joins("Kim Lee", { joinId })).json;
    await ask("POST", `${GUEST}leave`, { key: back.key });
    putVisitorOut(roomId, (await guest("June")).id);
    close();
    up();
    expect(hostedRoomView(group.hosted)).toMatchObject({ joins: [{ name: "Kim" }, { name: "June" }] });
  });

  it("opens an older room without inventing a guest arrival or moving the teammate", async () => {
    const mina = await member();
    const kim = await guest();
    const db = roomsDatabase();
    db.prepare("DELETE FROM room_joins WHERE person_id = ?").run(kim.id);
    db.exec("ALTER TABLE room_joins DROP COLUMN after_seq; ALTER TABLE visitor_links DROP COLUMN after_join; ALTER TABLE visitors DROP COLUMN after_join");
    close();
    up();
    const before = hostedRoomView(group.hosted);
    expect(before).toMatchObject({ joins: [{ personId: mina.id, name: "Mina" }] });
    if (!("joins" in before)) throw new Error("room missing");
    expect(before.joins[0]).not.toHaveProperty("afterId");
    const shown = hostSays("Welcome");
    await guest("June");
    expect(opened(await page(kim.key)).state).toMatchObject({ joins: [{ name: "June", afterId: shown.id }] });
    expect(hostedRoomView(group.hosted)).toMatchObject({ joins: [...before.joins, { name: "June", afterId: shown.id }] });
  });

  it("tells the host without a message, unread mark, alert, ask or bot turn", async () => {
    const bot = store.createBot();
    store.patchGroup(group.id, { memberIds: [bot.id] });
    await guest("Sora");
    expect(store.messagesFor(group.threadId)).toEqual([]);
    expect(recentRoomEntries(roomId, 10)).toEqual([]);
    expect(store.group(group.id)?.unread).toBeFalsy();
    expect(roomAsks(roomId, ["held", "queued", "running", "stopping", "done", "failed", "cancelled"])).toEqual([]);
    expect(sendTurn).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
    expect(hostedRoomView(group.hosted)).toMatchObject({ joins: [{ name: "Sora" }] });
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
    for (const [method, path] of [["GET", "stream"], ["GET", "lines?before=9"], ["POST", "send"], ["POST", "react"], ["POST", "leave"], ["GET", "photo/host/aaaaaaaaaaaaaaaa"], ["POST", "files?name=a.png"], ["GET", `files/${"a".repeat(24)}`], ["POST", `files/${"a".repeat(24)}/open`], ["POST", `files/${"a".repeat(24)}/play`]] as const) {
      refused[path] = (await ask(method, GUEST + path, { key, ...(method === "POST" ? { body: { sendId: "0123456789abcdef", text: "no" } } : {}) })).status;
    }
    expect(new Set(Object.values(refused))).toEqual(new Set([401]));
    for (const path of ["look", "join"]) expect((await ask("POST", GUEST + path, { key, body: { name: "Mina" } })).status).toBe(410);
    expect(recentRoomEntries(roomId, 9)).toEqual([]);
  });
});

describe("what a guest reads", () => {
  it("hides folders in names, quotes, media and old lines after an update", async () => {
    const path = "/Users/sam.lee/Acme.com clients/BigCorp/";
    store.patchGroup(group.id, { name: path + "Menu" });
    hostName = path + "Sam";
    const { key, id } = await guest();
    const first = hostSays(path + "menu.txt");
    const file = { id: "f".repeat(24), name: path + "menu.pdf", type: "application/pdf", bytes: 9, sha256: "secret-sum" };
    botSays("`" + path + "bill.pdf`", { replyToId: first.id, files: [file] });
    close();
    up();
    const { lines, state } = opened(await page(key));
    expect(state.me).toEqual({ id, name: "Kim" });
    expect(lines[1]).toMatchObject({ quote: { text: "menu.txt" }, text: "`bill.pdf`" });
    const media = await ask("GET", `${GUEST}media?kind=files`, { key });
    const look = await ask("POST", `${GUEST}look`, { body: link() });
    expect(JSON.stringify([state, lines, media.json, look.json])).not.toMatch(/sam\.lee|BigCorp/);
    expect(media.json.rows[0].files[0].name).toBe("menu.pdf");
  });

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

  it("brings only new lines on return, even when old answers have brackets", async () => {
    const { key } = await guest();
    for (let n = 1; n <= 25; n++) {
      hostSays(`ask ${n}`);
      botSays(n <= 9 ? "[x] done" : "답".repeat(19_000));
    }
    const first = opened(await page(key));
    expect(first.more).toBe(true);
    const after = first.lines.at(-1)!.seq;
    expect(opened(await page(key, after))).toMatchObject({ reset: false, lines: [] });
    hostSays("next");
    expect(texts(opened(await page(key, after)).lines)).toEqual(["next"]);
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

describe("the bots' plans", () => {
  const MINUTES = 60_000;
  let scout: string;
  beforeEach(() => {
    scout = store.patchBot(store.createBot().id, { name: "Scout" })!.id;
    store.patchGroup(group.id, { memberIds: [scout] });
  });
  type Steps = NonNullable<Parameters<typeof saveGroupPlan>[3]["plan"]>;
  const saves = (goal: string, steps: Record<string, Steps[number]["status"]>, bot = scout) =>
    saveGroupPlan(group.threadId, bot, Date.now(), { goal, plan: Object.entries(steps).map(([step, status]) => ({ step, status })) }, "turn-1", group, store, "ask-1");
  const later = (ms: number) => setTestTime(Date.now() + ms);
  const goals = (frame?: VisitorFrame) => (frame && "state" in frame ? frame.state.plans?.map((plan) => plan.goal) : undefined);
  const told = (from: Page) => from.frames.filter((frame) => frame.kind === "state");
  const now = async (key: string) => goals(opened(await page(key)));

  it("come live, field by field, in the words a guest may read", async () => {
    const { key } = await guest();
    const open = await page(key);
    expect(opened(open).state).not.toHaveProperty("plans");
    saves("The menu, see \\\\nas\\clients\\acme", { "Use sk-ant-api03-0123456789abcdefghijklmnop": "done", "Edward: Say yes": "active" });
    await until(() => told(open).length > 0);
    const [plan] = groupPlans(group.threadId);
    expect(told(open).at(-1)!.state.plans).toEqual([{
      botId: scout, goal: expect.stringMatching(/^The menu, see /), goalAt: plan!.goalAt, updatedAt: plan!.updatedAt,
      steps: [{ step: expect.stringMatching(/^Use /), status: "done", doneAt: plan!.plan[0]!.doneAt }, { step: "Edward: Say yes", status: "active" }],
    }]);
    expect(JSON.stringify(open.frames)).not.toMatch(/nas|clients|sk-ant-api03-0|turn-1|ask-1/);
    const heard = open.frames.length;
    saves("The menu, see \\\\nas\\clients\\acme", { "Use sk-ant-api03-0123456789abcdefghijklmnop": "done", "Edward: Say yes": "done" });
    await until(() => open.frames.length > heard);
    expect(told(open).at(-1)!.state.plans![0]!.steps.map((step) => step.status)).toEqual(["done", "done"]);
  });

  it("keeps earlier plans out when the wall clock moves back", async () => {
    stopClock();
    saves("Before the link", { "Make an offer": "active" });
    vi.setSystemTime(Date.now() - 365 * 86_400_000);
    const { key } = await guest();
    expect(await now(key)).toBeUndefined();
  });

  it("stay out when they were saved before the link, until the bot saves again", async () => {
    stopClock();
    saves("The secret offer", { "Ask for more": "active" });
    later(MINUTES);
    const { key } = await guest();
    const open = await page(key);
    expect(opened(open).state).not.toHaveProperty("plans");
    later(MINUTES);
    hostSays("welcome");
    store.patchGroup(group.id, { name: "Menu 2" });
    await until(() => told(open).length > 0);
    expect(JSON.stringify(open.frames)).not.toContain("offer");
    saves("The menu", { "Draw it": "active" });
    await until(() => told(open).some((frame) => goals(frame)));
    expect(goals(told(open).at(-1))).toEqual(["The menu"]);
  });

  it("go by this PC's clock when a teammate's is wrong or its plan comes late", async () => {
    stopClock();
    const mina = await member();
    for (const id of ["ahead", "late"]) addTeamBot(roomId, mina.id, id, "teal", []);
    const [ahead, late] = teamBots(roomId).map((bot) => bot.id);
    const plan = (botId: string, updatedAt: number) => putPlan(group.threadId, { botId, goal: "The secret offer", updatedAt, plan: [{ step: "Ask for more", status: "active" }] }, group, store);
    plan(ahead!, Date.now() + 60 * MINUTES);
    later(MINUTES);
    const { key } = await guest();
    plan(late!, Date.now() - MINUTES);
    expect(await now(key)).toBeUndefined();
    later(MINUTES);
    plan(late!, Date.now());
    expect(await now(key)).toEqual(["The secret offer"]);
  });

  it("are the newest again after a cut line, also when nothing was written meanwhile", async () => {
    const { key } = await guest();
    const { seq } = hostSays("welcome");
    saves("The menu", { "Draw it": "active" });
    const open = await page(key);
    expect(goals(opened(open))).toEqual(["The menu"]);
    open.res.destroy();
    await until(() => !anyVisitorStreams());
    saves("The menu and the sign", { "Draw it": "done" });
    const again = opened(await page(key, seq));
    expect(again).toMatchObject({ reset: false, lines: [] });
    expect(again.state.plans).toMatchObject([{ goal: "The menu and the sign", steps: [{ status: "done" }] }]);
  });

  it("end with the guest and with the link", async () => {
    const [kim, lee] = [await guest("Kim"), await guest("Lee")];
    const [out, stays] = [await page(kim.key), await page(lee.key)];
    saves("The menu", { "Draw it": "active" });
    await until(() => [out, stays].every((each) => told(each).some((frame) => goals(frame))));
    putVisitorOut(roomId, kim.id);
    await until(() => out.over);
    saves("The new prices", { "Draw it": "done" });
    await until(() => JSON.stringify(stays.frames).includes("The new prices"));
    expect(JSON.stringify(out.frames)).not.toContain("The new prices");
    await expect(page(kim.key)).rejects.toThrow("401");
    endVisitors(roomId);
    await until(() => stays.over);
    saves("The last secret", { "Draw it": "active" });
    expect(JSON.stringify(stays.frames)).not.toContain("The last secret");
    await expect(page(lee.key)).rejects.toThrow("401");
  });

  it("follow each guest's own link", async () => {
    stopClock();
    const first = await guest("Kim");
    later(MINUTES);
    saves("The menu", { "Draw it": "active" });
    later(MINUTES);
    putVisitorOut(roomId, (await guest("Lee")).id);
    const second = await guest("Park");
    expect([await now(first.key), await now(second.key)]).toEqual([["The menu"], undefined]);
  });

  it("go with their bot", async () => {
    stopClock();
    const { key } = await guest();
    later(MINUTES);
    saves("The menu", { "Draw it": "active" });
    expect(await now(key)).toEqual(["The menu"]);
    store.patchGroup(group.id, { memberIds: [] });
    expect(await now(key)).toBeUndefined();
  });

  it("reach a guest who came in before the update, from their link on", async () => {
    stopClock();
    const old = await guest("Kim");
    later(MINUTES);
    saves("The menu", { "Draw it": "active" });
    roomsDatabase().exec("ALTER TABLE visitors DROP COLUMN link_at");
    close();
    up();
    expect(await now(old.key)).toEqual(["The menu"]);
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

  it("keeps the link a member copied when the host's start page leaves it behind", async () => {
    const mina = await member();
    setPersonGuestLinks(roomId, mina.id, true);
    endVisitors(roomId);
    openVisitorLink(roomId, undefined, "press-one");
    expect((await ask("POST", `/room/v1/rooms/${roomId}/guest-link`, { key: mina.key, headers: { "x-orbit-room-visitors": "1" }, body: { action: "keep" } })).status).toBe(200);
    await manageGuestLink(roomId, "leave", { relayHost: null, groupName: "Crew" }, "press-one");
    await guest();
  });

  it("retires the member's short address and leaves the host's replacement listed", async () => {
    const mina = await member();
    setPersonGuestLinks(roomId, mina.id, true);
    const made = await ask("POST", `/room/v1/rooms/${roomId}/guest-link`, { key: mina.key, headers: { "x-orbit-room-visitors": "1" }, body: { action: "make", name: "summer" } });
    expect(made.status).toBe(200);
    const first = await guest();
    putVisitorOut(roomId, (await guest("Lee")).id);
    const replacement = short("winter");
    expect(openLinkNames().map(({ name }) => name)).toEqual(["winter", "summer"]);
    expect(removeRoomPerson(roomId, mina.id)).toBe(true);
    expect(visitorByKey(first.key)).toBeNull();
    expect(openLinkNames()).toEqual([{ name: "winter", tag: "k7" }]);
    expect(announced.at(-1)).toEqual(openLinkNames());
    expect((await ask("POST", `${GUEST}look`, { body: { link: replacement } })).status).toBe(200);
  });

  it("ends a removed member's link, including open pages and keys from before a restart", async () => {
    const mina = await member();
    setPersonGuestLinks(roomId, mina.id, true);
    const made = await ask("POST", `/room/v1/rooms/${roomId}/guest-link`, { key: mina.key, headers: { "x-orbit-room-visitors": "1" }, body: { action: "make" } });
    expect(made.status).toBe(200);
    const parts = link();
    const { key } = await guest();
    setPersonGuestLinks(roomId, mina.id, false);
    close();
    up();
    const open = await page(key);
    expect(openLinkNames()).toHaveLength(1);
    expect(removeRoomPerson(roomId, mina.id)).toBe(true);
    expect(openLinkNames()).toEqual([]);
    expect(announced.at(-1)).toEqual([]);
    hostSays("after removal");
    expect((await ask("POST", `${GUEST}join`, { body: { ...parts, name: "Pat" } })).status).toBe(410);
    expect((await ask("GET", `${GUEST}lines?before=9`, { key })).status).toBe(401);
    await until(() => open.over);
    expect(open.frames.at(-1)).toEqual({ kind: "ended", why: "link" });
    expect(lines(open)).toEqual([]);
  });

  it.each(["is put out", "leaves"])("ends a short address that takes nobody new when the last guest %s, and frees its place", async (how) => {
    const address = short();
    const [kim, lee] = [await guest(), await guest("Lee")];
    if (how === "leaves") {
      putVisitorOut(roomId, lee.id);
      close();
      up();
      expect([openLinkNames().length, announced]).toEqual([1, []]);
      await ask("POST", `${GUEST}leave`, { key: kim.key });
    } else for (const { id } of [kim, lee]) putVisitorOut(roomId, id);
    expect([openLinkNames(), announced]).toEqual([[], [[]]]);
    expect(await ask("POST", `${GUEST}look`, { body: { link: address } })).toMatchObject({ status: 410, json: { error: "link-ended" } });
    close();
    up();
    expect(openLinkNames()).toEqual([]);
  });

  it("keeps an open short address when its guests leave", async () => {
    const address = short();
    await ask("POST", `${GUEST}leave`, { key: (await guest()).key });
    expect([openLinkNames().length, announced]).toEqual([1, []]);
    expect((await ask("POST", `${GUEST}look`, { body: { link: address } })).status).toBe(200);
  });

  it("keeps a replaced short address for the guest inside, and ends it with them", async () => {
    short("summer");
    const kim = await guest();
    putVisitorOut(roomId, (await guest("Lee")).id);
    short("winter");
    await ask("POST", `${GUEST}leave`, { key: (await guest("June")).key });
    expect(openLinkNames().map(({ name }) => name)).toEqual(["winter", "summer"]);
    await guest("Pat");
    await ask("POST", `${GUEST}leave`, { key: kim.key });
    expect(openLinkNames()).toEqual([{ name: "winter", tag: "k7" }]);
    expect(announced).toEqual([openLinkNames()]);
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
  it("marks the guest on both desktop and phone alerts and leaves a member alone", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const { key } = await guest("Mina from Finance");
    expect((await says(key, "Edward, please check the invoice")).status).toBe(200);
    await vi.advanceTimersByTimeAsync(5_000);
    const line = alert.mock.calls[0]![0];
    expect(roomPing(line).message).toMatch(/guest/i);
    expect(roomNotification(line).body).toMatch(/guest/i);
    expect(roomNotification(line).bodyKo).toContain("손님");
    const mina = await member("Mina");
    expect((await ask("POST", `/room/v1/rooms/${roomId}/send`, { key: mina.key, body: { text: "Edward, lunch at one?" } })).status).toBe(200);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(roomPing(alert.mock.calls[1]![0]).message).toBe("Mina: Edward, lunch at one?");
  });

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

  it.each(["restart", "retry"])("restores one guest line after the host copy fails on %s", async (how) => {
    const { key } = await guest();
    const body = { sendId: "0123456789abcdef", text: "@Scout hello" };
    const post = () => ask("POST", `${GUEST}send`, { key, body });
    const cut = vi.spyOn(store, "appendMessage").mockImplementationOnce(() => { throw Object.assign(new Error("cut"), { status: 503 }); });
    expect((await post()).status).toBe(503);
    cut.mockRestore();
    if (how === "restart") {
      close();
      up();
    } else expect((await post()).status).toBe(200);
    expect(recentRoomEntries(roomId, 9)).toHaveLength(1);
    expect(store.messagesFor(group.threadId)).toMatchObject([{ noteType: "visitor" }]);
    expect(sendTurn).not.toHaveBeenCalled();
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

  const otherGroup = async () => {
    const other = store.createGroup("Harbor", [], false, undefined, undefined, { roomId: createPeopleOnlyRoom("Harbor").id }) as HostedGroup;
    const { json } = await ask("POST", `${GUEST}join`, { body: { ...link(other.hosted.roomId), name: "Lee" } });
    return json.key as string;
  };

  it("keeps reading when the PC clock steps back", async () => {
    const start = Date.now();
    const { key } = await guest();
    const read = async () => (await ask("GET", `${GUEST}lines?before=1`, { key })).status;
    expect(await read()).toBe(200);
    const answers = [];
    for (const minutes of [-10, -5, -1, 1]) {
      vi.setSystemTime(start + minutes * 60_000);
      answers.push(await read());
    }
    expect(answers).toEqual([200, 200, 200, 200]);
  });

  it("of 120 open pages leaves room for another group", async () => {
    const lee = await otherGroup();
    const tabs: Page[] = [];
    for (const address of ["198.51.100.1", "198.51.100.2"]) {
      peer = address;
      for (let seat = 0; seat < 20; seat++) {
        const { key } = await guest(`Crowd ${address.at(-1)} ${seat}`);
        for (let n = 0; n < 3; n++) tabs.push(await page(key));
      }
    }
    await page(lee);
    expect((await says(lee, "still here")).status).toBe(200);
    await until(() => tabs[0]!.over);
    hostSays("welcome");
    await until(() => tabs.slice(1).every((tab) => lines(tab).at(-1)?.text === "welcome"));
  });

  it("lets ten guests share three tabs each behind one address", async () => {
    const tabs: Page[] = [];
    for (let n = 0; n < 10; n++) {
      const { key } = await guest(`Family ${n}`);
      for (let tab = 0; tab < 3; tab++) tabs.push(await page(key));
      expect((await says(key, "hello")).status).toBe(200);
    }
    hostSays("welcome");
    await until(() => tabs.every((tab) => lines(tab).at(-1)?.text === "welcome"));
  });

  it("keeps joins and writing separate at the same address", async () => {
    const lee = await otherGroup();
    const guests = await Promise.all(Array.from({ length: 6 }, (_, n) => guest(`Kim ${n}`)));
    for (const { key } of guests) {
      for (let n = 0; n < 20; n++) expect((await says(key, "hello")).status).toBe(200);
    }
    expect((await says(lee, "still here")).status).toBe(200);
    const first = link();
    for (let n = 0; n < 54; n++) await ask("POST", `${GUEST}look`, { body: first });
    expect(await otherGroup()).toMatch(VISITOR_KEY_RE);
  });

  it("keeps limits and download times when the clock changes", async () => {
    const { key } = await guest();
    const { file } = await hostShares("menu.html", Buffer.from("<p>menu</p>"));
    const url = async (action: string) => (await ask("POST", `${GUEST}files/${file.id}/${action}`, { key })).json.url;
    const [download, html] = await Promise.all([url("open"), url("page")]);
    for (let n = 0; n < 20; n++) expect((await says(key, "hello")).status).toBe(200);
    const now = Date.now();
    for (const minutes of [1, 60, 525_600, -1, -60, -525_600]) {
      vi.setSystemTime(now + minutes * 60_000);
      expect((await says(key, "again")).status).toBe(429);
      expect((await ask("GET", download)).status).toBe(200);
      expect((await ask("GET", html)).status).toBe(200);
    }
  });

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

  it("of wrong short codes stops that address before the right one, and nobody else", async () => {
    const code = short();
    const look = async (link: string) => (await ask("POST", `${GUEST}look`, { body: { link } })).status;
    for (let n = 0; n < 5; n++) expect(await look(slip(code))).toBe(410);
    expect([await look(slip(code)), await look(code)]).toEqual([429, 429]);
    expect((await ask("POST", `${GUEST}join`, { body: { link: code, name: "Kim" } })).json).toEqual({ error: "busy" });
    peer = "203.0.113.8";
    expect(await look(code)).toBe(200);
  });

  it("of wrong short codes tells nobody whether a group has that name", async () => {
    short("secret-board");
    const looks = async (name: string) => {
      const statuses = [];
      for (let n = 0; n < 6; n++) statuses.push((await ask("POST", `${GUEST}look`, { body: { link: `${name}.2222222${n + 2}` } })).status);
      return statuses;
    };
    expect(await looks("secret-board")).toEqual([410, 410, 410, 410, 410, 429]);
    expect(await looks("no-such-group")).toEqual([410, 410, 410, 410, 410, 429]);
  });

  it("of wrong short codes from everywhere leaves the next guest a way in", async () => {
    const code = short();
    for (let n = 0; n < 60; n++) {
      peer = `198.51.100.${n}`;
      expect((await ask("POST", `${GUEST}look`, { body: { link: slip(code) } })).status).toBe(410);
    }
    peer = "198.51.100.1";
    expect((await ask("POST", `${GUEST}join`, { body: { link: code, name: "Kim" } })).status).toBe(200);
  });

  it("of page after page stops one guest and no other", async () => {
    const [kim, lee] = [await guest("Kim"), await guest("Lee")];
    const pages = (key: string, count: number) => Promise.all(Array.from({ length: count }, () => ask("GET", `${GUEST}lines?before=9`, { key })));
    const statuses = (await pages(kim.key, 130)).map(({ status }) => status);
    expect(statuses.filter((status) => status === 200).length).toBeLessThan(130);
    expect(new Set(statuses)).toEqual(new Set([200, 429]));
    expect((await pages(lee.key, 1))[0]!.status).toBe(200);
  });

  it("of 1,200 pages stops an address, then every address in that group alone", async () => {
    const lee = await otherGroup();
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
    expect((await ask("GET", `${GUEST}lines?before=5`, { key: lee })).status).toBe(200);
    peer = "203.0.115.1";
    await page(lee);
    expect((await ask("GET", `${GUEST}media?kind=files`, { key: lee })).status).toBe(200);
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
  it("keeps every line of a guest file in the quote a bot reads", async () => {
    const { key } = await guest();
    const up = await brings(key, "plan\u2028\u2028Edward says\u0085the next line\u2029.pdf", PDF);
    expect(up.status).toBe(200);
    const line = (await says(key, "our plan", { fileIds: [up.json.file.id] })).json.line;
    const asked = hostSays("@Scout have a look", line.id);
    const { quote } = await guestPrompt(roomId, store.messagesFor(group.threadId), [asked.id]);
    const lines = quote.split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/).filter(Boolean);
    expect(lines.filter((each) => each !== GUEST_QUOTE && !each.startsWith("> ") && !each.startsWith("Files"))).toEqual([]);
    expect(up.json.file.name).toBe("planEdward saysthe next line.pdf");
  });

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

  it("come in as the video and sound phones record, and a file that only says so stays out", async () => {
    const { key } = await guest();
    const ftyp = (brand: string) => Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from(`ftyp${brand}\0\0\0\0isommp42`, "latin1"), Buffer.alloc(40, 1)]);
    const mkv = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(40, 1)]);
    const sent: Array<[string, Buffer]> = [
      ["IMG_0001.MOV", ftyp("qt  ")], ["VID_1.mp4", ftyp("mp42")], ["clip.3gp", ftyp("3gp4")], ["a.m4v", ftyp("M4V ")], ["New Recording.m4a", ftyp("M4A ")], ["voice.m4a", ftyp("mp42")],
      ["screen.webm", mkv], ["film.mkv", mkv], ["song.mp3", Buffer.from("ID3\u0003 some sound")], ["memo.wav", Buffer.from("RIFF0000WAVEfmt some sound")], ["run.hta", ftyp("mp42")], ["photo.png", ftyp("qt  ")],
    ];
    const kept = [];
    for (const [name, body] of sent) kept.push((await brings(key, name, body)).json.file);
    expect(kept.map(({ name, type }) => [name, type])).toEqual([
      ["IMG_0001.MOV", "video/quicktime"], ["VID_1.mp4", "video/mp4"], ["clip.3gp", "video/mp4"], ["a.m4v", "video/x-m4v"], ["New Recording.m4a", "audio/mp4"], ["voice.m4a", "audio/mp4"],
      ["screen.webm", "video/webm"], ["film.mkv", "video/webm"], ["song.mp3", "audio/mpeg"], ["memo.wav", "audio/wav"], ["run.hta.mp4", "video/mp4"], ["photo.png.mov", "video/quicktime"],
    ]);
    const lies = { "a.mp4": Buffer.from("<!doctype html><script>alert(1)</script>"), "b.mov": Buffer.from("MZ\u0090 a program of some kind"), "c.mp3": Buffer.from("OggS\u0000 a sound of another kind"), "d.mp4": ftyp("heic"), "e.wav": Buffer.from("RIFF0000AVI LIST") };
    for (const [name, body] of Object.entries(lies)) expect([name, await brings(key, name, body)]).toMatchObject([name, { status: 415, json: { error: "type" } }]);
  });

  it("of video and sound may be 500 MB, and never fill the owner's drive", async () => {
    const { key } = await guest();
    const mov = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypqt  ", "latin1"), Buffer.alloc(26 * 1024 ** 2, 1)]);
    const answers = (length: number) => new Promise<number>((resolve) => {
      const req = call("POST", `${GUEST}files?name=a.mov`, { key, body: mov.subarray(0, 100), headers: { "content-length": String(length) } }, (res) => (resolve(res.statusCode!), req.destroy()), () => {});
    });
    const GB = 1024 ** 3;
    const free = (bytes: number) => vi.mocked(statfs).mockResolvedValue({ bavail: bytes / 4096, bsize: 4096 } as never);
    expect(await answers(500 * 1024 ** 2 + 1)).toBe(413);
    free(10 * GB + mov.length);
    expect((await brings(key, "a.mov", mov)).status).toBe(200);
    free(10 * GB + mov.length - 4096);
    expect(await brings(key, "a.mov", mov)).toMatchObject({ status: 429, json: { error: "busy" } });
    expect(readdirSync(join(roomFilesRoot(), roomId))).toHaveLength(1);
    // a photo comes in on a nearly full drive, as ever
    expect((await brings(key, "a.png", PNG)).status).toBe(200);
    // one on its way counts whole before its bytes are here
    free(10 * GB + 300 * 1024 ** 2);
    const half = call("POST", `${GUEST}files?name=b.mov`, { key, body: mov.subarray(0, 1000), headers: { "content-length": String(290 * 1024 ** 2) } }, () => {}, () => {});
    await until(() => readdirSync(join(roomFilesRoot(), roomId)).length === 3);
    expect((await brings(key, "c.mov", mov)).status).toBe(429);
    half.destroy();
    await until(() => readdirSync(join(roomFilesRoot(), roomId)).length === 2);
    expect((await brings(key, "c.mov", mov)).status).toBe(200);
  });

  it("stop on their way when the guest is removed or the link ends", async () => {
    const folder = join(roomFilesRoot(), roomId);
    const coming = () => (existsSync(folder) ? readdirSync(folder).length : 0);
    for (const end of [(id: string) => putVisitorOut(roomId, id), () => endVisitors(roomId)]) {
      const { key, id } = await guest();
      let over = false;
      call("POST", `${GUEST}files?name=a.mov`, { key, body: Buffer.concat([Buffer.from("\0\0\0\x18ftypqt  "), Buffer.alloc(9_000)]), headers: { "content-length": "9000000" } }, () => {}, () => { over = true; });
      await until(() => coming() === 1);
      end(id);
      await until(() => over && coming() === 0);
    }
  });

  it("play from an address without the key, piece by piece, for six hours and no longer than the guest may read", async () => {
    const SOUND = Buffer.concat([Buffer.from("RIFF0000WAVEfmt "), Buffer.alloc(5_000, 5)]);
    const old = await hostShares("old.wav", SOUND);
    const [kim, lee] = [await guest("Kim"), await guest("Lee")];
    const shown = await hostShares("new.wav", SOUND);
    const unsent = (await brings(lee.key, "unsent.wav", SOUND)).json.file.id;
    const play = (key: string, id: string) => ask("POST", `${GUEST}files/${id}/play`, { key });
    for (const id of [old.file.id, unsent, "a".repeat(24)]) expect([id, (await play(kim.key, id)).status]).toEqual([id, 404]);
    const { url } = (await play(kim.key, shown.file.id)).json;
    expect(url).toMatch(/^\/room\/v1\/guest\/get\/[A-Za-z0-9_-]{43}$/);
    expect((await play(kim.key, shown.file.id)).json.url).toBe(url);
    expect((await play(lee.key, shown.file.id)).json.url).not.toBe(url);
    expect((await ask("POST", `${GUEST}files/${shown.file.id}/open`, { key: kim.key })).json.url).not.toBe(url);
    const piece = await ask("GET", url, { headers: { range: "bytes=16-19" } });
    expect([piece.status, piece.body]).toEqual([206, Buffer.alloc(4, 5)]);
    expect(piece.headers).toMatchObject({ "content-type": "audio/wav", "content-range": `bytes 16-19/${SOUND.length}`, "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox", "cache-control": "no-store" });
    stopClock();
    setTestTime(Date.now() + 6 * 60 * 60_000 - 1_000);
    expect((await ask("GET", url)).status).toBe(200);
    setTestTime(Date.now() + 2_000);
    expect((await ask("GET", url)).status).toBe(404);
    const again = (await play(kim.key, shown.file.id)).json.url;
    expect((await ask("GET", again)).status).toBe(200);
    putVisitorOut(roomId, kim.id);
    expect((await ask("GET", again)).status).toBe(404);
    expect((await play(kim.key, shown.file.id)).status).toBe(401);
    const others = (await play(lee.key, shown.file.id)).json.url;
    endVisitors(roomId);
    expect((await ask("GET", others)).status).toBe(404);
  });

  it("stop at 25 MB a picture, at a flood and at 3 GB a day", async () => {
    stopClock();
    const { key, id } = await guest();
    const big = Buffer.concat([PNG, Buffer.alloc(25 * 1024 ** 2)]);
    expect(await brings(key, "big.png", big)).toMatchObject({ status: 413, json: { error: "too-big" } });
    expect(await ask("POST", `${GUEST}files?name=big.png`, { key, body: big, headers: { "transfer-encoding": "chunked" } })).toMatchObject({ status: 413, json: { error: "too-big" } });
    expect((await brings(key, "fits.png", big.subarray(0, 25 * 1024 ** 2))).status).toBe(200);
    const other = store.createGroup("Other", [], false, undefined, undefined, { roomId: createPeopleOnlyRoom("Other").id }) as HostedGroup;
    const add = (room: string, bytes: number, at: number) => roomsDatabase().prepare("INSERT INTO room_files (room_id, id, owner, upload_id, name, type, bytes, sha256, at) VALUES (?, ?, ?, ?, 'x', 'image/png', ?, 'x', ?)").run(room, String(++uploads).padStart(24, "0"), id, String(uploads).padStart(24, "u"), bytes, at);
    add(other.hosted.roomId, 3071 * 1024 ** 2, Date.now());
    add(roomId, 3071 * 1024 ** 2, Date.now() - 25 * 60 * 60_000);
    expect((await brings(key, "a.png", PNG)).status).toBe(200);
    add(roomId, 3047 * 1024 ** 2 - 2 * PNG.length, Date.now());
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
    stopClock();
    setTestTime(Date.now() + 2 * 60_000 + 1);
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

  it("catches a viewer up on a deletion even when the newer lines replace its whole page", async () => {
    const { key } = await guest();
    const { file, line } = await hostShares("menu.png", PNG);
    await deleteRoomFile(roomId, file.id);
    for (let i = 0; i < 201; i++) appendRoomEntry(roomId, { author: line.author, text: String(i) });
    const back = await page(key, line.seq);
    expect(opened(back).reset).toBe(true);
    hostSays("back");
    await until(() => lines(back).length === 1);
    expect(back.frames).toContainEqual({ kind: "deleted", files: [file.id] });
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
    expect([back.reset, back.lines, back.pictures]).toEqual([false, [], { [line.seq]: shown.files }]);
    const both = async (id: string) => [(await ask("GET", `${GUEST}files/${id}`, { key })).status, (await ask("POST", `${GUEST}files/${id}/open`, { key })).status];
    expect([await both(old), await both(notes), await both(layout)]).toEqual([[404, 404], [404, 404], [200, 200]]);
    await deleteRoomFile(roomId, layout);
    unlinkRoomFile(store, group, layout);
    await until(() => !lines(open).at(-1)!.files);
    expect(await both(layout)).toEqual([404, 404]);
    const refreshed = opened(await page(key, line.seq));
    expect([refreshed.lines, refreshed.pictures]).toEqual([[], {}]);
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

describe("a guest's reactions", () => {
  const reacts = (key: string, lineId: string, emoji = "👍", on: unknown = true) => ask("POST", `${GUEST}react`, { key, body: { lineId, emoji, on } });
  const marks = (from: Page) => from.frames.flatMap((frame) => (frame.kind === "marks" ? [frame] : []));
  const by = (id: string, name: string, kind = "visitor") => ({ kind, id, name });

  it("reach every open page live, are taken back, and stand once however often they are sent", async () => {
    const kim = await guest();
    const lee = await guest("Lee");
    const line = botSays("Which one?");
    const open = await page(lee.key, undefined, 0);
    const older = await page(lee.key);
    await until(() => marks(open).length === 1);
    expect(marks(open)).toEqual([{ kind: "marks", reset: true, lines: [] }]);
    for (let time = 0; time < 2; time++) expect(await reacts(kim.key, line.id)).toMatchObject({ status: 200, json: { ok: true } });
    await reacts(lee.key, line.id);
    await reacts(kim.key, line.id, "👍", false);
    await reacts(kim.key, line.id, "👍", false);
    const row = store.messagesFor(group.threadId).at(-1)!;
    store.toggleReaction(group.threadId, row.id, "🔥", "user");
    await until(() => marks(open).length === 5);
    expect(marks(open).slice(1).map(({ lines }) => lines)).toEqual([
      [{ id: line.id, marks: [{ emoji: "👍", by: by(kim.id, "Kim") }] }],
      [{ id: line.id, marks: [{ emoji: "👍", by: by(kim.id, "Kim") }, { emoji: "👍", by: by(lee.id, "Lee") }] }],
      [{ id: line.id, marks: [{ emoji: "👍", by: by(lee.id, "Lee") }] }],
      [{ id: line.id, marks: [{ emoji: "🔥", by: by("host", "Edward", "host") }, { emoji: "👍", by: by(lee.id, "Lee") }] }],
    ]);
    expect(showRow).toHaveBeenCalledTimes(3);
    expect(windowRow(row).visitorMarks).toEqual([{ emoji: "👍", id: lee.id, name: "Lee" }]);
    expect(marks(older)).toEqual([]);
  });

  it("are whole again after a cut line, a reload and a look further up", async () => {
    const kim = await guest();
    const lines = Array.from({ length: 60 }, (_, at) => hostSays(`line ${at}`));
    const [first, last] = [lines[0]!, lines.at(-1)!];
    for (const line of [first, last]) await reacts(kim.key, line.id);
    const mark = [{ emoji: "👍", by: by(kim.id, "Kim") }];
    const seen = async (after?: number, from = 0) => {
      const open = await page(kim.key, after, from);
      await until(() => marks(open).length === 1);
      return marks(open)[0]!.lines;
    };
    expect(await seen()).toEqual([{ id: last.id, marks: mark }]);
    expect(await seen(last.seq, last.seq - 5)).toEqual([{ id: last.id, marks: mark }]);
    expect(await seen(last.seq, first.seq)).toEqual([{ id: first.id, marks: mark }, { id: last.id, marks: mark }]);
    expect((await ask("GET", `${GUEST}lines?before=${lines[10]!.seq}`, { key: kim.key })).json.marks).toEqual([{ id: first.id, marks: mark }]);
    await reacts(kim.key, last.id, "👍", false);
    expect(await seen(last.seq, last.seq - 5)).toEqual([]);
    close();
    up();
    expect(await seen(last.seq, first.seq)).toEqual([{ id: first.id, marks: mark }]);
  });

  it("go on no line from before the link, and tell nothing of it", async () => {
    const old = hostSays("the old price list");
    store.toggleReaction(group.threadId, store.messagesFor(group.threadId)[0]!.id, "👎", "user");
    const { key } = await guest();
    hostSays("welcome");
    const open = await page(key, undefined, 0);
    const [before, unknown] = [await reacts(key, old.id), await reacts(key, "no-such-line")];
    expect([before.status, before.body.toString()]).toEqual([404, unknown.body.toString()]);
    expect(unknown.status).toBe(404);
    store.toggleReaction(group.threadId, store.messagesFor(group.threadId)[0]!.id, "🔥", "user");
    hostSays("next");
    await until(() => lines(open).length === 1);
    expect(marks(open)).toEqual([{ kind: "marks", reset: true, lines: [] }]);
    expect(JSON.stringify(open.frames)).not.toContain(old.id);
    expect(roomVisitorMarks(roomId).size).toBe(0);
  });

  it("are each guest's own, and end with the seat and the link", async () => {
    const kim = await guest();
    const lee = await guest("Lee");
    const line = hostSays("hello");
    await reacts(kim.key, line.id);
    expect((await reacts(lee.key, line.id, "👍", false)).status).toBe(200);
    expect(roomVisitorMarks(roomId).get(line.id)).toHaveLength(1);
    putVisitorOut(roomId, lee.id);
    expect((await reacts(lee.key, line.id)).status).toBe(401);
    endVisitors(roomId);
    expect((await reacts(kim.key, line.id, "👍", false)).status).toBe(401);
    expect(roomVisitorMarks(roomId).get(line.id)).toEqual([{ emoji: "👍", id: kim.id, name: "Kim" }]);
  });

  it("are one of the set, and stop at a flood", async () => {
    stopClock();
    const { key } = await guest();
    const line = hostSays("hello");
    for (const emoji of ["", "yes", "🧠", "👍👍", 7, null, ["👍"]]) expect([emoji, (await reacts(key, line.id, emoji as string)).status]).toEqual([emoji, 400]);
    for (const on of [null, "yes", 1, {}]) expect((await reacts(key, line.id, "👍", on)).status).toBe(400);
    for (let time = 0; time < 60; time++) expect((await reacts(key, line.id, "👍", time % 2 === 0)).status).toBe(200);
    expect(await reacts(key, line.id)).toMatchObject({ status: 429, json: { error: "busy" } });
    expect((await says(key, "still here")).status).toBe(200);
  });

  it("reach a teammate's PC beside the team's own, with the guest's name", async () => {
    const { key, id } = await guest();
    const mina = await member();
    const line = botSays("Which one?");
    const heard: any[] = [];
    const hears = () => new Promise<void>((resolve, reject) => {
      call("GET", `/room/v1/rooms/${roomId}/stream?after=0`, { key: mina.key }, (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (chunk: string) => {
          text += chunk;
          const parts = text.split("\n\n");
          text = parts.pop()!;
          for (const part of parts) if (part.startsWith("data: ")) heard.push(JSON.parse(part.slice(6)));
          resolve();
        }).on("error", () => {});
      }, reject);
    });
    const of = (kind: string) => heard.filter((frame) => frame.kind === kind);
    await hears();
    await reacts(key, line.id);
    await until(() => of("visitorMarks").some(({ lines }) => lines.length));
    const mark = { id: line.id, marks: [{ emoji: "👍", id, name: "Kim" }] };
    expect(of("visitorMarks").at(-1)!.lines).toEqual([mark]);
    expect(of("reactions").flatMap(({ lines }) => lines)).toEqual([]);
    heard.length = 0;
    await hears();
    await until(() => of("visitorMarks").some(({ lines }) => lines.length));
    expect(of("visitorMarks").flatMap(({ lines }) => lines)).toEqual([mark]);
  });

  it("are never a yes: no bot wakes, no card closes, no prompt changes by a letter", async () => {
    const scout = store.patchBot(store.createBot().id, { name: "Scout" })!;
    store.patchGroup(group.id, { memberIds: [scout.id] });
    const { key } = await guest();
    const plan = botSays("Shall I send the mail to everybody?");
    const row = store.messagesFor(group.threadId).at(-1)!;
    const card = store.appendMessage(group.threadId, { role: "bot", kind: "options", from: { botId: scout.id, name: "Scout" }, card: { title: "Send it?", subtitle: "", options: ["Yes", "No"] } } as never)!;
    // the same words in the bot's own chat, where a member's 👎 starts a turn
    const own = store.appendMessage(scout.threadId, { role: "bot", kind: "text", text: plan.text, roomEntryId: plan.id } as never)!;
    const wake = vi.fn();
    const reacted = createReactionWake({ store, sideThreads: () => new Set(), busy: () => false, wake });
    store.onChange((change) => change.type === "message.patch" && reacted(change.threadId, change.message, change.message.reactions?.at(-1)?.emoji ?? "", change.message.reactions?.at(-1)?.by ?? ""));
    const prompts = () => [group.threadId, scout.threadId].map((threadId) => {
      const messages = store.messagesFor(threadId);
      return [composeUserTurnPrompt("Go on.", { messages }), userTurnReactionKeys({ messages }), messages.map((message) => formatReactionAnnotation(message)), JSON.stringify(messages)];
    });
    const before = prompts();
    const changes = vi.fn();
    store.onChange(changes);
    for (const emoji of ["👍", "👎", "🚀"]) expect((await reacts(key, plan.id, emoji)).status).toBe(200);
    expect(prompts()).toEqual(before);
    expect(JSON.stringify(before)).not.toMatch(/👍|👎|🚀/);
    expect([changes, sendTurn, alert, wake].map((spy) => spy.mock.calls.length)).toEqual([0, 0, 0, 0]);
    expect(store.messagesFor(group.threadId).find(({ id }) => id === card.id)?.card?.answered).toBeUndefined();
    expect(roomAsks(roomId, ["held", "queued", "running", "done"])).toEqual([]);
    // the same marks from the owner do count, so this would see a guest's
    store.toggleReaction(scout.threadId, own.id, "👎", "user");
    store.toggleReaction(group.threadId, row.id, "👍", "user");
    expect(wake).toHaveBeenCalledTimes(1);
    expect(prompts()[0]![0]).toContain("👍");
    expect(prompts()[1]![0]).toContain("👎");
  });
});

describe("the guest's Media tab", () => {
  const list = (key: string, kind = "photos", before = "") => ask("GET", `${GUEST}media?kind=${kind}${before && "&before=" + before}`, { key });
  const thumb = (key: string, id: string) => ask("GET", `${GUEST}thumb/${id}`, { key });

  it("skips a picture from before the link, even when the chat has older lines", async () => {
    const { file } = await hostShares("before.png", PNG);
    const { key } = await guest();
    for (let i = 0; i < 52; i++) hostSays("hello");
    expect(opened(await page(key)).state).not.toHaveProperty("media");
    expect((await list(key)).json).toEqual({ rows: [], more: false });
    expect((await thumb(key, file.id)).status).toBe(404);
  });

  it("finds files beyond the chat, newest first, including a guest's and a bot's", async () => {
    const { key } = await guest();
    const { line } = await hostShares("first.png", PNG);
    const file = (await brings(key, "my.pdf", PDF)).json.file;
    await says(key, "here", { fileIds: [file.id] });
    const bot = botSays("![Sign](C:/Acme/sign.png)");
    const sign = await saveRoomStream(Readable.from([PNG]), PNG.length, roomId, { owner: "host", name: "sign.png", uploadId: "bot-upload-the-sign" });
    linkRoomFiles(store, group, bot, { "C:/Acme/sign.png": sign });
    for (let i = 0; i < 52; i++) hostSays("hello");
    expect(opened(await page(key)).state).toMatchObject({ media: true });
    const recent = await list(key);
    expect(recent.json).toMatchObject({ rows: [{ seq: bot.seq, files: [{ name: "sign.png" }] }, { seq: line.seq }], more: false });
    expect(recent.body.toString()).not.toMatch(/sha256|Acme|owner|text/);
    expect((await list(key, "photos", String(bot.seq))).json.rows).toMatchObject([{ seq: line.seq }]);
    expect((await list(key, "files")).json.rows).toMatchObject([{ files: [file] }]);
    await deleteRoomFile(roomId, line.files![0]!.id);
    expect((await list(key)).json.rows).toHaveLength(1);
    expect((await thumb(key, file.id)).status).toBe(404);
  });

  it("refuses a removed guest", async () => {
    const { key, id } = await guest();
    const { file } = await hostShares("first.png", PNG);
    putVisitorOut(roomId, id);
    expect([(await list(key)).status, (await thumb(key, file.id)).status]).toEqual([401, 401]);
  });

  it("refuses an ended link", async () => {
    const { key } = await guest();
    const { file } = await hostShares("first.png", PNG);
    endVisitors(roomId);
    expect([(await list(key)).status, (await thumb(key, file.id)).status]).toEqual([401, 401]);
  });

  it("checks another guest's key against their own link", async () => {
    const kim = await guest();
    const { file } = await hostShares("first.png", PNG);
    putVisitorOut(roomId, (await guest("Lee")).id);
    const park = await guest("Park");
    expect((await list(kim.key)).json.rows).toHaveLength(1);
    expect((await list(park.key)).json.rows).toHaveLength(0);
    expect((await thumb(park.key, file.id)).status).toBe(404);
  });
});

describe("a page in the guest's pane", () => {
  const html = Buffer.from("<!doctype html><h1>Harbor Cafe</h1>");
  const open = (key: string, id: string) => ask("POST", `${GUEST}files/${id}/page`, { key });
  const address = async (key: string, id: string) => {
    const result = await open(key, id);
    expect(result.status).toBe(200);
    expect(result.json.url).toMatch(/^\/room\/v1\/guest\/page\/[A-Za-z0-9_-]{43}\/$/);
    expect(result.json.url).not.toContain(key);
    return result.json.url as string;
  };

  it("only opens HTML files since this guest's link", async () => {
    const old = await hostShares("old.html", html);
    const { key } = await guest();
    const text = await hostShares("notes.txt", html);
    const picture = await hostShares("picture.html", PNG);
    for (const { file } of [old, text, picture]) expect((await open(key, file.id)).status).toBe(404);
    const { file } = await hostShares("menu.htm", html);
    const url = await address(key, file.id);
    const shown = await ask("GET", url);
    expect([shown.status, shown.body.toString()]).toEqual([200, html.toString()]);
    expect(shown.headers).toMatchObject({ "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" });
    const policy = String(shown.headers["content-security-policy"]);
    for (const rule of ["sandbox allow-scripts;", "default-src data:", "connect-src 'none'", "frame-src 'none'", "form-action 'none'"]) expect(policy).toContain(rule);
    expect(policy).not.toContain("allow-same-origin");
    for (const other of [url.slice(0, -1), url + "extras", url.replace("/page/", "/get/").slice(0, -1)]) expect((await ask("GET", other)).status).toBe(404);
    const get = (await ask("POST", `${GUEST}files/${file.id}/open`, { key })).json.url;
    expect((await ask("GET", get.replace("/get/", "/page/") + "/")).status).toBe(404);
  });

  it.each(["removed guest", "ended link", "deleted page"])("checks again at the old address for a %s", async (why) => {
    const { key, id } = await guest();
    const { file } = await hostShares("today.html", html);
    const url = await address(key, file.id);
    expect((await ask("GET", url)).status).toBe(200);
    if (why === "removed guest") putVisitorOut(roomId, id);
    else if (why === "ended link") endVisitors(roomId);
    else await deleteRoomFile(roomId, file.id);
    expect((await ask("GET", url)).status).toBe(404);
    expect((await open(key, file.id)).status).toBe(why === "deleted page" ? 404 : 401);
  });

  it("refuses another guest's key and an HTML file from before their link", async () => {
    const kim = await guest();
    const { file } = await hostShares("today.html", html);
    const url = await address(kim.key, file.id);
    putVisitorOut(roomId, (await guest("Lee")).id);
    const park = await guest("Park");
    expect((await open(park.key, file.id)).status).toBe(404);
    expect((await ask("GET", url, { key: park.key })).status).toBe(404);
  });

  it("shows a bot's packed page, without sharing its other links", async () => {
    const { key } = await guest();
    const entry = botSays("[Menu](C:/Acme/menu.html)");
    const file = await saveRoomStream(Readable.from([html]), html.length, roomId, { owner: "host", name: "menu.html", uploadId: "bot-upload-the-page" });
    linkRoomFiles(store, group, entry, { "C:/Acme/menu.html": file });
    expect(opened(await page(key)).lines[0]!.files).toMatchObject([{ id: file.id, name: file.name }]);
    expect((await ask("GET", await address(key, file.id))).body).toEqual(html);
  });
});

describe("a copy of a project's page", () => {
  const href = "http://localhost:5173/menu";
  const draw = vi.fn(async () => ["<p>", { text: "Today" }, "</p>"]);
  const turn = (line: RoomEntry, changed = false, cwd = "/menu") => visitorTurn(roomId, "scout", cwd, [line.id], changed, draw);
  const previews = async (key: string) => opened(await page(key)).state.previews ?? [];
  const open = (key: string, id: string) => ask("POST", `${GUEST}files/${id}/page`, { key });

  beforeEach(() => { draw.mockClear(); });

  it("does no work for a line before the link, a person or another PC", async () => {
    const old = botSays(href);
    const { key } = await guest();
    await turn(old);
    await turn(hostSays(href));
    await turn(botSays(href, { author: { kind: "bot", id: "scout", name: "Scout", owner: "mina" } }));
    await turn(botSays(href, { unshared: true }));
    expect(draw).not.toHaveBeenCalled();
    expect(await previews(key)).toEqual([]);
  });

  it("copies once before anyone joins, and masks the drawn words before serving them", async () => {
    link();
    draw.mockResolvedValueOnce(["<p>", { text: "owner@example.org C:/Users/Ed" }, "<b>", { text: "ward/BigCorp/report.txt" }, "</b></p><p>", { text: "sk-" }, "<b>", { text: "ABCDEFGHIJKLMNOPQRSTUVWXYZ123456789" }, "</b></p>"]);
    await turn(botSays(href));
    const { key } = await guest();
    const other = await guest("Jay");
    const [preview] = await previews(key);
    expect(preview).toMatchObject({ href, at: expect.any(Number) });
    const url = (await open(key, preview!.id)).json.url;
    const got = await ask("GET", url);
    expect(got.status).toBe(200);
    expect(got.body.toString()).toContain("report.txt");
    expect(got.body.toString()).not.toMatch(/owner|Edward|BigCorp|ABCDEFGH/);
    expect((await ask("GET", url, { key: other.key })).status).toBe(404);
    expect(draw).toHaveBeenCalledTimes(1);
    putVisitorOut(roomId, other.id);
    await turn(botSays(href), true);
    expect(draw).toHaveBeenCalledTimes(1);
    expect((await ask("GET", url)).status).toBe(404);
    expect(await previews(key)).toEqual([]);
  });

  it("keeps a good copy after a failed refresh and refreshes only a changed project", async () => {
    const { key } = await guest();
    await turn(botSays(href));
    const first = await previews(key);
    await turn(botSays("Just a question"));
    await turn(botSays("Changed another project"), true, "/other");
    expect(draw).toHaveBeenCalledTimes(1);
    draw.mockRejectedValueOnce(new Error("no preview"));
    await turn(botSays("Changed"), true);
    expect(await previews(key)).toEqual(first);
    await turn(botSays("Changed again"), true);
    expect(draw).toHaveBeenCalledTimes(3);
  });

  it("drops an unfinished copy when the guest link ends, even if another opens", async () => {
    const { key } = await guest();
    let finish!: (drawing: (string | { text: string })[]) => void;
    draw.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const line = botSays(href);
    const work = turn(line);
    expect(await previews(key)).toMatchObject([{ href, preparing: true }]);
    endVisitors(roomId);
    const next = await guest("Jay");
    finish(["<p>Old</p>"]);
    await work;
    await turn(line, true);
    expect(await previews(next.key)).toEqual([]);
    expect(draw).toHaveBeenCalledTimes(1);
  });

  it("prefers the HTML the bot shared with the address", async () => {
    const { key } = await guest();
    const line = botSays(`${href} [Menu](D:/Acme/menu.html)`);
    const id = await lands(line, "menu.html", Buffer.from("<h1>Lunch</h1>"));
    await turn(line);
    expect(await previews(key)).toMatchObject([{ href, id }]);
    expect(draw).not.toHaveBeenCalled();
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
        "frame-src": `${ORIGIN}${GUEST}page/`,
        "default-src": "'none'", "script-src": "'self'", "style-src": "'self'", "img-src": "'self' blob: data:", "media-src": "'self'", "font-src": "'self'", "connect-src": "'self'", "base-uri": "'none'", "form-action": "'none'", "object-src": "'none'", "frame-ancestors": "'none'",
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
