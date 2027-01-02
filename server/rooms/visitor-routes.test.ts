import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ServerResponse } from "node:http";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { GUEST_LINKS_PER_PC, linkTag, type GuestLinkName } from "../../shared/relay-protocol.ts";
import { VISITOR_LINK_RE, type VisitorLinkView } from "../../shared/visitors.ts";
import { DATA_DIR } from "../config.ts";
import { Store } from "../store.ts";
import { deferred } from "../testing/fragile.ts";
import { removeTestData } from "../testing/test-home.ts";
import { closeRoomsDb, createRoom, roomsDatabase } from "./db.ts";
import { closeInvitesDb } from "./invites.ts";
import { guestLinkRoute, manageGuestLink, type ShortLinks } from "./visitor-routes.ts";
import { addVisitor, makeVisitorLink, nameVisitorLink, openLinkNames, unnameVisitorLink, visitorByKey, visitorsSince } from "./visitors.ts";

const HOST = "abcdefghijklmnop.wink.test";

let store: Store;
let relay: string | null;
let working: boolean;
let shortLinks: ShortLinks | undefined;
let wanted: unknown;

const close = () => {
  closeInvitesDb();
  closeRoomsDb();
};

beforeEach(() => {
  close();
  removeTestData(DATA_DIR);
  store = new Store(() => ({ instanceId: "fake", model: "m" }));
  relay = HOST;
  working = false;
  shortLinks = undefined;
  wanted = undefined;
});
afterEach(close);

const crew = () => store.createGroup("Crew", [store.createBot().id]);

async function ask(method: string, path: string, botCaller = false, client?: Parameters<typeof guestLinkRoute>[3]["client"]) {
  const res = { writeHead: vi.fn(), end: vi.fn() };
  const handled = await guestLinkRoute(res as unknown as ServerResponse, method, path, { store, hostName: () => "Edward", relayHost: () => relay, groupIsWorking: () => working, botCaller, client, short: shortLinks, body: async () => (wanted === undefined ? {} : typeof wanted === "object" ? wanted : { name: wanted }) });
  return handled ? { status: res.writeHead.mock.calls[0]![0] as number, body: JSON.parse(res.end.mock.calls[0]![0]) as VisitorLinkView & { error?: string } } : null;
}

const OFF = { status: 200, body: { on: false, guests: [] } };

it("forwards a joined group's link actions to the host's PC", async () => {
  const path = "/api/joined/rooms/r1/guest-link";
  const client = { guestLink: vi.fn(async () => ({ ok: true as const, value: OFF.body })) };
  for (const method of ["GET", "POST", "PATCH", "DELETE"]) {
    expect((await ask(method, path, true, client))?.status).toBe(403);
    expect(await ask(method, path, false, client)).toEqual(OFF);
  }
  expect((await ask("DELETE", path + "/visitor-one", true, client))?.status).toBe(403);
  expect((await ask("POST", path + "/visitor-one", false, client))?.status).toBe(404);
  expect(await ask("DELETE", path + "/visitor-one", false, client)).toEqual(OFF);
  expect(client.guestLink.mock.calls).toEqual([["r1", "read", undefined], ["r1", "make", undefined], ["r1", "keep", undefined], ["r1", "end", undefined], ["r1", "remove", "visitor-one"]]);
  wanted = "harbor-cafe";
  await ask("POST", path, false, client);
  expect(client.guestLink).toHaveBeenLastCalledWith("r1", "make", "harbor-cafe");
});

const SHORT = /^https:\/\/getwink\.dev\/([a-z0-9-]+)-([2-9a-hjkmnp-z]{8})$/;
/** A relay that takes short links, but for the tags `taken` says no to. */
const relayWith = (taken: (tag: string) => boolean = () => false): ShortLinks => {
  const leads = () => openLinkNames().filter(({ tag }) => !taken(tag));
  return { linkLabel: () => "abcdefghijklmnop", announceLinks: vi.fn(async () => leads()), linkLeads: (link) => leads().some(({ name, tag }) => name === link.name && tag === link.tag) };
};

it("gives a new link the group's name, or the one the person chose", async () => {
  shortLinks = relayWith();
  const group = store.createGroup("하버 카페", [store.createBot().id]);
  const path = () => `/api/rooms/${store.group(group.id)!.hosted?.roomId ?? group.id}/guest-link`;
  expect((await ask("GET", path()))!.body).toEqual({ on: false, name: "habeo-kape", guests: [] });
  const made = await ask("POST", path());
  expect(SHORT.exec(made!.body.shortUrl!)?.[1]).toBe("habeo-kape");
  expect(made!.body.url).toContain(`https://${HOST}/guest#`);
  expect(made!.body.name).toBeUndefined();
  wanted = "other";
  for (const method of ["GET", "POST"]) expect(await ask(method, path())).toEqual(made);
  expect((await ask("DELETE", path()))!.body.shortUrl).toBeUndefined();
  wanted = "harbor-cafe";
  const next = await ask("POST", path());
  expect(SHORT.exec(next!.body.shortUrl!)?.[1]).toBe("harbor-cafe");
  expect(openLinkNames().map(({ name }) => name)).toEqual(["harbor-cafe"]);
});

it("never gives a link the name of a page of the site, or one that is no name", async () => {
  shortLinks = relayWith();
  const group = crew();
  const path = () => `/api/rooms/${store.group(group.id)!.hosted?.roomId ?? group.id}/guest-link`;
  for (const name of ["privacy", "signin", "Kb Bank", "kb-bank", "a", "../x", 7]) {
    wanted = name;
    expect(SHORT.exec((await ask("POST", path()))!.body.shortUrl!)?.[1], String(name)).toBe("crew");
    await ask("DELETE", path());
  }
});

it("takes the next two characters when somebody has these, and stays long when all are taken", async () => {
  let first: string | undefined;
  shortLinks = relayWith((tag) => tag === (first ??= tag));
  const group = crew();
  const path = () => `/api/rooms/${store.group(group.id)!.hosted?.roomId ?? group.id}/guest-link`;
  const made = await ask("POST", path());
  expect(SHORT.exec(made!.body.shortUrl!)?.[2]!.slice(0, 2)).not.toBe(first);
  expect(openLinkNames()).toHaveLength(1);
  await ask("DELETE", path());
  shortLinks = relayWith(() => true);
  const long = await ask("POST", path());
  expect([long!.body.shortUrl, long!.body.url?.startsWith(`https://${HOST}/guest#`)]).toEqual([undefined, true]);
  expect(openLinkNames()).toEqual([]);
});

it("puts no sign in a code that looks like another one", () => {
  const { id } = createRoom("Crew");
  makeVisitorLink(id);
  roomsDatabase().exec("BEGIN");
  const codes = Array.from({ length: 10_000 }, (_, n) => {
    const name = `cafe-${n}`;
    const code = nameVisitorLink(id, name, linkTag(name, "abcdefghijklmnop", n % 8))!;
    unnameVisitorLink(name, code);
    return code;
  });
  roomsDatabase().exec("COMMIT");
  expect(codes.filter((code) => !/^[2-9a-hjkmnp-z]{8}$/.test(code))).toEqual([]);
});

it("ignores a late name conflict on a link the owner ended and replaced", async () => {
  const { id } = createRoom("Crew");
  const deps = { relayHost: HOST, groupName: "Crew", short: relayWith() };
  const first = deferred<GuestLinkName[]>();
  vi.mocked(deps.short.announceLinks).mockReturnValueOnce(first.promise);
  const pending = manageGuestLink(id, "make", deps, "first");
  await manageGuestLink(id, "end", deps);
  const next = await manageGuestLink(id, "make", deps, "second");
  first.resolve([]);
  expect((await pending).shortUrl).toBe(next.shortUrl);
  expect(openLinkNames().map(({ name }) => name)).toEqual(["second"]);
});

it("keeps every short link working when the relay has no room for another", async () => {
  const deps = { relayHost: HOST, groupName: "Crew", short: relayWith() };
  const make = (name: string) => manageGuestLink(createRoom(name).id, "make", deps, name);
  for (let i = 0; i < GUEST_LINKS_PER_PC; i++) expect((await make("crew-" + i)).shortUrl).toMatch(SHORT);
  const held = openLinkNames();
  const next = await make("another");
  expect(next.url).toContain("/guest#");
  expect(next.shortUrl).toBeUndefined();
  expect(openLinkNames()).toEqual(held);
});

it("makes today's long link when the relay is old, gone or silent", async () => {
  const relays: ShortLinks[] = [
    { linkLabel: () => null, announceLinks: vi.fn(async () => null), linkLeads: () => false },
    { linkLabel: () => "abcdefghijklmnop", announceLinks: vi.fn(async () => null), linkLeads: () => true },
  ];
  for (shortLinks of relays) {
    const path = `/api/rooms/${crew().id}/guest-link`;
    const made = await ask("POST", path);
    expect(made!.body.url!.split("#")[1]).toMatch(VISITOR_LINK_RE);
    expect(made!.body.shortUrl).toBeUndefined();
    expect(openLinkNames()).toEqual([]);
  }
  expect(relays[0]!.announceLinks).not.toHaveBeenCalled();
});

it("shares a group with its first link and hands the same link out again", async () => {
  const group = crew();
  expect(await ask("GET", `/api/rooms/${group.id}/guest-link`)).toEqual(OFF);
  expect(store.group(group.id)!.hosted).toBeUndefined();
  const made = await ask("POST", `/api/rooms/${group.id}/guest-link`);
  const { roomId } = store.group(group.id)!.hosted!;
  expect(made).toEqual({ status: 200, body: { on: true, open: true, url: expect.any(String), madeAt: expect.any(Number), guests: [] } });
  const [address, secret] = made!.body.url!.split("#");
  expect(address).toBe(`https://${HOST}/guest`);
  expect(secret).toMatch(VISITOR_LINK_RE);
  for (const method of ["GET", "POST"]) expect(await ask(method, `/api/rooms/${roomId}/guest-link`)).toEqual(made);
});

it("puts one guest out, takes nobody new by the old link, and ends it", async () => {
  const group = crew();
  await ask("POST", `/api/rooms/${group.id}/guest-link`);
  const { roomId } = store.group(group.id)!.hosted!;
  const path = `/api/rooms/${roomId}/guest-link`;
  const kim = addVisitor(roomId, "Kim");
  const lee = addVisitor(roomId, "Lee");
  const both = await ask("GET", path);
  expect(both!.body.guests).toEqual([kim, lee].map(({ visitor }) => ({ id: visitor.id, name: visitor.name, joinedAt: visitor.joinedAt, lastAt: visitor.lastAt, here: false })));
  expect(JSON.stringify(both)).not.toContain(kim.key);
  const out = await ask("DELETE", `${path}/${kim.visitor.id}`);
  expect(out!.body).toMatchObject({ on: true, open: false, guests: [{ name: "Lee" }] });
  expect(out!.body.url).toBeUndefined();
  expect([visitorByKey(kim.key), visitorByKey(lee.key)?.name]).toEqual([null, "Lee"]);
  expect(await ask("DELETE", `${path}/${kim.visitor.id}`)).toEqual(out);
  const next = await ask("POST", path);
  expect(next!.body).toMatchObject({ on: true, open: true, guests: [{ name: "Lee" }] });
  expect(await ask("DELETE", path)).toEqual(OFF);
  expect([visitorsSince(roomId), visitorByKey(lee.key)]).toEqual([undefined, null]);
  expect(await ask("DELETE", path)).toEqual(OFF);
});

it.each([
  ["nobody copied it", async () => {}, false],
  ["it was copied on another screen", (path: string) => ask("PATCH", path), true],
  ["it was asked for on another screen", (path: string) => ask("POST", path), true],
  ["a later press on the start page has it", (path: string) => { wanted = { press: "press-two" }; return ask("POST", path); }, true],
  ["it was copied before a later press that was left too", async (path: string) => { await ask("PATCH", path); wanted = { press: "press-two" }; await ask("POST", path); await ask("DELETE", `${path}/press-two`); }, true],
  ["a guest came in by it", async (path: string) => addVisitor(path.split("/")[3]!, "Kim"), true],
] as const)("closes the link of a press left behind only while it is unused: %s", async (_, meanwhile, stays) => {
  const group = crew();
  wanted = { press: "press-one" };
  const made = await ask("POST", `/api/rooms/${group.id}/guest-link`);
  const path = `/api/rooms/${store.group(group.id)!.hosted!.roomId}/guest-link`;
  wanted = undefined;
  await meanwhile(path);
  expect((await ask("DELETE", `${path}/press-one`))!.body.url).toBe(stays ? made!.body.url : undefined);
  expect((await ask("GET", path))!.body.on).toBe(stays);
});

it("keeps a link from before the start page's press was kept", async () => {
  const roomId = createRoom("Crew").id;
  makeVisitorLink(roomId);
  roomsDatabase().exec("ALTER TABLE visitor_links DROP COLUMN press");
  close();
  await manageGuestLink(roomId, "leave", { relayHost: HOST, groupName: "Crew" }, "press-one");
  expect((await manageGuestLink(roomId, "read", { relayHost: HOST, groupName: "Crew" })).on).toBe(true);
});

it("refuses a bot, a chat of two bots, other groups and other methods", async () => {
  const group = crew();
  const pair = store.createGroup("Two", group.memberIds, true);
  for (const method of ["GET", "POST", "PATCH", "DELETE"]) {
    expect((await ask(method, `/api/rooms/${group.id}/guest-link`, true))!.status).toBe(403);
    expect((await ask(method, `/api/rooms/${pair.id}/guest-link`))!.status).toBe(404);
    expect((await ask(method, "/api/rooms/nobody/guest-link"))!.status).toBe(404);
  }
  expect((await ask("PUT", `/api/rooms/${group.id}/guest-link`))!.status).toBe(404);
  expect((await ask("POST", `/api/rooms/${group.id}/guest-link/visitor-${"a".repeat(22)}`))!.status).toBe(404);
  expect(await ask("GET", `/api/rooms/${group.id}/files`)).toBeNull();
  expect(store.group(group.id)!.hosted).toBeUndefined();
});

it("offers no address or greeting when the relay goes offline while naming the link", async () => {
  const group = store.createGroup("Crew", [store.createBot().id], false, undefined, { completed: true, friend: "en" });
  shortLinks = { ...relayWith(), announceLinks: async () => { relay = null; return null; } };
  const made = await ask("POST", `/api/rooms/${group.id}/guest-link`);
  expect(made!.body.url).toBeUndefined();
  expect(store.messagesFor(group.threadId)).toEqual([]);
  relay = HOST;
  const roomId = store.group(group.id)!.hosted!.roomId;
  expect((await ask("POST", `/api/rooms/${roomId}/guest-link`))!.body.url).toBeTruthy();
  expect(store.messagesFor(group.threadId)).toHaveLength(1);
});

it("says why a group cannot be shared now", async () => {
  const group = crew();
  relay = null;
  expect(await ask("POST", `/api/rooms/${group.id}/guest-link`)).toEqual({ status: 409, body: { error: "phone access is off" } });
  relay = HOST;
  working = true;
  expect((await ask("POST", `/api/rooms/${group.id}/guest-link`))!.status).toBe(409);
  expect(store.group(group.id)!.hosted).toBeUndefined();
});

it("stands before the room files in the server, with the bot's key looked at", () => {
  const index = readFileSync(join(import.meta.dirname, "..", "index.ts"), "utf8");
  const at = index.indexOf("await guestLinkRoute(");
  expect(at).toBeGreaterThan(0);
  expect(at).toBeLessThan(index.indexOf("await hostFileRoute("));
  expect(index.slice(at, index.indexOf("\n", at))).toContain("botCaller: Boolean(commsCallers.resolve(req.headers.authorization))");
});
