import type { ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";

import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";

import { listenLocal } from "../phone-relay/testing/net.ts";
import { waitForExit } from "../testing/cleanup.ts";
import { removeTestData, testHome } from "../testing/test-home.ts";
import { ask, call, freePort, hostOf, listens, OLD_KEY, routes, signIn, signInDevice, startPage, THREAD, twoPcs, type Pc } from "../testing/page-pcs.ts";
import { createLiveSyncPeerClient, LIVE_SYNC_AUTH_HEADER, LIVE_SYNC_CHALLENGE_PATH, LIVE_SYNC_LINK_PATH, linkScope } from "./auth.ts";

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1";
const WINDOW = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Wink";
const children: ChildProcess[] = [];
const dirs: string[] = [];
let pcs: Awaited<ReturnType<typeof twoPcs>>;
let studio: Pc;
let desk: Pc;
let board: { child: ChildProcess; port: number };
let chart: { child: ChildProcess; port: number };
let plain: { port: number };
let empty = 0;
const mute = createServer(() => {});
let silence: Promise<Said[] | number>;
const at = (port: number, path = "/", host = "localhost") => `http://${host}:${port}${path}`;
const DEAD = "The page is closed";

type Said = { here?: true; pc?: string; url?: string; why?: string };
/** One tap: what this PC says, line by line; its status alone when it says nothing. */
async function tap(pc: Pc, row: string, href: string, device?: { cookie: string; agent?: string; more?: Record<string, string> }, thread = THREAD): Promise<Said[] | number> {
  const path = `/api/threads/${thread}/local-page`;
  const reply = device
    ? await call(pc.port, "POST", path, { host: hostOf(pc.id), "content-type": "application/json", cookie: device.cookie, "user-agent": device.agent ?? IPHONE, ...device.more }, JSON.stringify({ row, href }))
    : await ask(pc, "POST", path, { row, href });
  return reply.status === 200 ? reply.body.trim().split("\n").map((line): Said => JSON.parse(line)) : reply.status;
}
const opened = async (said: Promise<Said[] | number>): Promise<string> => {
  const lines = z.array(z.object({ pc: z.string().optional(), url: z.string().optional() }).strict()).parse(await said);
  expect(lines).toEqual([{ pc: "Studio PC" }, { url: expect.stringMatching(/^https:\/\/studio\.tail1234\.ts\.net:\d+\/\.wink-open#[\w-]{43}$/) }]);
  return lines[1]!.url!;
};

/** A browser that goes where a tap leads: it hands in the ticket, keeps the cookie and asks for the page with it. */
async function browse(url: string, more: Record<string, string> = {}) {
  const { host, port, hash } = new URL(url);
  const own = { host, "sec-fetch-site": "same-origin", ...more };
  const entered = await call(Number(port), "POST", "/.wink-open", { ...own, origin: `https://${host}` }, hash.slice(1));
  const cookie = entered.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
  const get = (path: string, headers: Record<string, string> = {}, method = "GET", body?: Buffer) => call(Number(port), method, path, { ...own, cookie: `orbit_remote=wink-secret; ${cookie}`, ...headers }, body);
  return { port: Number(port), host, to: entered.body, status: entered.status, cookie, get, title: async () => /<title>(.*?)<\/title>/.exec((await get(entered.body || "/").catch(() => ({ body: `<title>${DEAD}</title>` }))).body)?.[1] };
}
const calls = (pc: Pc) => readFileSync(join(pc.tailscale, "calls"), "utf8").trim().split("\n");
/** What the desk PC asked the other one so far. */
const asked = () => readFileSync(join(desk.dataDir, "../asked"), "utf8").trim().split("\n");
async function signOutPhones(pc: Pc): Promise<void> {
  const { phones } = z.object({ phones: z.array(z.object({ id: z.string() })) }).parse(JSON.parse((await ask(pc, "GET", "/api/phone/devices")).body));
  for (const { id } of phones) expect((await ask(pc, "DELETE", `/api/phone/devices/${id}`)).status).toBe(200);
}
const gone = (pid: number) => { try { process.kill(pid, 0); return false; } catch { return true; } };

beforeAll(async () => {
  board = await startPage("Harbor board", children);
  chart = await startPage("Harbor chart", children);
  plain = await startPage("No page", children);
  empty = await freePort();
  const stuck = await listenLocal(mute);
  const link = (href: string) => `[page](${href})`;
  const all = { children, dirs };
  const lines = [
    { id: "ask", role: "user", text: link(at(board.port)) },
    { id: "m1", text: `The board runs: ${link(at(board.port, "/?view=today#top"))}, and the chart at ${at(chart.port, "/", "127.0.0.1")}` },
    { id: "robin", text: link(at(board.port)), author: { kind: "person", id: "robin", name: "Robin" } },
    { id: "hook", text: link(at(board.port)), webhook: true },
    { id: "code", text: `\`${at(board.port)}\` and ![picture](${at(board.port, "/?picture")})` },
    { id: "down", text: `${link(at(empty))} ${link(at(plain.port, "/data.json"))} ${link(at(stuck))}` },
  ];
  pcs = await twoPcs(lines, [{ id: "g1", text: link(at(board.port)), from: { botId: "harbor", name: "Harbor", color: "purple" } }], all);
  lines.push({ id: "wink", text: `${link(at(pcs.ports.studio!))} ${link(at(pcs.ports.desk!))}` });
  studio = await pcs.start("studio");
  desk = await pcs.start("desk");
  for (const pc of [studio, desk]) expect((await signIn(pc)).status).toBe(200);
  await vi.waitFor(async () => { await opened(tap(desk, "m1", at(board.port, "/?view=today#top"))); }, { timeout: 60_000, interval: 250 });
  silence = tap(desk, "down", at(stuck));
}, 180_000);

afterAll(async () => {
  mute.close();
  for (const child of children) await waitForExit(child, { signal: "SIGTERM" });
  for (const dir of dirs) removeTestData(dir);
});

const BOARD = () => at(board.port, "/?view=today#top");

it("opens a running page for the owner on this PC, the other PC, a window of it, a phone, and a phone on the other PC", async () => {
  expect(await tap(studio, "m1", BOARD())).toEqual([{ here: true }]);
  const [phone, far, window] = [await signInDevice(studio, IPHONE), await signInDevice(desk, IPHONE), await signInDevice(studio, WINDOW)];
  for (const [name, said] of Object.entries({
    "other PC": tap(desk, "m1", BOARD()), "window": tap(studio, "m1", BOARD(), { cookie: window, agent: WINDOW }),
    "phone": tap(studio, "m1", BOARD(), { cookie: phone }), "phone on the other PC": tap(desk, "m1", BOARD(), { cookie: far }),
    "own group": tap(studio, "g1", at(board.port), { cookie: phone }, "own-thread"),
  })) {
    const page = await browse(await opened(said));
    expect([name, page.status, await page.title()]).toEqual([name, 200, "Harbor board"]);
    if (name !== "own group") expect(page.to).toBe("/?view=today#top");
  }
  // One address for one page, whoever asks, and none of it ever outlives the program that gives it.
  expect(routes(studio).filter(({ pid }) => !gone(pid))).toHaveLength(1);
  expect(calls(studio).filter((line) => !/status/.test(line)).every((line) => /^serve --https=\d+ http:\/\/127\.0\.0\.1:\d+$/.test(line))).toBe(true);
  expect(existsSync(join(desk.tailscale, "calls"))).toBe(false);
});

it("asks no other PC until a tap does", async () => {
  const links = () => asked().filter((path) => path === LIVE_SYNC_LINK_PATH).length;
  const [before, ran] = [links(), calls(studio).length];
  expect((await ask(desk, "GET", `/api/threads/${THREAD}/messages?limit=50`)).body).toContain("The board runs");
  expect([links(), calls(studio).length]).toEqual([before, ran]);
});

it("runs the page whole, two of them and on two devices at once, and gives its program nothing of Wink", async () => {
  const [one, two] = [await browse(await opened(tap(desk, "m1", BOARD()))), await browse(await opened(tap(desk, "m1", BOARD())))];
  const other = await browse(await opened(tap(desk, "m1", at(chart.port, "/", "127.0.0.1"))));
  expect([one.port === two.port, one.port === other.port, one.cookie === two.cookie]).toEqual([true, false, false]);
  expect([await one.title(), await two.title(), await other.title()]).toEqual(["Harbor board", "Harbor board", "Harbor chart"]);
  expect((await one.get("/assets/x.js")).body).toContain("WebSocket");
  expect((await one.get("/upload", { origin: `https://${one.host}` }, "POST", Buffer.alloc(3_000_000))).body).toBe("3000000 bytes");
  const moved = await one.get("/moved");
  expect([moved.status, moved.headers.location]).toEqual([302, `https://${one.host}/second?from=moved`]);
  const stream = await new Promise<string>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port: one.port, path: "/stream", headers: { host: one.host, cookie: one.cookie } }, (res) => res.once("data", (chunk: Buffer) => { req.destroy(); resolve(chunk.toString()); }));
    req.on("error", reject).end();
  });
  expect(stream).toBe("data: one\n\n");
  const socket = await new Promise<string>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port: one.port, path: "/live", headers: { host: one.host, origin: `https://${one.host}`, cookie: `orbit_remote=wink-secret; ${one.cookie}`, connection: "Upgrade", upgrade: "websocket", "sec-websocket-key": "a2V5", "sec-websocket-version": "13" } });
    req.on("upgrade", (_res, live) => { live.once("data", (chunk: Buffer) => { live.destroy(); resolve(chunk.subarray(2).toString()); }); live.write(Buffer.from([0x81, 0x84, 0, 0, 0, 0, ...Buffer.from("ping")])); });
    req.on("response", (res) => reject(new Error(String(res.statusCode)))).on("error", reject).end();
  });
  expect(socket).toBe("echo ping");
  const page = await one.get("/");
  expect(page.headers["set-cookie"]).toEqual(["page=1; Path=/"]);
  const seen = (await call(board.port, "GET", "/seen")).body;
  expect(seen).toContain("/live");
  expect(seen).not.toMatch(/wink|orbit_remote|tailscale|authorization|x-forwarded|ts\.net/i);
});

it("opens nothing that is not the owner's own running page", async () => {
  const [near, far] = [await signInDevice(studio, IPHONE), await signInDevice(desk, IPHONE)];
  // A teammate's line, the person's own, a webhook's, one that only shows an address, another address, a shared group.
  for (const [row, href, thread] of [["robin", at(board.port)], ["ask", at(board.port)], ["hook", at(board.port)], ["code", at(board.port)], ["code", at(board.port, "/?picture")], ["m1", at(board.port, "/other")], ["none", BOARD()], ["g1", at(board.port), "guests-thread"]] as const) {
    for (const [pc, device] of [[studio, { cookie: near }], [desk, undefined], [desk, { cookie: far }]] as const) expect([row, href, await tap(pc, row, href, device, thread ?? THREAD)]).toEqual([row, href, 404]);
  }
  // Nothing there, no web page there, and Wink itself, this one and a second one.
  for (const [row, href] of [["down", at(empty)], ["down", at(plain.port, "/data.json")]] as const) expect(await tap(desk, row, href)).toEqual([{ pc: "Studio PC" }, { why: "app" }]);
  for (const href of [at(studio.port), at(desk.port)]) expect(await tap(desk, "wink", href)).toEqual([{ pc: "Studio PC" }, { why: "app" }]);
});

it("ends the wait for a page whose program takes the call and never answers", async () => {
  expect(await silence).toEqual([{ pc: "Studio PC" }, { why: "pc" }]);
}, 60_000);

it("lets in no old phone, no page, no other person's PC and nobody else of the network", async () => {
  const phone = await signInDevice(desk, IPHONE);
  expect(await tap(desk, "m1", BOARD(), { cookie: `orbit_remote=${OLD_KEY}` })).toBe(404);
  expect(await tap(desk, "m1", BOARD(), { cookie: "" })).toBe(401);
  expect(await tap(desk, "m1", BOARD(), { cookie: `session=page; ${phone}; _xsrf=page` })).toHaveLength(2);
  // A page on its own port of this host sends Wink's cookie along.
  const fromPages: Array<Record<string, string>> = [{ "sec-fetch-site": "same-site", "sec-fetch-dest": "empty" }, { origin: `https://${hostOf("desk")}:4321` }];
  for (const more of fromPages) expect(await tap(desk, "m1", BOARD(), { cookie: phone, more })).toBe(403);
  expect((await call(desk.port, "GET", "/api/bots", { host: hostOf("desk"), cookie: phone, "sec-fetch-site": "same-site", "sec-fetch-dest": "empty" })).status).toBe(403);
  expect((await call(desk.port, "GET", "/", { host: hostOf("desk"), cookie: phone, "sec-fetch-site": "same-site", "sec-fetch-dest": "document" })).status).toBe(200);

  const query = new URLSearchParams({ to: `/api/threads/${THREAD}/local-page?${new URLSearchParams({ row: "m1", href: BOARD(), far: "" })}` });
  const signed = async (dataDir: string, ownerSub: string) => {
    const client = createLiveSyncPeerClient({ dataDir, deviceId: "desk", hostDeviceId: "studio", ownerSub: () => ownerSub, workspaceId: () => "ws-test", hostPublicKey: () => JSON.parse(readFileSync(join(JSON.parse(readFileSync(join(desk.dataDir, "profile-sync.json"), "utf8")).folder, "devices/studio.json"), "utf8")).syncKey });
    const question = client.createChallengeRequest(linkScope(query))!;
    const issued = await call(studio.port, "POST", LIVE_SYNC_CHALLENGE_PATH, {}, JSON.stringify(question));
    const proof = issued.status === 200 ? client.completeChallenge(question, client.parseChallengeResponse(issued.body)!) : null;
    return call(studio.port, "GET", `${LIVE_SYNC_LINK_PATH}?${query}`, { [LIVE_SYNC_AUTH_HEADER]: proof?.header ?? "" });
  };
  expect((await signed(desk.dataDir, "owner")).body).toContain(hostOf("studio"));
  const stranger = realpathSync(mkdtempSync(join(testHome(), "pages-stranger-")));
  dirs.push(stranger);
  expect([(await signed(stranger, "owner")).status, (await signed(desk.dataDir, "robin")).status]).toEqual([403, 403]);

  // Somebody of the same network with the address, its ticket and even the cookie.
  const url = await opened(tap(desk, "m1", BOARD()));
  for (const login of ["robin@example.invalid", ""]) expect((await browse(url, { "x-stand-in-login": login })).status).toBe(404);
  const page = await browse(url);
  expect([page.status, (await browse(url)).status]).toEqual([200, 404]);
  expect((await page.get("/", { "x-stand-in-login": "robin@example.invalid" })).status).toBe(404);
  expect((await call(page.port, "GET", "/", { host: page.host })).status).toBe(404);
});

it("closes the page for a phone the other PC signs out, for a deleted chat, and for a PC that signs out", async () => {
  const cookie = await signInDevice(desk, IPHONE);
  const [phone, group, app] = [
    await browse(await opened(tap(desk, "m1", BOARD(), { cookie }))), await browse(await opened(tap(studio, "g1", at(board.port), { cookie: await signInDevice(studio, IPHONE) }, "own-thread"))), await browse(await opened(tap(desk, "m1", BOARD()))),
  ];
  await signOutPhones(desk);
  await vi.waitFor(async () => expect((await phone.get("/")).status).toBe(404), { timeout: 20_000 });
  expect([await group.title(), await app.title()]).toEqual(["Harbor board", "Harbor board"]);

  expect((await ask(studio, "DELETE", "/api/groups/g-own")).status).toBe(200);
  await vi.waitFor(async () => expect((await group.get("/")).status).toBe(404));
  expect(await app.title()).toBe("Harbor board");

  expect((await ask(desk, "DELETE", "/api/internal/google-account")).status).toBe(200);
  await vi.waitFor(async () => expect(await app.title()).not.toBe("Harbor board"), { timeout: 20_000 });
  expect((await signIn(desk)).status).toBe(200);
  await vi.waitFor(async () => { await opened(tap(desk, "m1", BOARD())); }, { timeout: 60_000, interval: 250 });
}, 120_000);

it("closes the page for a phone signed out while nothing reached the other PC, at that one's next sign of life", async () => {
  const [phone, app] = [await browse(await opened(tap(desk, "m1", BOARD(), { cookie: await signInDevice(desk, IPHONE) }))), await browse(await opened(tap(desk, "m1", BOARD())))];
  const [cut, { length }] = [join(desk.dataDir, "../cut"), asked()];
  writeFileSync(cut, "");
  await signOutPhones(desk);
  await vi.waitFor(() => expect(asked().slice(length)).toContain(LIVE_SYNC_CHALLENGE_PATH));
  expect((await phone.get("/")).status).toBe(200);
  rmSync(cut);
  await vi.waitFor(async () => expect((await phone.get("/")).status).toBe(404), { timeout: 30_000 });
  expect(await app.title()).toBe("Harbor board");
}, 60_000);

it("ends what a PC opened before it started anew, for itself and for a phone, and opens it again on a tap", async () => {
  const [cookie, near] = [await signInDevice(desk, IPHONE), await browse(await opened(tap(studio, "m1", BOARD(), { cookie: await signInDevice(studio, IPHONE) })))];
  const [phone, app] = [await browse(await opened(tap(desk, "m1", BOARD(), { cookie }))), await browse(await opened(tap(desk, "m1", BOARD())))];
  await waitForExit(desk.child, { signal: "SIGTERM" });
  expect([await phone.title(), await app.title()]).toEqual(["Harbor board", "Harbor board"]);
  desk = await pcs.start("desk", undefined, desk);
  expect((await signIn(desk)).status).toBe(200);
  await vi.waitFor(async () => expect([(await phone.get("/")).status, (await app.get("/")).status]).toEqual([404, 404]), { timeout: 30_000 });
  expect(await near.title()).toBe("Harbor board");
  const again = await browse(await opened(tap(desk, "m1", BOARD(), { cookie })));
  expect([again.host, await again.title()]).toEqual([near.host, "Harbor board"]);
}, 120_000);

it("closes the page for a PC the owner removes", async () => {
  const page = await browse(await opened(tap(desk, "m1", BOARD())));
  expect(await page.title()).toBe("Harbor board");
  // Only a PC that is off can be removed, and its browser may still have the page.
  await waitForExit(desk.child, { signal: "SIGTERM" });
  expect(await page.title()).toBe("Harbor board");
  await vi.waitFor(async () => expect((await ask(studio, "DELETE", "/api/devices/desk")).body).toBe('{"ok":true}'), { timeout: 90_000, interval: 500 });
  await vi.waitFor(async () => expect(await page.title()).not.toBe("Harbor board"));
  desk = await pcs.start("desk");
  expect((await signIn(desk)).status).toBe(200);
  await vi.waitFor(async () => { await opened(tap(desk, "m1", BOARD())); }, { timeout: 60_000, interval: 250 });
}, 180_000);

it("closes the way when the page's program ends", async () => {
  const page = await browse(await opened(tap(desk, "m1", at(chart.port, "/", "127.0.0.1"))));
  expect(await page.title()).toBe("Harbor chart");
  await waitForExit(chart.child, { signal: "SIGTERM" });
  await vi.waitFor(async () => expect(await listens(page.port)).toBe(false), { timeout: 20_000 });
  expect(await tap(desk, "m1", at(chart.port, "/", "127.0.0.1"))).toEqual([{ pc: "Studio PC" }, { why: "app" }]);
  // Started again it is the same page: what the browser keeps for it and a tab left open go on.
  chart = await startPage("Harbor chart", children, chart.port);
  expect((await browse(await opened(tap(desk, "m1", at(chart.port, "/", "127.0.0.1"))))).host).toBe(page.host);
}, 60_000);

it("leaves no address behind when Wink is killed, and every other route as it was", async () => {
  const before = readFileSync(join(studio.tailscale, "serve.json"), "utf8");
  const page = await browse(await opened(tap(desk, "m1", BOARD())));
  const route = routes(studio).find(({ port }) => port === page.port)!;
  expect([await page.title(), gone(route.pid)]).toEqual(["Harbor board", false]);
  await waitForExit(studio.child, { signal: "SIGKILL" });
  await vi.waitFor(() => expect(gone(route.pid)).toBe(true), { timeout: 5_000 });
  expect(await listens(page.port)).toBe(false);
  expect(readFileSync(join(studio.tailscale, "serve.json"), "utf8")).toBe(before);
  await vi.waitFor(async () => expect(await tap(desk, "m1", BOARD())).toEqual([{ pc: "Studio PC" }, { why: "pc" }]), { timeout: 20_000 });
  studio = await pcs.start("studio");
  expect((await signIn(studio)).status).toBe(200);
  await vi.waitFor(async () => expect(new URL(await opened(tap(desk, "m1", BOARD()))).host).toBe(page.host), { timeout: 60_000, interval: 250 });
}, 120_000);
