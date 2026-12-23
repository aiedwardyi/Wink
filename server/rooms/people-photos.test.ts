// Each person's Settings photo in a group's People list: the host keeps one small copy per person
// and the group frame names only its version.
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "../config.ts";
import { Store } from "../store.ts";
import { closeAsksDb, configureRoomAsks, type HostedGroup } from "./asks.ts";
import { addPerson, closeRoomsDb, createRoom, setPersonPortrait } from "./db.ts";
import { configureRoomDoor, handleRoomDoor } from "./door.ts";
import { hostedRoomView } from "./guards.ts";
import { closeInvitesDb, createInvite } from "./invites.ts";
import { roomPhotoRoute, type PhotoDeps } from "./photos.ts";
import { portraitVersion } from "./portrait.ts";
import { removeTestData } from "../testing/test-home.ts";

const HOST = "abcdefghijklmnop.wink.test";
const PORTRAIT = "data:image/webp;base64,UklGRk4AAABXRUJQVlA4IEIAAADQAwCdASpAAEAAPm02mEkkIyKhIggAgA2JaQB2AAAgbqagCvELcgAA/vkd2//+QH/+QH/+QH/8gP/+IXeyAwAAAAA=";
/** Another real-looking 64 px WebP: the same header, one picture byte changed. */
const OTHER = (() => {
  const bytes = Buffer.from(PORTRAIT.split(",")[1]!, "base64");
  bytes[60] = bytes[60]! ^ 0x5a;
  return `data:image/webp;base64,${bytes.toString("base64")}`;
})();
const webp = (portrait: string) => Buffer.from(portrait.split(",")[1]!, "base64");

let server: Server;
let port = 0;
let store: Store;
let group: HostedGroup;
let avatar: string | undefined;

type Reply = { status: number; body: any };

function call(path: string, method: string, key?: string, body?: unknown): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: HOST, "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) };
    const req = request({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed: unknown = text;
        try {
          parsed = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode ?? 0, body: parsed });
      });
    });
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function join(name: string): Promise<{ key: string; id: string }> {
  const { invite, secret } = createInvite(group.hosted.roomId, name, ["Edward", "Wink"]);
  const res = await call("/room/v1/join", "POST", undefined, { code: `wkr1:${HOST}:${invite.id}.${secret}` });
  expect(res.status).toBe(200);
  return { key: res.body.key, id: res.body.person.id };
}

const room = (path: string) => `/room/v1/rooms/${group.hosted.roomId}/${path}`;
const state = async (key: string) => (await call(room("snapshot"), "GET", key)).body.state;
const local = (deps: Partial<PhotoDeps> = {}) => ({ joined: { photo: vi.fn(async () => null) }, avatar: () => avatar, hostChanged: vi.fn(), bot: (id: string) => store.bot(id), botChanged: vi.fn(), ...deps });
const localGet = (personId: string, v: string, deps = local()) => roomPhotoRoute("GET", `/api/room-photos/${group.hosted.roomId}/${personId}`, new URLSearchParams({ v }), async () => ({}), deps);

beforeAll(async () => {
  server = createServer((req, res) => void handleRoomDoor(req, res, { host: HOST, peer: null }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  closeInvitesDb();
  closeAsksDb();
  closeRoomsDb();
  removeTestData(DATA_DIR);
  avatar = undefined;
  store = new Store(() => ({ instanceId: "fake", model: "m" }));
  const wink = store.patchBot(store.createBot().id, { name: "Wink", color: "purple" })!.id;
  group = store.createGroup("Team", [wink], false, undefined, undefined, { roomId: createRoom("Team").id }) as HostedGroup;
  configureRoomAsks({ store, hostName: () => "Edward", instance: () => null, dispatch: vi.fn(), stopTurn: vi.fn(async () => {}), endSession: vi.fn(async () => {}) });
  configureRoomDoor({ store, hostName: () => "Edward", hostAvatar: () => avatar });
});

afterEach(() => {
  server.closeAllConnections();
  configureRoomDoor(null);
  configureRoomAsks(null);
  closeInvitesDb();
  closeAsksDb();
  closeRoomsDb();
});

describe("people's Settings photos in a group", () => {
  it("keeps a member's photo on the host, names its version in the group state and serves the picture once asked", async () => {
    const peter = await join("Peter");
    const mina = await join("Mina");
    expect((await call(room("photo"), "POST", peter.key, { portrait: PORTRAIT })).status).toBe(200);
    const people = (await state(mina.key)).people;
    const photo = people.find((person: { id: string }) => person.id === peter.id).photo;
    expect(photo).toMatch(/^[\w-]{16}$/);
    expect(people.find((person: { id: string }) => person.id === mina.id)).not.toHaveProperty("photo");
    // only the version rides in the group state, never the picture
    expect(JSON.stringify(await state(mina.key))).not.toContain("UklGR");
    expect(await call(room(`photos/${peter.id}`), "GET", mina.key)).toEqual({ status: 200, body: { portrait: PORTRAIT } });
    expect((await call(room(`photos/${mina.id}`), "GET", peter.key)).status).toBe(404);
    // the host's own window reads the same version and loads the picture from this PC
    const view = hostedRoomView(group.hosted) as { people: Array<{ id: string; photo?: string }> };
    expect(view.people.find((person) => person.id === peter.id)?.photo).toBe(photo);
    expect(await localGet(peter.id, photo)).toEqual({ status: 200, image: webp(PORTRAIT) });
    expect(await localGet(peter.id, "x".repeat(16))).toMatchObject({ status: 404 });
  });

  it("sends a changed photo and a cleared one to everyone, each as a new version", async () => {
    const peter = await join("Peter");
    const mina = await join("Mina");
    const photoOf = async () => (await state(mina.key)).people.find((person: { id: string }) => person.id === peter.id).photo;
    await call(room("photo"), "POST", peter.key, { portrait: PORTRAIT });
    const first = await photoOf();
    expect((await call(room("photo"), "POST", peter.key, { portrait: OTHER })).status).toBe(200);
    const second = await photoOf();
    expect(second).toMatch(/^[\w-]{16}$/);
    expect(second).not.toBe(first);
    expect((await call(room(`photos/${peter.id}`), "GET", mina.key)).body).toEqual({ portrait: OTHER });
    expect((await call(room("photo"), "POST", peter.key, {})).status).toBe(200);
    expect(await photoOf()).toBeUndefined();
    expect((await call(room(`photos/${peter.id}`), "GET", mina.key)).status).toBe(404);
  });

  it("takes only a 64 px WebP, never a link or a large file", async () => {
    const peter = await join("Peter");
    const [prefix, data] = PORTRAIT.split(",") as [string, string];
    const bytes = Buffer.from(data, "base64");
    bytes[26] = 0;
    for (const portrait of ["/api/attachments/me.png", "https://example.test/me.webp", `${prefix},${bytes.toString("base64")}`, `${prefix},${"A".repeat(5_000)}`]) {
      expect((await call(room("photo"), "POST", peter.key, { portrait })).status).not.toBe(200);
    }
    expect((await state(peter.key)).people[0]).not.toHaveProperty("photo");
  });

  it("gives every person in a large group their photo while the group state stays small", async () => {
    const mina = await join("Mina");
    // the rest of a full group, each with their own photo, as the photo route keeps them
    const others = Array.from({ length: 98 }, (_, n) => addPerson(group.hosted.roomId, `Person ${n}`, ["Edward", "Wink"]));
    for (const [n, person] of others.entries()) setPersonPortrait(group.hosted.roomId, person.id, n % 2 ? OTHER : PORTRAIT, portraitVersion(n % 2 ? OTHER : PORTRAIT));
    expect((await call(room("photo"), "POST", mina.key, { portrait: PORTRAIT })).status).toBe(200);
    const shared = await state(mina.key);
    expect(shared.people).toHaveLength(99);
    expect(shared.people.filter((person: { photo?: string }) => person.photo)).toHaveLength(99);
    // a version is 16 characters: 99 photos add under 3 KB to the frame, never 99 pictures
    expect(JSON.stringify(shared).length).toBeLessThan(12 * 1024);
    for (const person of [others[0]!, others[1]!, others[97]!]) {
      expect((await call(room(`photos/${person.id}`), "GET", mina.key)).body.portrait).toMatch(/^data:image\/webp;base64,UklGR/);
    }
  });

  it("shows the host's photo only while their Settings photo is the one it was made from", async () => {
    const mina = await join("Mina");
    avatar = "/api/attachments/me.png";
    const deps = local();
    const post = (body: unknown) => roomPhotoRoute("POST", "/api/room-photos/host", new URLSearchParams(), async () => body, deps);
    expect(await post({ source: "/api/attachments/old.png", portrait: PORTRAIT })).toMatchObject({ status: 409 });
    expect(await post({ source: avatar, portrait: "/api/attachments/me.png" })).toMatchObject({ status: 400 });
    expect(await post({ source: avatar, portrait: PORTRAIT })).toEqual({ status: 200, body: { ok: true } });
    expect(deps.hostChanged).toHaveBeenCalledTimes(1);
    expect(await post({ source: avatar, portrait: PORTRAIT })).toEqual({ status: 200, body: { ok: true } });
    expect(deps.hostChanged).toHaveBeenCalledTimes(1);
    const hostPhoto = (await state(mina.key)).hostPhoto;
    expect(hostPhoto).toMatch(/^[\w-]{16}$/);
    expect((await call(room("photos/host"), "GET", mina.key)).body).toEqual({ portrait: PORTRAIT });
    // cleared in Settings: gone from the group at once, before any window sends a new one
    avatar = undefined;
    expect((await state(mina.key)).hostPhoto).toBeUndefined();
    expect((await call(room("photos/host"), "GET", mina.key)).status).toBe(404);
  });

});

describe("the host's bots' photos in a group", () => {
  const PHOTO = "/api/attachments/nbs.png";
  const NEXT = "/api/attachments/nbs-2.png";
  const post = (id: string, source: string, portrait: string, deps = local()) =>
    roomPhotoRoute("POST", `/api/room-photos/host/${id}`, new URLSearchParams(), async () => ({ source, portrait }), deps);
  const listed = async (key: string, id: string) => (await state(key)).bots.find((bot: { id: string }) => bot.id === id);

  it("names a bot's photo by its version in the group state and serves the picture to members only", async () => {
    const mina = await join("Mina");
    const nbs = group.memberIds[0]!;
    store.patchBot(nbs, { avatarUrl: PHOTO, avatarCrop: "circle" });
    const deps = local();
    expect(await post(nbs, PHOTO, PORTRAIT, deps)).toEqual({ status: 200, body: { ok: true } });
    expect(await post(nbs, PHOTO, PORTRAIT, deps)).toEqual({ status: 200, body: { ok: true } });
    expect(deps.botChanged).toHaveBeenCalledTimes(1);
    expect((await listed(mina.key, nbs)).photo).toBe(portraitVersion(PORTRAIT));
    const text = JSON.stringify(await state(mina.key));
    expect(text).not.toContain("UklGR");
    expect(text).not.toContain("/api/attachments/");
    expect(await call(room(`photos/${nbs}`), "GET", mina.key)).toEqual({ status: 200, body: { portrait: PORTRAIT } });
    expect((await call(room(`photos/${nbs}`), "GET", `wkg_${"A".repeat(43)}`)).status).toBe(401);
  });

  it("follows a changed photo, a switch to an icon and back, and a removed photo", async () => {
    const mina = await join("Mina");
    const nbs = group.memberIds[0]!;
    store.patchBot(nbs, { avatarUrl: PHOTO, avatarCrop: "circle", mascotStyle: "icon-11" });
    await post(nbs, PHOTO, PORTRAIT);
    // the window can send the new photo before the bot's own change is saved
    await post(nbs, NEXT, OTHER);
    expect((await listed(mina.key, nbs)).photo).toBe(portraitVersion(PORTRAIT));
    store.patchBot(nbs, { avatarUrl: NEXT });
    expect((await listed(mina.key, nbs)).photo).toBe(portraitVersion(OTHER));
    // a late copy of the old photo never replaces the one the bot shows
    await post(nbs, PHOTO, PORTRAIT);
    expect((await listed(mina.key, nbs)).photo).toBe(portraitVersion(OTHER));
    store.patchBot(nbs, { avatarCrop: "mascot" });
    expect(await listed(mina.key, nbs)).toMatchObject({ mascotStyle: "icon-11" });
    expect(await listed(mina.key, nbs)).not.toHaveProperty("photo");
    expect((await call(room(`photos/${nbs}`), "GET", mina.key)).status).toBe(404);
    store.patchBot(nbs, { avatarCrop: "circle" });
    expect((await listed(mina.key, nbs)).photo).toBe(portraitVersion(OTHER));
    store.patchBot(nbs, { avatarUrl: undefined });
    expect(await listed(mina.key, nbs)).not.toHaveProperty("photo");
  });

  it("tells the host's window which bots' photos of now it holds a copy of", async () => {
    const nbs = group.memberIds[0]!;
    const held = async () => await roomPhotoRoute("GET", "/api/room-photos/host", new URLSearchParams(), async () => ({}), local());
    const holds = (photos: Record<string, string>) => ({ status: 200, body: { held: photos } });
    store.patchBot(nbs, { avatarUrl: PHOTO, avatarCrop: "circle" });
    expect(await held()).toEqual(holds({}));
    await post(nbs, PHOTO, PORTRAIT);
    expect(await held()).toEqual(holds({ [nbs]: PHOTO }));
    store.patchBot(nbs, { avatarUrl: NEXT });
    expect(await held()).toEqual(holds({}));
    await post(nbs, NEXT, OTHER);
    expect(await held()).toEqual(holds({ [nbs]: NEXT }));
    store.patchBot(nbs, { hidden: true });
    expect(await held()).toEqual(holds({}));
    store.patchBot(nbs, { hidden: false, avatarCrop: "mascot" });
    expect(await held()).toEqual(holds({}));
  });

  it("serves no photo of a hidden bot, a bot outside the group or a bad picture", async () => {
    const mina = await join("Mina");
    const nbs = group.memberIds[0]!;
    const other = store.patchBot(store.createBot().id, { name: "Private", avatarUrl: PHOTO, avatarCrop: "circle" })!.id;
    store.patchBot(nbs, { avatarUrl: PHOTO, avatarCrop: "circle" });
    expect(await post(nbs, PHOTO, "/api/attachments/nbs.png")).toMatchObject({ status: 400 });
    expect(await post("no-such-bot", PHOTO, PORTRAIT)).toMatchObject({ status: 404 });
    for (const id of [nbs, other]) expect(await post(id, PHOTO, PORTRAIT)).toMatchObject({ status: 200 });
    expect((await call(room(`photos/${other}`), "GET", mina.key)).status).toBe(404);
    expect((await call(room(`photos/${nbs}`), "GET", mina.key)).status).toBe(200);
    store.patchBot(nbs, { hidden: true });
    expect((await call(room(`photos/${nbs}`), "GET", mina.key)).status).toBe(404);
  });
});
