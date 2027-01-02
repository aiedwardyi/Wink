import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createDevicePresence } from "./device-presence.ts";
import { listDevices, writeDeviceRecord } from "./device-sync.ts";
import { ownerMark } from "./live-sync/owner.ts";
import { createPcLoadPeerAuth, PC_LOAD_PROOF_HEADER } from "./pc-load.ts";
import { githubStartKey } from "./routine-github.ts";
import { seatKey } from "./rooms/seat-key.ts";
import { agentsHeaders } from "./testing/agents-caller.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { spawnTestNode } from "./testing/harness-auth.ts";
import { createFixtureHome } from "./testing/test-home.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const HOUR = 60 * 60_000;
let child: ChildProcess | undefined;
let stderr = "";

afterEach(async () => {
  await waitForExit(child, { signal: "SIGTERM" });
  child = undefined;
});

async function freePort(): Promise<number> {
  const listener = createServer();
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const port = z.object({ port: z.number() }).parse(listener.address()).port;
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  return port;
}

function makeHome() {
  const home = createFixtureHome("device-remove-route-");
  mkdirSync(join(home, "data"));
  mkdirSync(join(home, "ui"));
  writeFileSync(join(home, "ui/index.html"), "<h1>shell</h1>");
  writeFileSync(join(home, "data/config.json"), JSON.stringify({ instances: { ghost: { driver: "not-a-real-driver", displayName: "Ghost" } } }));
  writeFileSync(join(home, "data/bots.json"), JSON.stringify([{
    id: "fixture", threadId: "fixture-thread", name: "Fixture", title: "", description: "",
    notifications: false, color: "purple", unread: false,
    modelSelection: { instanceId: "ghost", model: "ghost" }, resumeCursors: {}, computer: "off",
  }]));
  const sync = realpathSync(mkdtempSync(join(tmpdir(), "device-remove-sync-")));
  writeFileSync(join(home, "data/profile-sync.json"), JSON.stringify({ workspaceId: "ws-test", deviceId: "home", folder: sync }));
  mkdirSync(join(sync, "devices"));
  const device = (id: string, lastSeen: number) => writeFileSync(join(sync, "devices", `${id}.json`), JSON.stringify({ deviceId: id, name: id, host: `${id}.tail1234.ts.net`, lastSeen }));
  device("work", Date.now());
  device("old", Date.now() - 2 * HOUR);
  const data = { "threads-v2/bot/thread/w1/head.json": "{}", "changes/1-old-x.json": "{}", "memory-v2/bot/abcdefabcdef.json": "{}", "board/old/deleted.json": "{}" };
  for (const [path, text] of Object.entries(data)) {
    mkdirSync(join(sync, path, ".."), { recursive: true });
    writeFileSync(join(sync, path), text);
  }
  return { home, sync, device };
}

async function start(home: string, port: number, extra: Record<string, string>, preload?: string) {
  stderr = "";
  const args = preload ? ["--import", pathToFileURL(preload).href] : [];
  child = spawnTestNode(process.execPath, [...args, join(root, "server/index.ts")], {
    cwd: root,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      HOME: home, USERPROFILE: home, OMB_DATA_DIR: join(home, "data"),
      OMB_STATIC_DIR: join(home, "ui"), OMB_PORT: String(port), OMB_WEBHOOK_PORT: "0",
      ORBIT_REMOTE_AUTO: "0", ORBIT_RELAY: "0", ORBIT_NO_WSL: "1", ...extra,
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });
  child.stdout!.resume();
  child.stderr!.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-4000); });
  const token = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`token timed out: ${stderr}`)), 30_000);
    // The first message is the test-home handshake (spawnTestNode); the token follows.
    child!.on("message", (value) => {
      const message = z.object({ type: z.literal("orbit:api-token"), token: z.string() }).safeParse(value);
      if (!message.success) return;
      clearTimeout(timer);
      resolve(message.data.token);
    });
    child!.once("exit", () => {
      clearTimeout(timer);
      reject(new Error(`harness exited: ${stderr}`));
    });
  });
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(500) });
      if (response.ok) break;
    } catch {}
    if (Date.now() > deadline) throw new Error(`harness did not start: ${stderr}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return token;
}

const call = (port: number, method: string, path: string, headers: Record<string, string> = {}, body?: object) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });

const snapshot = (folder: string) => Object.fromEntries(readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => {
  const path = join(entry.parentPath, entry.name);
  return [path.slice(folder.length + 1).replaceAll("\\", "/"), readFileSync(path, "utf8")];
}));

const listed = z.object({ devices: z.array(z.object({ deviceId: z.string(), checking: z.boolean().optional() })) });
async function devices(port: number, token: string): Promise<string[]> {
  for (let tries = 0; ; tries += 1) {
    const list = listed.parse(JSON.parse((await call(port, "GET", "/api/devices", { authorization: `Bearer ${token}` })).body)).devices;
    if (tries >= 40 || !list.some((item) => item.checking)) return list.map((item) => item.deviceId).sort();
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

it("serves newly connected PCs only to the signed-in desktop and drops them on sign-out", async () => {
  const { home } = makeHome();
  const port = await freePort();
  const setup = join(home, "directory.mjs");
  writeFileSync(setup, `
    globalThis.fetch = async url => url === "https://relay.link.invalid/v1/pcs"
      ? Response.json([{ label: "aaaaaaaaaaaaaaaa", name: "peer" }])
      : new Response(null, { status: 404 });
  `);
  const token = await start(home, port, { WINK_TEAM_RELAY: "link.invalid", ORBIT_REMOTE_HOST: "peer.tail1234.ts.net" }, setup);
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const account = "/api/internal/google-account";
  const idToken = "e." + Buffer.from(JSON.stringify({ sub: "first", iat: Date.now() / 1000 })).toString("base64url") + ".s";
  const session = { sub: "first", email: "test@example.invalid", refreshToken: "unused", idToken };
  expect((await call(port, "PUT", account, headers, session)).status).toBe(200);
  const list = async (host = "127.0.0.1") => {
    const reply = await call(port, "GET", "/api/devices", { ...headers, host });
    expect(reply.status).toBe(200);
    return JSON.parse(reply.body).devices;
  };
  const before = await list();
  expect(await list()).toContainEqual(expect.objectContaining({ name: "peer", directory: true, offline: false }));
  expect(await list("peer.tail1234.ts.net")).toEqual(before);
  expect((await call(port, "DELETE", account, headers)).status).toBe(200);
  expect(await list()).toEqual(before);
}, 60_000);

it("tells the other PCs what it starts on GitHub and waits with what one of them already starts", async () => {
  const { home, sync } = makeHome();
  const settings = join(home, "data/profile-sync.json");
  writeFileSync(settings, JSON.stringify({ ...JSON.parse(readFileSync(settings, "utf8")), botMap: { fixture: "shared-bot" } }));
  const port = await freePort();
  const setup = join(home, "github.mjs");
  writeFileSync(setup, `
    import childProcess from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    childProcess.execFile = new Proxy(childProcess.execFile, { apply(run, self, args) {
      if (args[0] !== "gh") return Reflect.apply(run, self, args);
      const path = args[1].at(-1);
      const body = path === "user" ? { login: "me" } : path === "repos/org/app" ? { private: false } : [];
      return setImmediate(args.at(-1), null, "HTTP/2.0 200 OK\\r\\ndate: " + new Date().toUTCString() + "\\r\\n\\r\\n" + JSON.stringify(body));
    } });
    syncBuiltinESMExports();
  `);
  const token = await start(home, port, { ORBIT_REMOTE_HOST: "home.tail1234.ts.net" }, setup);
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const { fixture } = JSON.parse(readFileSync(settings, "utf8")).botMap;
  const key = (event: "opened" | "checks") => githubStartKey(fixture, { repo: "org/app", event });
  writeDeviceRecord(sync, { deviceId: "work", name: "Work", host: "work.tail1234.ts.net", prStarts: { [key("opened")]: 1 } }, Date.now());
  for (const event of ["opened", "checks"]) {
    const reply = await call(port, "POST", "/api/routines", headers, { name: event, prompt: "Review it.", botId: "fixture", schedule: { type: "github", repo: "org/app", event } });
    expect(reply.status).toBe(201);
  }
  const own = () => Object.keys(JSON.parse(readFileSync(join(sync, "devices/home.json"), "utf8")).prStarts ?? {}).sort();
  await expect.poll(own, { timeout: 40_000, interval: 250 }).toEqual([key("opened"), key("checks")].sort());
  const { routines } = JSON.parse((await call(port, "GET", "/api/routines", headers)).body);
  expect(Object.fromEntries(routines.map((routine: { name: string; enabled: boolean; githubError?: string }) => [routine.name, [routine.enabled, routine.githubError]])))
    .toEqual({ opened: [true, "elsewhere"], checks: [true, undefined] });
}, 90_000);

describe("DELETE /api/devices/:id", () => {
  it("leaves the synced device record untouched during 65 seconds of idle load sampling", async () => {
    const { home, sync } = makeHome();
    const port = await freePort();
    const setup = join(home, "idle-heartbeat.mjs");
    writeFileSync(setup, `
      import { mock } from "node:test";
      process.on("message", (message) => {
        if (message === "advance-heartbeat") {
          mock.timers.tick(65_000);
          process.send("heartbeat-advanced");
        }
      });
      mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
    `);
    await start(home, port, { ORBIT_REMOTE_HOST: "home.tail1234.ts.net" }, setup);
    const record = join(sync, "devices", "home.json");
    const before = readFileSync(record, "utf8");
    const server = child!;
    await new Promise<void>((resolve) => {
      server.on("message", (message) => { if (message === "heartbeat-advanced") resolve(); });
      server.send("advance-heartbeat");
    });
    expect(readFileSync(record, "utf8")).toBe(before);
    expect(JSON.parse(before)).not.toHaveProperty("load");
  }, 120_000);

  it("removes an offline PC, even one that just went offline, and rewrites only this PC's record", async () => {
    const { home, sync } = makeHome();
    const port = await freePort();
    const token = await start(home, port, { ORBIT_REMOTE_HOST: "home.tail1234.ts.net" });
    const auth = { authorization: `Bearer ${token}` };
    expect(await devices(port, token)).toEqual(["home", "old", "work"]);
    expect((await call(port, "DELETE", "/api/devices/old")).status).toBe(401);
    expect((await call(port, "DELETE", "/api/devices/old", { ...auth, host: "home.tail1234.ts.net" })).status).toBe(403);
    expect((await call(port, "DELETE", "/api/devices/home", auth)).status).toBe(409);
    const missing = await call(port, "DELETE", "/api/devices/nobody", auth);
    expect({ status: missing.status, code: JSON.parse(missing.body).code }).toEqual({ status: 409, code: "pc-gone" });
    const before = snapshot(sync);
    expect((await call(port, "DELETE", "/api/devices/old", auth)).status).toBe(200);
    const after = snapshot(sync);
    expect(Object.keys({ ...before, ...after }).filter((path) => before[path] !== after[path])).toEqual(["devices/home.json"]);
    expect(await devices(port, token)).toEqual(["home", "work"]);
    expect((await call(port, "DELETE", "/api/devices/work", auth)).status).toBe(200);
    expect(await devices(port, token)).toEqual(["home"]);
  }, 120_000);

  it("keeps the generic refusal when this PC has a host but cannot write its record", async () => {
    const { home, sync } = makeHome();
    mkdirSync(join(sync, "devices", "home.json"));
    const port = await freePort();
    const token = await start(home, port, { ORBIT_REMOTE_HOST: "home.tail1234.ts.net" });
    expect(await devices(port, token)).toContain("old");
    const reply = await call(port, "DELETE", "/api/devices/old", { authorization: `Bearer ${token}` });
    expect({ status: reply.status, code: JSON.parse(reply.body).code }).toEqual({ status: 409, code: "no-own-record" });
  }, 120_000);

  it("never publishes a rejected removal when this PC later has a record", async () => {
    const { home, sync } = makeHome();
    const port = await freePort();
    const token = await start(home, port, {});
    const auth = { authorization: `Bearer ${token}` };
    const reply = await call(port, "DELETE", "/api/devices/old", auth);
    expect({ status: reply.status, code: JSON.parse(reply.body).code }).toEqual({ status: 409, code: "no-own-host" });
    expect(await devices(port, token)).toEqual(["old", "work"]);

    writeDeviceRecord(sync, { deviceId: "home", name: "Home", host: "home.tail1234.ts.net" }, Date.now());
    expect((await call(port, "PUT", "/api/devices/name", { ...auth, "content-type": "application/json" }, { name: "Renamed" })).status).toBe(200);
    const record = JSON.parse(readFileSync(join(sync, "devices/home.json"), "utf8"));
    expect(record.name).toBe("Renamed");
    expect(record.removed).toBeUndefined();
    expect(await devices(port, token)).toEqual(["home", "old", "work"]);
  }, 120_000);
});

it("returns an online peer's load on the first pc_load call with an empty cache, and then the host of each PC its own name leads to while this one is signed in", async () => {
  const { home, sync } = makeHome();
  const port = await freePort();
  const dump = join(home, "claude.json");
  writeFileSync(join(home, "data/config.json"), JSON.stringify({
    instances: {
      ghost: { driver: "not-a-real-driver", displayName: "Ghost" },
      claude: { driver: "claudeAgent", config: { cli: join(root, "server/testing/fake-claude-cli.ts") } },
    },
  }));
  const peer = { deviceId: "studio", name: "Studio", host: "studio.tail1234.ts.net" };
  const setup = join(home, "peer-load.mjs");
  const asks = join(home, "ssh.txt");
  // Den's name leads to another PC, and nobody lets this one in at Attic's.
  const ids = join(home, "ids.json");
  writeFileSync(ids, JSON.stringify({ studio: "studio", den: "stranger" }));
  writeFileSync(setup, `
    import { appendFileSync } from "node:fs";
    import { ServerResponse } from "node:http";
    import { syncBuiltinESMExports } from "node:module";
    import threads from "node:worker_threads";
    const end = ServerResponse.prototype.end;
    ServerResponse.prototype.end = function (...args) {
      if (this.req.url.startsWith("/api/internal/pc-load")) appendFileSync(${JSON.stringify(asks)}, "answer\\n");
      return end.apply(this, args);
    };
    // The question runs in a thread of its own, and no preload runs there.
    const standIn = () => {
      const child = require("node:child_process");
      const { appendFileSync, readFileSync } = require("node:fs");
      const exec = child.execFile;
      child.execFile = (file, args, options, done) => {
        if (file !== "ssh") return exec(file, args, options, done);
        appendFileSync(${JSON.stringify(asks)}, args.at(-2) + "\\n");
        const id = JSON.parse(readFileSync(${JSON.stringify(ids)}, "utf8"))[args.at(-2)];
        const script = Buffer.from(/FromBase64String\\('([^']+)'/.exec(args.at(-1))[1], "base64").toString();
        const asksFor = (kept) => script.includes("-cne '" + kept + "'");
        const no = !id ? "connect: refused" : !asksFor(id) ? "Wink: another PC answers to this name" : asksFor("${ownerMark("first")}") ? "" : "Wink: Wink there is not signed in as the same person as here";
        setImmediate(done, no ? new Error("Command failed: ssh\\n" + no + "\\r\\n") : null, "", "");
        return { stdin: { end() {} } };
      };
    };
    const { Worker } = threads;
    threads.Worker = class extends Worker {
      constructor(code, options) { super(options?.eval ? "(" + standIn + ")();" + code : code, options); }
    };
    syncBuiltinESMExports();
    const fetch = globalThis.fetch;
    globalThis.fetch = (input, options) => {
      if (input === "https://${peer.host}/api/health") {
        const session = "0123456789abcdef";
        const load = new Headers(options?.headers).has("${PC_LOAD_PROOF_HEADER}")
          ? { session, seq: 101, cpu: 37, memUsed: 4 * 1024 ** 3, memTotal: 16 * 1024 ** 3, at: Date.now() }
          : undefined;
        return Promise.resolve(Response.json({ app: "openmausbot", session, sampleSeq: 101, sampleAgeMs: 0, load }));
      }
      if (typeof input === "string" && input.endsWith(".tail1234.ts.net/api/health")) {
        return Promise.resolve(/\\/(den|attic)\\./.test(input) ? Response.json({ app: "openmausbot" }) : Response.json({}, { status: 503 }));
      }
      return String(input).startsWith("http://127.0.0.1") ? fetch(input, options) : Promise.reject(new TypeError("fetch failed"));
    };
  `);
  const token = await start(home, port, {
    ORBIT_REMOTE_HOST: "home.tail1234.ts.net", FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_MODE: "hang", WINK_GOOGLE_CLIENT_ID: "client", WINK_GOOGLE_CLIENT_SECRET: "secret",
  }, setup);
  const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const signIn = async (sub: string | null) => {
    const session = sub ? { sub, email: "test@example.invalid", refreshToken: "unused" } : undefined;
    expect((await call(port, sub ? "PUT" : "DELETE", "/api/internal/google-account", auth, session)).status).toBe(200);
    expect(JSON.parse(readFileSync(join(home, "data/signed-in.json"), "utf8"))).toEqual({ owner: ownerMark(sub) });
  };
  await signIn("first");
  const headers = await agentsHeaders(async (method, path, body) => {
    const response = await call(port, method, path, { authorization: `Bearer ${token}`, "content-type": "application/json" }, body);
    return { status: response.status, body: JSON.parse(response.body) };
  }, dump, "fixture", "fixture-thread");

  writeDeviceRecord(sync, { ...peer, loadKey: seatKey(home) }, Date.now());
  for (const name of ["Den", "Attic"]) writeDeviceRecord(sync, { deviceId: name.toLowerCase(), name, host: `${name.toLowerCase()}.tail1234.ts.net` }, Date.now());
  const read = async () => {
    const response = await call(port, "GET", "/api/internal/pc-load?self=fixture", headers);
    expect(response.status).toBe(200);
    return z.object({ text: z.string() }).parse(JSON.parse(response.body)).text;
  };
  const text = await read();
  expect(readFileSync(asks, "utf8")).toMatch(/^answer\n/);
  expect(text).toContain("Studio: CPU 37%, memory 25% (4.0 of 16.0 GB)");
  expect(text.endsWith("\nPanes run on this PC.")).toBe(true);
  if (process.platform !== "win32") return expect(text).not.toContain("takes panes");
  expect(text.match(/; checking whether it takes panes$/gm)).toHaveLength(3);
  await expect.poll(read, { timeout: 20_000 }).toMatch(/^- Studio: .*; terminal_spawn host "studio"$/m);
  await expect.poll(async () => (await read()).match(/^- (Den|Attic): .*$/gm)?.sort(), { timeout: 20_000 }).toEqual(["- Attic: online, no recent load sample", "- Den: online, no recent load sample"]);
  const hosts = async (name = "") => JSON.parse((await call(port, "GET", `/api/devices?hosts=1${name && `&name=${name}`}`, { authorization: `Bearer ${token}` })).body).hosts;
  const studio = { studio: { enabled: true, device: "studio" } };
  expect(await hosts()).toEqual(studio);
  expect(await hosts("den")).toEqual({ ...studio, den: { no: "No pane on den: another PC answers to this name." } });
  writeFileSync(ids, JSON.stringify({ studio: "studio", den: "den" }));
  expect(await hosts("den")).toEqual({ ...studio, den: { enabled: true, device: "den" } });
  expect(await read()).toMatch(/^- Den: .*; terminal_spawn host "den"$/m);
  const asked = () => readFileSync(asks, "utf8").replace(/^answer\n/gm, "").trim().split("\n").sort();
  expect(asked()).toEqual(["attic", "den", "den", "den", "studio"]);

  await signIn(null);
  expect(await hosts("studio")).toEqual({});
  const signedOut = await read();
  expect(signedOut.endsWith("\nPanes run on this PC.")).toBe(true);
  expect(signedOut).not.toMatch(/takes panes|host "/);
  expect(asked()).toHaveLength(5);
  await signIn("second");
  expect(await hosts("studio")).toEqual({ studio: { no: "No pane on studio: Wink there is not signed in as the same person as here." } });
  expect(asked()).toHaveLength(6);
}, 60_000);

it("hands a pane's start to its ticket alone, with the card's letters whole", async () => {
  const { home } = makeHome();
  const kept = { files: [], script: "카드를 읽어 é" };
  const bridge = createServer((req, res) => {
    const own = req.url === "/v1/terminal/host-start" && req.headers.authorization === "Bearer ticket";
    res.writeHead(own ? 200 : 404, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify(own ? kept : { error: "Unknown terminal start" }));
  });
  await new Promise<void>((resolve) => bridge.listen(0, "127.0.0.1", resolve));
  try {
    const port = await freePort();
    const token = await start(home, port, { OMB_TERMINAL_URL: `http://127.0.0.1:${z.object({ port: z.number() }).parse(bridge.address()).port}`, OMB_TERMINAL_TOKEN: "bridge" });
    const get = (key?: string) => fetch(`http://127.0.0.1:${port}/api/mailbox`, { headers: key ? { authorization: `Bearer ${key}` } : {} });
    for (const key of [undefined, `0123abcd.${"A".repeat(43)}`, token]) {
      const none = await get(key);
      expect({ status: none.status, body: await none.json() }).toEqual({ status: 404, body: { error: "Unknown terminal start" } });
    }
    const own = await get("ticket");
    // PowerShell 5.1 reads JSON without a charset as Latin-1.
    expect({ status: own.status, type: own.headers.get("content-type"), body: await own.json() }).toEqual({ status: 200, type: "application/json; charset=utf-8", body: kept });
  } finally {
    await new Promise((resolve) => bridge.close(resolve));
  }
}, 60_000);

describe("GET /api/devices", () => {
  it.each([false, true])("includes a newly listed peer in the first signed load snapshot (local route renamed: %s)", async (renamed) => {
    const { home, sync } = makeHome();
    const port = await freePort();
    const peer = { deviceId: "studio", name: "Studio", host: "studio.tail1234.ts.net" };
    const setup = join(home, "studio.mjs");
    const previous = { deviceId: "home", name: "Home", host: "before.tail1234.ts.net", loadKey: seatKey(join(home, "data")) };
    if (renamed) writeDeviceRecord(sync, previous, Date.now());
    writeFileSync(setup, `
      import child from "node:child_process";
      import { syncBuiltinESMExports } from "node:module";
      import { readFileSync } from "node:fs";
      import { createPcLoadPeerAuth, createPcLoadSampler } from "${pathToFileURL(join(root, "server/pc-load.ts")).href}";
      const exec = child.execFile;
      child.execFile = (file, args, options, done) => {
        if (!/tailscale/i.test(file)) return exec(file, args, options, done);
        const status = {
          BackendState: "Running", Self: { DNSName: "after.tail1234.ts.net.", UserID: 1 },
          Peer: { studio: { DNSName: "${peer.host}.", UserID: 1, OS: "windows", Online: true } },
        };
        const serve = { TCP: { 443: { HTTPS: true } }, Web: { "${previous.host}:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:${port}" } } } } };
        if (args.join(" ") === "status --json") return done(null, JSON.stringify(status));
        if (args.join(" ") === "serve status --json") return done(null, JSON.stringify(serve));
        throw Error("unexpected command");
      };
      syncBuiltinESMExports();
      const auth = createPcLoadPeerAuth(${JSON.stringify(home)});
      const sensor = createPcLoadSampler();
      const viewer = () => JSON.parse(readFileSync(${JSON.stringify(join(sync, "devices", "home.json"))}, "utf8")).loadKey;
      const fetch = globalThis.fetch;
      globalThis.fetch = async (input, options) => {
        if (input === "https://${peer.host}/api/health") {
          const proof = new Headers(options?.headers).get("${PC_LOAD_PROOF_HEADER}");
          const signed = proof && auth.verifies(proof, "${peer.host}", id => id === "home" && viewer());
          const sample = sensor.latest() ?? sensor.sample();
          return Response.json({ app: "openmausbot", ...sensor.health(), load: signed ? sample : undefined });
        }
        if (typeof input === "string" && input.endsWith(".tail1234.ts.net/api/health")) return Response.json({}, { status: 503 });
        return fetch(input, options);
      };
    `);
    const token = await start(home, port, renamed ? { ORBIT_REMOTE_AUTO: "1" } : { ORBIT_REMOTE_HOST: "home.tail1234.ts.net" }, setup);
    writeDeviceRecord(sync, { ...peer, loadKey: seatKey(home) }, Date.now());
    const auth = { authorization: `Bearer ${token}` };
    if (renamed) {
      expect((await call(port, "GET", "/api/health", { host: "after.tail1234.ts.net" })).status).toBe(403);
      expect((await call(port, "PUT", "/api/devices/name", auth, { name: "Desk" })).status).toBe(200);
    }
    const snapshot = JSON.parse((await call(port, "GET", "/api/devices?load=1", auth)).body);
    expect(snapshot.loads?.studio).toEqual({ cpu: expect.any(Number), memUsed: expect.any(Number), memTotal: expect.any(Number) });
    expect(snapshot.loadTtlMs.studio).toBeGreaterThan(0);
    expect(snapshot.devices.find((item: { deviceId: string }) => item.deviceId === "studio")).toMatchObject({ checking: false, offline: false });
    expect((await call(port, "GET", "/api/devices", auth)).body).not.toContain('"load');
  }, 30_000);

  it.each([
    [false, false, -600_000], [false, true, 600_000],
    [true, false, 600_000], [true, true, -600_000],
  ])("rejects delayed pre-disconnect load (restart: %s, delivered after return: %s, skew: %d)", async (restart, afterReturn, skew) => {
    const { home, sync } = makeHome();
    const port = await freePort();
    const peer = { deviceId: "work", name: "Work", host: "work.tail1234.ts.net" };
    const status = join(home, "peer-health");
    const setup = join(home, "peer-health.mjs");
    const session = "0123456789abcdef";
    const nextSession = restart ? "fedcba9876543210" : session;
    const health = (online: boolean, metadata = {}) => writeFileSync(status, JSON.stringify({ online, ...metadata }));
    writeFileSync(setup, `
      import { readFileSync } from "node:fs";
      const fetch = globalThis.fetch;
      globalThis.fetch = (input, options) => {
        if (input === "https://${peer.host}/api/health") {
          const { online, ...metadata } = JSON.parse(readFileSync(${JSON.stringify(status)}, "utf8"));
          return Promise.resolve(Response.json({ app: "openmausbot", ...metadata }, { status: online ? 200 : 503 }));
        }
        if (input === "https://old.tail1234.ts.net/api/health") return Promise.resolve(Response.json({}, { status: 503 }));
        return fetch(input, options);
      };
    `);
    health(true, { session, sampleSeq: 101, sampleAgeMs: 100 });
    const token = await start(home, port, { ORBIT_REMOTE_HOST: "home.tail1234.ts.net" }, setup);
    const auth = { authorization: `Bearer ${token}` };
    const get = async (path: string) => JSON.parse((await call(port, "GET", path, auth)).body);
    const presence = async () => (await get("/api/devices")).devices.find((pc: { deviceId: string }) => pc.deviceId === peer.deviceId);
    const load = async () => (await get("/api/devices?load=1")).loads?.work;
    const at = Date.now() + skew;
    const publish = (cpu: number, seq: number, boot = session) => {
      writeDeviceRecord(sync, { ...peer, load: { cpu, memUsed: cpu, memTotal: 100, at, session: boot, seq } }, Date.now() + skew);
    };
    await expect.poll(presence, { timeout: 6_000 }).toMatchObject({ offline: false, checking: false });
    publish(91, 100);
    expect(await load()).toMatchObject({ cpu: 91 });
    health(false);
    await expect.poll(presence, { timeout: 6_000 }).toMatchObject({ offline: true });
    if (!afterReturn) publish(86, 101);
    health(true, restart ? { session: nextSession, sampleSeq: 200, sampleAgeMs: 100 } : { session, sampleSeq: 101, sampleAgeMs: 15_000 });
    await expect.poll(presence, { timeout: 6_000 }).toMatchObject({ offline: false });
    if (afterReturn) publish(86, 101);
    expect(await load()).toBeUndefined();
    publish(14, restart ? 200 : 102, nextSession);
    expect(await load()).toMatchObject({ cpu: 14 });
  }, 30_000);

  it("keeps readings out of the plain roster and serves only the current PC without live peer barriers", async () => {
    const { home, sync } = makeHome();
    const port = await freePort();
    const token = await start(home, port, {});
    const auth = { authorization: `Bearer ${token}` };
    const now = Date.now();
    const metrics = { cpu: 91, memUsed: 81, memTotal: 100 };
    const publish = (deviceId: string, lastSeen: number) => writeDeviceRecord(sync, {
      deviceId, name: deviceId, host: `${deviceId}.tail1234.ts.net`, load: { ...metrics, at: now + 600_000, session: "0123456789abcdef", seq: 101 },
    }, lastSeen);
    publish("work", now);
    publish("old", now - HOUR);
    expect((await call(port, "GET", "/api/devices?load=1")).status).toBe(401);
    const empty = await call(port, "GET", "/api/devices?load=1", auth);
    expect(empty.status).toBe(200);
    const measured = { cpu: expect.any(Number), memUsed: expect.any(Number), memTotal: expect.any(Number) };
    // This PC has no record in the folder yet: its own numbers come beside the list, and no peer's do.
    const unlisted = await call(port, "GET", "/api/devices", auth);
    expect(unlisted.body).not.toContain('"ownLoad"');
    expect(JSON.parse(empty.body)).toEqual({ ...JSON.parse(unlisted.body), ownLoad: measured });
    publish("home", now);
    const roster = await call(port, "GET", "/api/devices", auth);
    expect(roster.status).toBe(200);
    expect(roster.body).toContain('"deviceId":"work"');
    expect(roster.body).not.toContain('"load"');
    const snapshot = await call(port, "GET", "/api/devices?load=1", auth);
    expect(snapshot.status).toBe(200);
    expect(JSON.parse(snapshot.body)).toEqual({ ...JSON.parse(roster.body), loads: { home: { cpu: expect.any(Number), memUsed: expect.any(Number), memTotal: expect.any(Number) } }, loadTtlMs: { home: expect.any(Number) } });
    expect((await call(port, "GET", "/api/devices/load", auth)).status).toBe(404);
  }, 120_000);

  it("serves the first local and signed peer reads after 100 seconds awake without load polling", async () => {
    const { home, sync } = makeHome();
    const port = await freePort();
    const host = "home.tail1234.ts.net";
    const viewer = createFixtureHome("pc-load-viewer-");
    const peer = createPcLoadPeerAuth(viewer);
    const setup = join(home, "awake.mjs");
    writeFileSync(setup, `
      import "${pathToFileURL(join(root, "server/testing/clock-hook.ts")).href}";
      import { mock } from "node:test";
      mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
      process.on("message", (message) => {
        if (message !== "awake") return;
        for (let i = 0; i < 10; i++) mock.timers.tick(10_000);
        process.send("advanced");
      });
      globalThis.fetch = async () => Response.json({}, { status: 503 });
    `);
    const token = await start(home, port, {
      ORBIT_REMOTE_HOST: host, CLOCK_FILE: join(home, "clock"), CLOCK_CPU_COUNTERS: "1",
    }, setup);
    const server = child!;
    const idle = () => new Promise<void>((resolve) => {
      server.once("message", (message) => { expect(message).toBe("advanced"); resolve(); });
      server.send("awake");
    });
    const work = "work.tail1234.ts.net";
    writeDeviceRecord(sync, { deviceId: "work", name: "Work", host: work, loadKey: seatKey(viewer) }, Date.now());
    const remote = listDevices(sync, "work", Date.now()).find((device) => device.host === host)!;
    const health = vi.fn(async (_url: Parameters<typeof fetch>[0], options?: RequestInit) => {
      const res = await call(port, "GET", "/api/health", { host, ...Object.fromEntries(new Headers(options?.headers)) });
      return Response.json(JSON.parse(res.body), { status: res.status });
    });
    const presence = createDevicePresence(health, undefined, (device) => peer.headers("work", device.host, device.loadKey!));
    await idle();
    const local = await call(port, "GET", "/api/devices?load=1", { authorization: `Bearer ${token}` });
    expect(JSON.parse(local.body).loads?.home).toMatchObject({ cpu: 0, memTotal: expect.any(Number) });
    await idle();
    await presence.refreshLoads([remote], work);
    expect(presence.liveLoad(remote, work)?.sample).toMatchObject({ cpu: 0, memTotal: expect.any(Number) });
    expect(health).toHaveBeenCalledTimes(2);
  }, 30_000);

  it("shares a live sample on health only with a synced peer that proves its identity", async () => {
    const { home, sync } = makeHome();
    const port = await freePort();
    const host = "home.tail1234.ts.net";
    const work = { deviceId: "work", name: "Work", host: "work.tail1234.ts.net" };
    const viewer = createFixtureHome("pc-load-viewer-");
    const auth = createPcLoadPeerAuth(viewer);
    writeDeviceRecord(sync, { ...work, loadKey: seatKey(viewer) }, Date.now());
    const token = await start(home, port, { ORBIT_REMOTE_HOST: host });

    const health = async (headers: Record<string, string> = {}) => {
      const res = await call(port, "GET", "/api/health", { host, ...headers });
      return Response.json(JSON.parse(res.body), { status: res.status });
    };
    const devices = listDevices(sync, "work", Date.now());
    const remote = devices.find((device) => device.host === host)!;
    expect(remote.loadKey).toBeDefined();
    expect(JSON.parse(readFileSync(join(sync, "devices", "home.json"), "utf8"))).not.toHaveProperty("load");
    expect((await call(port, "GET", "/api/devices", { authorization: `Bearer ${token}` })).body).not.toContain('"loadKey"');
    expect(await (await health()).json()).not.toHaveProperty("load");
    expect(await (await health(auth.headers("old", host, remote.loadKey!))).json()).not.toHaveProperty("load");
    expect(await (await health({ [PC_LOAD_PROOF_HEADER]: `work.${"a".repeat(32)}.${"b".repeat(64)}` })).json()).not.toHaveProperty("load");

    const presence = createDevicePresence(vi.fn((_url, options) => health(Object.fromEntries(new Headers(options?.headers)))), undefined,
      (device) => auth.headers(work.deviceId, device.host, device.loadKey!));
    await expect.poll(() => {
      presence([remote], work.host);
      return presence.liveLoad(remote, work.host)?.sample;
    }, { timeout: 6_000 }).toMatchObject({
      cpu: expect.any(Number), memUsed: expect.any(Number), memTotal: expect.any(Number),
    });
  }, 120_000);

  it.each([true, false])("withholds previous load when health recovers before the next sample (previous load requested: %s)", async (requested) => {
    const { home, sync } = makeHome();
    const port = await freePort();
    const peer = { deviceId: "work", name: "Work", host: "work.tail1234.ts.net" };
    const status = join(home, "peer-health");
    const setup = join(home, "peer-health.mjs");
    writeFileSync(setup, `
      import { readFileSync } from "node:fs";
      const fetch = globalThis.fetch;
      globalThis.fetch = (input, options) => {
        if (input === "https://${peer.host}/api/health") {
          const state = readFileSync(${JSON.stringify(status)}, "utf8");
          return Promise.resolve(Response.json({ app: "openmausbot", session: "0123456789abcdef", sampleSeq: 101, sampleAgeMs: 15_000 }, { status: state === "online" ? 200 : 503 }));
        }
        if (input === "https://old.tail1234.ts.net/api/health") return Promise.resolve(Response.json({}, { status: 503 }));
        return fetch(input, options);
      };
    `);
    writeFileSync(status, "online");
    const skew = 600_000;
    const old = { cpu: 91, memUsed: 81, memTotal: 100 };
    const at = Date.now() + skew;
    const identity = { session: "0123456789abcdef", seq: 101 };
    writeDeviceRecord(sync, { ...peer, load: { ...old, at, ...identity } }, at);
    const token = await start(home, port, { ORBIT_REMOTE_HOST: "home.tail1234.ts.net" }, setup);
    const auth = { authorization: `Bearer ${token}` };
    const get = async (path: string) => {
      const response = await call(port, "GET", path, auth);
      expect(response.status).toBe(200);
      return JSON.parse(response.body);
    };
    const load = async () => (await get("/api/devices?load=1")).loads?.work;
    const presence = async () => (await get("/api/devices")).devices.find((device: { deviceId: string }) => device.deviceId === peer.deviceId);
    await expect.poll(presence, { timeout: 6_000 }).toMatchObject({ offline: false, checking: false });
    if (requested) expect(await load()).toEqual(old);

    writeFileSync(status, "offline");
    await expect.poll(presence, { timeout: 6_000 }).toMatchObject({ offline: true });
    writeDeviceRecord(sync, { ...peer, load: { ...old, at, ...identity } }, Date.now() + skew);
    writeFileSync(status, "online");
    await expect.poll(presence, { timeout: 6_000 }).toMatchObject({ offline: false, checking: false });
    expect(await load()).toBeUndefined();

    const fresh = { cpu: 14, memUsed: 32, memTotal: 100 };
    const returnedAt = Date.now() + skew;
    writeDeviceRecord(sync, { ...peer, load: { ...fresh, ...identity, seq: 102, at: returnedAt } }, returnedAt);
    expect(await load()).toEqual(fresh);
  }, 30_000);

  it("lists a reinstalled PC once with a renamed tailnet host or an older record", async () => {
    const { home, sync } = makeHome();
    const port = await freePort();
    const host = "home.tail1234.ts.net";
    const token = await start(home, port, { ORBIT_REMOTE_HOST: host });
    const own = JSON.parse(readFileSync(join(sync, "devices", "home.json"), "utf8"));
    const machine = z.string().regex(/^[0-9a-f]{32}$/).parse(own.machine);
    for (const prior of [
      { host: "home-before.tail1234.ts.net", machine },
      { host, machine: machine.slice(0, 16) },
      { host },
    ]) {
      writeDeviceRecord(sync, { deviceId: "home-before", name: "Home", ...prior }, Date.now() - 60_000);
      expect(await devices(port, token)).toEqual(["home", "old", "work"]);
    }
  }, 120_000);
});
