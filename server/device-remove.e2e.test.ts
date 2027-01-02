import type { ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";

import { waitForExit } from "./testing/cleanup.ts";
import { spawnTestNode } from "./testing/harness-auth.ts";
import { createFixtureHome } from "./testing/test-home.ts";

type Check = "at once" | "time-out";
const root = process.cwd();
const running: ChildProcess[] = [];
afterEach(async () => { await Promise.all(running.splice(0).map((child) => waitForExit(child, { signal: "SIGTERM" }))); });

async function freePort(): Promise<number> {
  const listener = createServer();
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const { port } = listener.address() as AddressInfo;
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  return port;
}

async function boot(check: Check) {
  const home = createFixtureHome("device-remove-");
  const sync = createFixtureHome("device-sync-");
  for (const dir of [join(home, "data"), join(home, "ui"), join(sync, "devices")]) mkdirSync(dir);
  const files = {
    [join(home, "ui/index.html")]: "<h1>shell</h1>",
    [join(home, "data/config.json")]: JSON.stringify({ instances: { ghost: { driver: "not-a-real-driver", displayName: "Ghost" } } }),
    [join(home, "data/bots.json")]: JSON.stringify([{ id: "fixture", threadId: "fixture-thread", name: "Fixture", title: "", description: "", notifications: false, color: "purple", unread: false,
      modelSelection: { instanceId: "ghost", model: "ghost" }, resumeCursors: {}, computer: "off" }]),
    [join(home, "data/profile-sync.json")]: JSON.stringify({ workspaceId: "ws-test", deviceId: "home", folder: sync }),
    [join(sync, "devices/work.json")]: JSON.stringify({ deviceId: "work", name: "Work", host: "work.tail1234.ts.net", relayHost: "bbbbbbbbbbbbbbbb.link.invalid", lastSeen: Date.now() - 2 * 60 * 60_000 }),
    [join(home, "power")]: "off",
    [join(home, "outside.mjs")]: [
      'import { readFileSync } from "node:fs";',
      'const on = () => readFileSync(' + JSON.stringify(join(home, "power")) + ', "utf8") === "on";',
      'const answers = {',
      '  "https://relay.link.invalid/v1/pcs": () => Response.json(on() ? [{ label: "bbbbbbbbbbbbbbbb", name: "Work" }] : []),',
      '  "https://relay.link.invalid/v1/status/bbbbbbbbbbbbbbbb": () => Response.json({ online: on() }),',
      '  "https://work.tail1234.ts.net/api/health": async (signal) => {',
      '      if (on()) return Response.json({ ok: true, app: "openmausbot" });',
      check === "at once" ? '      throw new TypeError("fetch failed");' : '      return await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));',
      '  },',
      '};',
      'globalThis.fetch = async (url, options) => answers[String(url)]?.(options?.signal) ?? new Response(null, { status: 404 });',
    ].join("\n"),
  };
  for (const [path, text] of Object.entries(files)) writeFileSync(path, text);
  const port = await freePort();
  let stderr = "";
  const child = spawnTestNode(process.execPath, ["--import", pathToFileURL(join(home, "outside.mjs")).href, join(root, "server/index.ts")], {
    cwd: root,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, OMB_DATA_DIR: join(home, "data"),
      OMB_STATIC_DIR: join(home, "ui"), OMB_PORT: String(port), OMB_WEBHOOK_PORT: "0", ORBIT_REMOTE_AUTO: "0", ORBIT_RELAY: "0", ORBIT_NO_WSL: "1",
      WINK_TEAM_RELAY: "link.invalid", ORBIT_REMOTE_HOST: "home.tail1234.ts.net",
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true,
  });
  running.push(child);
  child.stdout!.resume();
  child.stderr!.on("data", (chunk) => { stderr = (stderr + String(chunk)).slice(-3000); });
  const token = await new Promise<string>((resolve, reject) => {
    child.on("message", (value: any) => { if (value?.type === "orbit:api-token") resolve(value.token); });
    child.once("exit", () => reject(new Error("server ended: " + stderr)));
  });
  const send = (method: string, path: string, body?: object) => new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers: { authorization: "Bearer " + token, "content-type": "application/json" } }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => { try { resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null }); } catch (error) { reject(error); } });
    });
    req.on("error", reject);
    req.end(body && JSON.stringify(body));
  });
  await vi.waitFor(async () => { if ((await send("GET", "/api/health")).status !== 200) throw new Error("not up: " + stderr); }, { timeout: 60_000, interval: 100 });
  const idToken = "e." + Buffer.from(JSON.stringify({ sub: "me", iat: Date.now() / 1000 })).toString("base64url") + ".s";
  expect((await send("PUT", "/api/internal/google-account", { sub: "me", email: "me@example.invalid", refreshToken: "unused", idToken })).status).toBe(200);
  const bringBack = () => {
    const own = join(sync, "devices/home.json");
    const { removed, ...record } = JSON.parse(readFileSync(own, "utf8"));
    if (removed) writeFileSync(own, JSON.stringify(record));
  };
  const turn = (to: "on" | "off") => writeFileSync(join(home, "power"), to);
  return { send, bringBack, turn };
}

const moment = (time: number) => vi.waitFor(() => { if (Date.now() < time) throw new Error("not yet"); }, { timeout: 60_000, interval: 5 });

async function lane(check: Check, presses: number, offset: number) {
  const pc = await boot(check);
  let shown: { offline: boolean } | undefined;
  let asked = 0, applied = 0;
  // The open list: once a second, every 30th time with the load.
  const open = setInterval(async () => {
    const order = ++asked;
    try {
      const { devices } = (await pc.send("GET", order % 30 === 1 ? "/api/devices?load=1" : "/api/devices")).body;
      if (order < applied) return;
      applied = order;
      shown = devices.find((device: any) => device.deviceId === "work");
    } catch {}
  }, 1_000);
  const shows = (offline: boolean) => vi.waitFor(() => {
    if (!shown) pc.bringBack();
    if (shown?.offline !== offline) throw new Error("the list shows " + JSON.stringify(shown));
  }, { timeout: 40_000, interval: 10 });
  try {
    await shows(true);
    const pressed: number[] = [];
    for (let next = Date.now() + 1_000 + offset; pressed.length < presses; next += 2_370) {
      await moment(next);
      await shows(true);
      const { status } = await pc.send("DELETE", "/api/devices/work");
      if (status === 200) pc.bringBack();
      pressed.push(status);
    }
    pc.turn("on");
    await shows(false);
    const on = await pc.send("DELETE", "/api/devices/work");
    const justOn: string[] = [];
    for (const wait of [150, 1_100, 2_000]) {
      pc.turn("off");
      await shows(true);
      await moment(Date.now() + 2_000 + wait);
      await shows(true);
      pc.turn("on");
      await moment(Date.now() + wait);
      if (!shown?.offline) { justOn.push("no button"); continue; }
      const { status } = await pc.send("DELETE", "/api/devices/work");
      if (status === 200) pc.bringBack();
      justOn.push(status === 200 ? "removed" : "refused");
      await shows(false);
    }
    return { pressed, on: on.status + " " + on.body?.code, justOn };
  } finally {
    clearInterval(open);
  }
}

it("removes a PC that is off at any moment, never one that is on", async () => {
  const kinds: Check[] = ["at once", "time-out"];
  const results = await Promise.all(kinds.map(async (check) => {
    const lanes = await Promise.all([lane(check, 30, 0), lane(check, 30, 1_185)]);
    const pressed = lanes.flatMap((each) => each.pressed);
    const refused = pressed.filter(status => status !== 200);
    return { check, refused: refused.length, on: lanes.map(({ on }) => on) };
  }));
  expect(results).toEqual(kinds.map((check) => ({ check, refused: 0, on: ["409 pc-online", "409 pc-online"] })));
}, 280_000);
