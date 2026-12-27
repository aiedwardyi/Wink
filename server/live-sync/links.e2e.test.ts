import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";

import { waitForExit } from "../testing/cleanup.ts";
import { spawnTestNode } from "../testing/harness-auth.ts";
import { createFixtureHome, removeTestData, testHome } from "../testing/test-home.ts";
import { createLiveSyncPeerClient, LIVE_SYNC_AUTH_HEADER, LIVE_SYNC_CHALLENGE_PATH, LIVE_SYNC_FEED_PATH, LIVE_SYNC_LINK_PATH, linkScope } from "./auth.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const THREAD = "harbor-thread";
const LINKED = `/api/threads/${THREAD}/linked-file`;
const OLD_KEY = "1".repeat(64);

interface Pc { child: ChildProcess; port: number; token: string; dataDir: string }
interface Reply { status: number; headers: IncomingHttpHeaders; body: Buffer }

const children: ChildProcess[] = [];
const dirs: string[] = [];
let files = "";
let sync = "";
let studio: Pc;
let desk: Pc;

async function listening(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  // SAFETY: The server listens on an IPv4 loopback TCP port.
  return (server.address() as AddressInfo).port;
}

async function freePort(): Promise<number> {
  const probe = createServer();
  const port = await listening(probe);
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

const call = (port: number, method: string, path: string, headers: Record<string, string> = {}, body?: object) =>
  new Promise<Reply>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });

const ask = (pc: Pc, method: string, path: string, headers: Record<string, string> = {}, body?: object) =>
  call(pc.port, method, path, { authorization: `Bearer ${pc.token}`, "content-type": "application/json", ...headers }, body);

/** One of the owner's PCs: each reaches the other by its tailnet name, and only the first has the files. */
async function startPc(id: "studio" | "desk", ports: Record<string, number>): Promise<Pc> {
  const home = createFixtureHome(`links-${id}-`);
  dirs.push(home);
  mkdirSync(join(home, "data"));
  mkdirSync(join(home, "ui"));
  writeFileSync(join(home, "ui/index.html"), "<h1>shell</h1>");
  writeFileSync(join(home, "data/config.json"), JSON.stringify({ instances: { ghost: { driver: "not-a-real-driver", displayName: "Ghost" } } }));
  writeFileSync(join(home, "data/profile-sync.json"), JSON.stringify({ workspaceId: "ws-test", deviceId: id, folder: sync, syncChats: true }));
  if (id === "desk") writeFileSync(join(home, "data/remote-key.json"), JSON.stringify({ key: OLD_KEY }));
  if (id === "studio") {
    writeFileSync(join(home, "data/bots.json"), JSON.stringify([{
      id: "harbor", threadId: THREAD, name: "Harbor", title: "", description: "", notifications: false, color: "purple", unread: false,
      modelSelection: { instanceId: "ghost", model: "ghost" }, resumeCursors: {}, computer: "off", cwd: files,
    }]));
    const link = (name: string) => `[${name}](${join(files, name).replaceAll("\\", "/")})`;
    const links = ["notes.txt", "drawings", "site/index.html"].map(link);
    writeFileSync(join(home, `data/messages-${THREAD}.json`), JSON.stringify([
      { id: "m1", role: "user", kind: "text", text: "Where is it?", at: 1 },
      { id: "m2", role: "bot", kind: "text", text: links.join("\n"), at: 2 },
      { id: "m3", role: "user", kind: "text", text: `Look: ${link("pasted.txt")}`, at: 3 },
      { id: "m4", role: "bot", kind: "text", text: link("teammate.txt"), author: { kind: "person", id: "robin", name: "Robin" }, at: 4 },
      { id: "m5", role: "bot", kind: "text", text: `\`${link("code.txt")}\``, at: 5 },
      { id: "m6", role: "bot", kind: "text", text: "[plan](plans/plan.txt) and [plans](plans/)", at: 6 },
      { id: "m7", role: "user", kind: "text", text: `UNTRUSTED WEBHOOK EVENT DATA\n${link("webhook.txt")}`, automationSource: "webhook", at: 7 },
      { id: "m8", role: "user", kind: "text", text: `<attached-file path="${join(files, "webhook.txt")}" />`, webhook: true, at: 8 },
    ]));
  }
  if (id === "studio") {
    writeFileSync(join(home, "data/groups.json"), JSON.stringify(["own", "guests"].map((name) => ({
      id: `g-${name}`, threadId: `${name}-thread`, name, memberIds: ["harbor"], unread: false, createdAt: 1, updatedAt: 1,
      tasks: [{ threadId: `${name}-thread`, title: name, createdAt: 1 }], ...(name === "guests" && { hosted: { roomId: "r1" } }),
    }))));
    for (const name of ["own", "guests"]) writeFileSync(join(home, `data/messages-${name}-thread.json`), JSON.stringify([
      { id: "g1", role: "bot", kind: "text", text: `[notes](${join(files, "notes.txt").replaceAll("\\", "/")})`, from: { botId: "harbor", name: "Harbor", color: "purple" }, at: 1 },
    ]));
  }
  const setup = join(home, "network.mjs");
  writeFileSync(setup, `
    import { EventEmitter } from "node:events";
    import fs from "node:fs";
    import http from "node:http";
    import https from "node:https";
    import { syncBuiltinESMExports } from "node:module";
    const ports = ${JSON.stringify(ports)};
    const own = ${JSON.stringify(id)};
    const files = ${JSON.stringify(files)};
    const asked = new URL("asked", import.meta.url);
    fs.writeFileSync(asked, "");
    const asleep = new URL("asleep", import.meta.url);
    const swallow = (path) => {
      fs.appendFileSync(asked, path.split("?")[0] + "\\n");
      const req = new EventEmitter();
      return Object.assign(req, { setTimeout: (_ms, late) => void setImmediate(late), end() {}, destroy: () => void req.emit("error", new Error("timed out")) });
    };
    https.request = (options, onResponse) => fs.existsSync(asleep) ? swallow(options.path) : reach(options, onResponse);
    const reach = ({ ca, lookup, servername, agent, ...options }, onResponse) => (fs.appendFileSync(asked, options.path.split("?")[0] + "\\n"), http.request({ ...options, hostname: "127.0.0.1", port: ports[options.hostname.split(".")[0]], agent: false, headers: { ...options.headers, host: options.hostname } }, onResponse));
    if (own === "desk") {
      const away = (path) => String(path).replaceAll("/", "\\\\").startsWith(files.replaceAll("/", "\\\\"));
      const native = fs.realpathSync.native;
      const exists = fs.existsSync;
      fs.realpathSync.native = (path, ...rest) => {
        if (away(path)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        return native(path, ...rest);
      };
      fs.existsSync = (path) => !away(path) && exists(path);
    }
    syncBuiltinESMExports();
    const fetch = globalThis.fetch;
    globalThis.fetch = async (input, options) => {
      const url = new URL(String(input?.url ?? input));
      if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "token", expires_in: 3600 });
      if (url.protocol === "https:") return url.hostname.endsWith(".ts.net") ? Response.json({ app: "openmausbot" }) : new Response(null, { status: 503 });
      return fetch(input, options);
    };
  `);
  const child = spawnTestNode(process.execPath, ["--import", pathToFileURL(setup).href, join(root, "server/index.ts")], {
    cwd: root,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, OMB_DATA_DIR: join(home, "data"),
      OMB_STATIC_DIR: join(home, "ui"), OMB_PORT: String(ports[id]), OMB_WEBHOOK_PORT: "0", ORBIT_REMOTE_AUTO: "0", ORBIT_RELAY: "0", ORBIT_NO_WSL: "1",
      ORBIT_REMOTE_HOST: `${id}.tail1234.ts.net`, WINK_GOOGLE_CLIENT_ID: "client", WINK_GOOGLE_CLIENT_SECRET: "secret",
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });
  children.push(child);
  let stderr = "";
  child.stdout!.resume();
  child.stderr!.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-4000); });
  const token = await new Promise<string>((resolve, reject) => {
    child.on("message", (value) => {
      const message = z.object({ type: z.literal("orbit:api-token"), token: z.string() }).safeParse(value);
      if (message.success) resolve(message.data.token);
    });
    child.once("exit", () => reject(new Error(`app exited: ${stderr}`)));
  });
  const pc = { child, port: ports[id]!, token, dataDir: join(home, "data") };
  await vi.waitFor(async () => expect((await call(pc.port, "GET", "/api/health")).status).toBe(200), { timeout: 60_000, interval: 100 });
  expect((await ask(pc, "PUT", "/api/internal/google-account", {}, { sub: "owner", email: "owner@example.invalid", refreshToken: "refresh" })).status).toBe(200);
  return pc;
}

beforeAll(async () => {
  files = realpathSync.native(mkdtempSync(join(testHome(), "links-files-")));
  dirs.push(files);
  mkdirSync(join(files, "drawings"));
  mkdirSync(join(files, "site/shared"), { recursive: true });
  for (const name of ["notes", "pasted", "teammate", "code", "webhook", "unlinked"]) writeFileSync(join(files, `${name}.txt`), `harbor ${name}`);
  mkdirSync(join(files, "plans"));
  writeFileSync(join(files, "plans/plan.txt"), "harbor plan");
  writeFileSync(join(files, "drawings/one.png"), "one");
  writeFileSync(join(files, "site/index.html"), '<!doctype html><link rel="stylesheet" href="shared/style.css"><h1>Harbor</h1>');
  writeFileSync(join(files, "site/shared/style.css"), "h1{color:teal}");
  sync = realpathSync(mkdtempSync(join(testHome(), "links-sync-")));
  dirs.push(sync);
  const ports = { studio: await freePort(), desk: await freePort() };
  studio = await startPc("studio", ports);
  desk = await startPc("desk", ports);
  await vi.waitFor(async () => {
    const missing = await ask(desk, "GET", `${LINKED}?path=${encodeURIComponent(join(files, "notes.txt"))}`);
    expect(JSON.parse(missing.body.toString())).toEqual({ error: "not found", deviceId: "studio" });
    expect((await ask(desk, "GET", `${linked("notes.txt")}&elsewhere=studio`)).status).toBe(200);
  }, { timeout: 60_000, interval: 250 });
}, 180_000);

afterAll(async () => {
  for (const child of children) await waitForExit(child, { signal: "SIGTERM" });
  for (const dir of dirs) removeTestData(dir);
});

it("hands over a tapped file, a part of it, a folder and a page with its own files from the PC that has them", async () => {
  const from = (name: string) => `?path=${encodeURIComponent(join(files, name))}&elsewhere=studio`;
  const whole = await ask(desk, "GET", LINKED + from("notes.txt"));
  expect([whole.status, whole.body.toString()]).toEqual([200, "harbor notes"]);
  const part = await ask(desk, "GET", LINKED + from("notes.txt"), { range: "bytes=7-11" });
  expect([part.status, part.headers["content-range"], part.body.toString()]).toEqual([206, "bytes 7-11/12", "notes"]);
  const folder = await ask(desk, "GET", `/api/threads/${THREAD}/linked-folder${from("drawings")}`);
  expect(JSON.parse(folder.body.toString())).toMatchObject({ files: [{ name: "one.png" }], more: 0 });

  const opened = await ask(desk, "GET", LINKED + from("site/index.html"));
  expect(opened.status).toBe(302);
  const address = opened.headers.location!;
  const shown = await call(desk.port, "GET", address);
  expect([shown.status, shown.body.toString()]).toEqual([200, expect.stringContaining("<h1>Harbor</h1>")]);
  expect(shown.headers["content-security-policy"]).toContain(`http://127.0.0.1:${desk.port}/api/threads/`);
  expect((await call(desk.port, "GET", `${address}shared/style.css`)).body.toString()).toBe("h1{color:teal}");
  await call(desk.port, "GET", `${address}?wink-end=1`);
  expect((await call(desk.port, "GET", address)).status).toBe(401);
});

it("reads a relative link from the folders of the PC whose bot wrote it", async () => {
  const [bot] = JSON.parse(readFileSync(join(desk.dataDir, "bots.json"), "utf8"));
  const own = join(desk.dataDir, "workspaces", bot.id);
  const at = (name: string) => `?path=${encodeURIComponent(join(own, name))}&elsewhere=studio`;
  const plan = await ask(desk, "GET", LINKED + at("plans/plan.txt"));
  expect([plan.status, plan.body.toString()]).toEqual([200, "harbor plan"]);
  const folder = JSON.parse((await ask(desk, "GET", `/api/threads/${THREAD}/linked-folder${at("plans")}`)).body.toString());
  expect(folder.files.map((file: { path: string }) => file.path)).toEqual([join(own, "plans/plan.txt")]);
  expect((await ask(desk, "GET", LINKED + at("../bots.json"))).status).toBe(404);
});

it("sends a changed file whole to a player that jumps in the old one", async () => {
  const jump = (mark: string) => ask(desk, "GET", `${linked("notes.txt")}&elsewhere=studio`, { range: "bytes=7-11", "if-range": mark });
  const first = await jump("");
  expect(first.headers.etag).toBeTruthy();
  expect((await jump(first.headers.etag!)).body.toString()).toBe("notes");
  expect([(await jump('"older"')).status, (await jump('"older"')).body.toString()]).toEqual([200, "harbor notes"]);
});

/** What the first PC answers a caller that signs as the second one, or as whatever `as` says. */
async function signed(target: string, as: { row?: string; dataDir?: string; deviceId?: string; ownerSub?: string; scope?: string; unsent?: boolean } = {}) {
  const query = new URLSearchParams({ to: target, host: "127.0.0.1", grant: "", row: as.row ?? "m2", link: "" });
  const client = createLiveSyncPeerClient({
    dataDir: as.dataDir ?? desk.dataDir, deviceId: as.deviceId ?? "desk", hostDeviceId: "studio", ownerSub: () => as.ownerSub ?? "owner", workspaceId: () => "ws-test",
    hostPublicKey: () => JSON.parse(readFileSync(join(sync, "devices/studio.json"), "utf8")).syncKey,
  });
  const request = client.createChallengeRequest(as.scope ?? linkScope(query))!;
  const issued = await call(studio.port, "POST", LIVE_SYNC_CHALLENGE_PATH, {}, request);
  const proof = issued.status === 200 ? client.completeChallenge(request, client.parseChallengeResponse(issued.body.toString())!) : null;
  const header = { [LIVE_SYNC_AUTH_HEADER]: proof?.header ?? "" };
  return { header, query, reply: await call(studio.port, "GET", as.unsent ? "/api/health" : `${LIVE_SYNC_LINK_PATH}?${query}`, header) };
}

const linked = (name: string) => `${LINKED}?path=${encodeURIComponent(join(files, name))}`;

it("answers another PC only for a link that opens on the PC that has it", async () => {
  expect((await signed(linked("notes.txt"))).reply.body.toString()).toBe("harbor notes");
  for (const [name, row] of [["pasted.txt", "m3"], ["teammate.txt", "m4"], ["code.txt", "m5"], ["webhook.txt", "m7"], ["webhook.txt", "m8"], ["unlinked.txt", "m2"], ["notes.txt", "m3"]] as const) {
    const { reply } = await signed(linked(name), { row });
    expect([name, reply.status, reply.body.toString()]).toEqual([name, 404, '{"error":"not found"}']);
  }
  for (const target of ["/api/bots", `/api/threads/${THREAD}/messages`, "/api/live-sync/link", "//", "", `/api/threads/${THREAD}/linked-file/../linked-file?path=${encodeURIComponent(join(files, "notes.txt"))}`, `/api/threads/${THREAD}/linked-file/%2e%2e/linked-file?path=${encodeURIComponent(join(files, "notes.txt"))}`]) {
    expect([target, (await signed(target)).reply.status]).toEqual([target, 403]);
  }
});

it("refuses a forged, replayed or borrowed question and one from another person's PC", async () => {
  const { header, query, reply } = await signed(linked("notes.txt"));
  expect(reply.status).toBe(200);
  const get = (path: string, headers: Record<string, string>) => call(studio.port, "GET", path, headers).then(({ status }) => status);
  const path = `${LIVE_SYNC_LINK_PATH}?${query}`;
  expect(await get(path, header)).toBe(403);
  expect(await get(path, {})).toBe(403);
  expect(await get(path, { authorization: `Bearer ${studio.token}` })).toBe(403);

  const unread = await signed(linked("notes.txt"), { unsent: true });
  const more = new URLSearchParams(unread.query);
  more.set("range", "bytes=0-0");
  expect(await get(`${LIVE_SYNC_LINK_PATH}?${more}`, unread.header)).toBe(403);
  const forged = await signed(linked("notes.txt"), { unsent: true });
  expect(await get(path, { [LIVE_SYNC_AUTH_HEADER]: forged.header[LIVE_SYNC_AUTH_HEADER]!.replace(/.$/, (end) => end === "A" ? "Q" : "A") })).toBe(403);

  const stranger = realpathSync(mkdtempSync(join(testHome(), "links-stranger-")));
  dirs.push(stranger);
  expect((await signed(linked("notes.txt"), { dataDir: stranger })).reply.status).toBe(403);
  expect((await signed(linked("notes.txt"), { dataDir: stranger, deviceId: "robin" })).reply.status).toBe(403);
  expect((await signed(linked("notes.txt"), { ownerSub: "robin" })).reply.status).toBe(403);
  expect((await signed(linked("notes.txt"), { scope: linkScope(new URLSearchParams({ to: linked("site/index.html") })) })).reply.status).toBe(403);
  expect((await signed(linked("notes.txt"), { scope: "live-sync" })).reply.status).toBe(403);
  const feedClient = await signed(linked("notes.txt"), { scope: linkScope(query) });
  expect(await get(LIVE_SYNC_FEED_PATH, feedClient.header)).toBe(403);
});

it("asks no other PC for a phone still on the shared key from before phones had their own", async () => {
  const phone = { cookie: `orbit_remote=${OLD_KEY}` };
  expect((await call(desk.port, "GET", `/api/threads/${THREAD}/messages?limit=50`, phone)).status).toBe(200);
  for (const kind of ["file", "folder"]) {
    const target = `/api/threads/${THREAD}/linked-${kind}?path=${encodeURIComponent(join(files, kind === "file" ? "notes.txt" : "drawings"))}`;
    const today = await call(desk.port, "GET", target, phone);
    const tapped = await call(desk.port, "GET", `${target}&elsewhere=studio`, phone);
    expect([kind, tapped.status, tapped.body.toString()]).toEqual([kind, 404, today.body.toString()]);
  }
});

it("hands a phone with its own sign-in a folder's list, and no file", async () => {
  const link = new URL(JSON.parse((await ask(desk, "GET", "/api/remote-link")).body.toString()).url);
  const { headers } = await call(desk.port, "GET", link.pathname + link.search, { host: link.host });
  const phone = { host: link.host, cookie: headers["set-cookie"]![0]!.split(";")[0]! };
  const folder = await call(desk.port, "GET", `/api/threads/${THREAD}/linked-folder?path=${encodeURIComponent(join(files, "drawings"))}&elsewhere=studio`, phone);
  expect(JSON.parse(folder.body.toString())).toMatchObject({ files: [{ name: "one.png" }], more: 0 });
  const file = await call(desk.port, "GET", `${linked("notes.txt")}&elsewhere=studio`, phone);
  expect([file.status, JSON.parse(file.body.toString())]).toEqual([404, { error: "not found", deviceId: "studio" }]);
});

it("asks no other PC for a file until a tap does", async () => {
  const asked = () => readFileSync(join(desk.dataDir, "../asked"), "utf8").split("\n").filter((path) => path === LIVE_SYNC_LINK_PATH).length;
  const before = asked();
  const missing = await ask(desk, "GET", linked("notes.txt"), { range: "bytes=0-0" });
  expect(JSON.parse(missing.body.toString())).toEqual({ error: "not found", deviceId: "studio" });
  expect((await ask(desk, "GET", `/api/threads/${THREAD}/messages?limit=50`)).status).toBe(200);
  expect((await call(desk.port, "GET", `${linked("notes.txt")}&elsewhere=studio`, { origin: "null" })).status).toBe(403);
  expect((await ask(desk, "GET", `${linked("notes.txt")}&elsewhere=studio`, { "sec-fetch-dest": "iframe" })).status).toBe(404);
  expect(asked()).toBe(before);
  expect((await ask(desk, "GET", `${linked("notes.txt")}&elsewhere=studio`)).status).toBe(200);
  expect(asked()).toBe(before + 1);
});

it("reads nothing more from the other PC once this one is signed out", async () => {
  const from = `${linked("notes.txt")}&elsewhere=studio`;
  const page = (await ask(desk, "GET", `${linked("site/index.html")}&elsewhere=studio`)).headers.location!;
  expect((await call(desk.port, "GET", page)).status).toBe(200);
  const account = (method: string) => ask(desk, method, "/api/internal/google-account", {}, method === "PUT" ? { sub: "owner", email: "owner@example.invalid", refreshToken: "refresh" } : undefined);
  expect((await account("DELETE")).status).toBe(200);
  expect((await ask(desk, "GET", from)).status).toBe(404);
  expect((await call(desk.port, "GET", page)).status).toBe(404);
  expect((await account("PUT")).status).toBe(200);
  await vi.waitFor(async () => expect((await ask(desk, "GET", from)).status).toBe(200), { timeout: 60_000, interval: 250 });
});

it("hands over a file from the owner's own group, never from a chat that stays on its PC", async () => {
  const from = (chat: string) => signed(`/api/threads/${chat}/linked-file?path=${encodeURIComponent(join(files, "notes.txt"))}`, { row: "g1" });
  expect((await call(studio.port, "GET", `/api/threads/guests-thread/linked-file?path=${encodeURIComponent(join(files, "notes.txt"))}`, { authorization: `Bearer ${studio.token}` })).status).toBe(200);
  expect((await from("own-thread")).reply.body.toString()).toBe("harbor notes");
  expect((await from("guests-thread")).reply.status).toBe(404);
});

it("asks a PC that fell asleep once, and says that it gave no answer", async () => {
  const asleep = join(desk.dataDir, "../asleep");
  const asked = () => readFileSync(join(desk.dataDir, "../asked"), "utf8").split("\n").filter((path) => path === LIVE_SYNC_CHALLENGE_PATH).length;
  const before = asked();
  writeFileSync(asleep, "");
  const { status, body } = await ask(desk, "GET", `${linked("notes.txt")}&elsewhere=studio`);
  rmSync(asleep);
  expect([status, JSON.parse(body.toString())]).toEqual([404, { error: "not found", deviceId: "studio", silent: true }]);
  expect(asked()).toBe(before + 1);
});

it("names the PC, as before, when it is off or no longer has the file", async () => {
  const from = `${linked("notes.txt")}&elsewhere=studio`;
  const named = [404, '{"error":"not found","deviceId":"studio"}'];
  const get = async () => { const { status, body } = await ask(desk, "GET", from); return [status, body.toString()]; };
  rmSync(join(files, "notes.txt"));
  expect(await get()).toEqual(named);
  writeFileSync(join(files, "notes.txt"), "harbor notes");
  expect(await get()).toEqual([200, "harbor notes"]);
  await waitForExit(studio.child, { signal: "SIGTERM" });
  expect(await get()).toEqual(named);
});
