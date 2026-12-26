import type { ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";

import { waitForExit } from "./testing/cleanup.ts";
import { spawnTestNode } from "./testing/harness-auth.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const HOST = "home.tail1234.ts.net";
const SHARED = "a".repeat(64);
const PIXEL = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1";
const homes: string[] = [];
let child: ChildProcess | undefined;

afterEach(async () => {
  await waitForExit(child, { signal: "SIGTERM" });
  child = undefined;
  for (const home of homes.splice(0)) removeTestData(home);
});

async function freePort(): Promise<number> {
  const listener = createServer();
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const { port } = z.object({ port: z.number() }).parse(listener.address());
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  return port;
}

/** A PC whose phones were linked before each got its own sign-in. */
function makeHome(): string {
  const home = createFixtureHome("remote-sign-ins-");
  homes.push(home);
  mkdirSync(join(home, "data"));
  mkdirSync(join(home, "ui"));
  writeFileSync(join(home, "ui/index.html"), "<h1>shell</h1>");
  writeFileSync(join(home, "data/config.json"), JSON.stringify({ instances: { ghost: { driver: "not-a-real-driver", displayName: "Ghost" } } }));
  writeFileSync(join(home, "data/remote-key.json"), JSON.stringify({ key: SHARED }));
  return home;
}

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

async function start(home: string) {
  await waitForExit(child, { signal: "SIGTERM" });
  const port = await freePort();
  let stderr = "";
  const harness = spawnTestNode(process.execPath, [join(root, "server/index.ts")], {
    cwd: root,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      HOME: home, USERPROFILE: home, OMB_DATA_DIR: join(home, "data"),
      OMB_STATIC_DIR: join(home, "ui"), OMB_PORT: String(port), OMB_WEBHOOK_PORT: "0",
      ORBIT_REMOTE_HOST: HOST, ORBIT_REMOTE_AUTO: "0", ORBIT_RELAY: "0", ORBIT_NO_WSL: "1",
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });
  child = harness;
  harness.stdout!.resume();
  harness.stderr!.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-4000); });
  const token = await new Promise<string>((resolve, reject) => {
    harness.on("message", (sent) => {
      const message = z.object({ type: z.literal("orbit:api-token"), token: z.string() }).safeParse(sent);
      if (message.success) resolve(message.data.token);
    });
    harness.once("exit", () => reject(new Error(`harness exited: ${stderr}`)));
  });
  const call = (method: string, path: string, headers: Record<string, string>, body?: string) =>
    new Promise<Reply>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port, method, path, headers }, (res) => {
        let text = "";
        res.on("data", (chunk) => { text += chunk; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
      });
      req.on("error", reject);
      req.end(body);
    });
  await expect.poll(() => call("GET", "/api/health", {}).then((reply) => reply.status, () => 0), { timeout: 30_000 }).toBe(200);

  /** A live page: resolves `ended` once this PC cuts it. */
  const live = (headers: Record<string, string>) =>
    new Promise<{ text: () => string; ended: Promise<void>; open: () => boolean }>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port, path: "/api/events", headers: { ...headers, accept: "text/event-stream" } }, (res) => {
        let text = "";
        let open = true;
        const ended = new Promise<void>((done) => res.once("close", () => { open = false; done(); }));
        res.on("data", (chunk) => { text += chunk; });
        res.on("error", () => {});
        resolve({ text: () => text, ended, open: () => open });
      });
      req.on("error", reject);
      req.end();
    });
  const pc = { authorization: `Bearer ${token}` };
  const link = async () => z.object({ url: z.string() }).parse(JSON.parse((await call("GET", "/api/remote-link", pc)).body)).url;
  const phones = async () => z.object({ phones: z.array(z.object({ id: z.string(), name: z.string(), lastSeenAt: z.number() })) }).parse(JSON.parse((await call("GET", "/api/phone/devices", pc)).body)).phones;

  /** A browser over the tailnet: its cookie jar, and what it sends. */
  const browser = (agent: string, jar = "") => {
    const visit = async (path: string, method = "GET", headers = {}, body?: string) => {
      const reply = await call(method, path, { host: HOST, "user-agent": agent, ...headers, ...(jar && { cookie: jar }) }, body);
      const set = reply.headers["set-cookie"]?.[0];
      if (set) jar = /Max-Age=0/.test(set) ? "" : set.split(";")[0]!;
      return reply;
    };
    return {
      visit,
      jar: () => jar,
      live: () => live({ host: HOST, "user-agent": agent, cookie: jar }),
      /** Opens a link the way a scan does; the app then asks for its chats. */
      scan: async (url: string) => {
        const { pathname, search } = new URL(url);
        const reply = await visit(`${pathname}${search}`);
        if (reply.status === 302) {
          await visit(reply.headers.location!);
          await visit("/api/bots");
        }
        return reply.status;
      },
    };
  };
  return { call, pc, link, phones, browser, live };
}

it("gives each linked phone its own sign-in, and removing one ends that one at once with its open page", async () => {
  const home = makeHome();
  const { call, pc, link, phones, browser } = await start(home);
  const [pixel, iphone] = [browser(PIXEL), browser(IPHONE)];
  expect(await pixel.scan(await link())).toBe(302);
  expect(await iphone.scan(await link())).toBe(302);
  expect(pixel.jar()).not.toBe(iphone.jar());
  const files = readdirSync(join(home, "data"), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  for (const phone of [pixel, iphone]) {
    const secret = phone.jar().split("=")[1]!;
    expect(files.filter((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8").includes(secret)).map((entry) => entry.name)).toEqual([]);
  }
  const listed = await phones();
  expect(listed.map((phone) => phone.name).sort()).toEqual(["Android phone", "iPhone"]);
  expect(listed.every((phone) => Date.now() - phone.lastSeenAt < 60_000)).toBe(true);

  const [pixelPage, iphonePage] = [await pixel.live(), await iphone.live()];
  const kept = await link();
  expect((await call("DELETE", `/api/phone/devices/${listed.find((phone) => phone.name === "Android phone")!.id}`, pc)).status).toBe(200);
  await pixelPage.ended;
  // The live stream reconnects first and cannot read its refusal: the page still has to learn why.
  expect((await pixel.visit("/api/events", "GET", { accept: "text/event-stream" })).status).toBe(401);
  const refused = await pixel.visit("/api/bots");
  expect([refused.status, JSON.parse(refused.body).code, pixel.jar()]).toEqual([401, "SIGNED_OUT", ""]);
  expect(await pixel.scan(kept)).toBe(401);
  expect((await iphone.visit("/api/bots")).status).toBe(200);
  expect(iphonePage.open()).toBe(true);
  expect((await phones()).map((phone) => phone.name)).toEqual(["iPhone"]);
}, 60_000);

it("moves a phone with the old shared cookie to its own on its next visit, then the shared key opens nothing", async () => {
  const home = makeHome();
  const first = await start(home);
  const old = `orbit_remote=${SHARED}`;
  const [phone, pcWindow, late] = [first.browser(IPHONE, old), first.browser("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Wink", old), first.browser(PIXEL, old)];
  // A page left open across the update keeps working until it loads again.
  expect((await phone.visit("/api/bots")).status).toBe(200);
  for (const one of [phone, pcWindow]) {
    expect((await one.visit("/")).status).toBe(200);
    expect(one.jar()).not.toBe(old);
    expect((await one.visit("/api/bots")).status).toBe(200);
  }
  expect((await first.phones()).map((one) => one.name).sort()).toEqual(["Windows PC", "iPhone"]);
  // Nobody is locked out by the others having moved.
  expect((await late.visit("/api/bots")).status).toBe(200);
  expect(await first.browser(PIXEL).scan(`https://${HOST}/remote?key=${SHARED}`)).toBe(401);

  // Every browser has dropped its old cookie by the day kept here.
  const path = join(home, "data/remote-link.json");
  const stored = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...stored, shared: { ...stored.shared, until: Date.now() - 1 } }));
  await waitForExit(child, { signal: "SIGTERM" });
  const second = await start(home);
  expect((await second.browser(PIXEL, old).visit("/api/bots")).status).toBe(401);
  for (const one of [phone, pcWindow]) expect((await second.browser(IPHONE, one.jar()).visit("/api/bots")).status).toBe(200);
}, 90_000);

it("lets one phone in per link, and an open Settings page hears of the next link at once", async () => {
  const { pc, link, phones, browser, live } = await start(makeHome());
  const settings = await live(pc);
  const used = await link();
  const { pathname, search } = new URL(used);
  // A chat app's preview of a sent link, or a reply lost on the way, leaves it good.
  const preview = browser("Preview");
  await preview.visit(`${pathname}${search}`);
  await preview.visit("/");
  expect(await link()).toBe(used);
  const first = browser(PIXEL);
  expect(await first.scan(used)).toBe(302);
  await expect.poll(() => settings.text()).toContain('"kind":"devices"');
  const next = await link();
  expect(next).not.toBe(used);
  expect(await browser(IPHONE).scan(used)).toBe(401);
  // A person who opens the used link gets the app, whose sign-in screen says what to do; the status stays.
  const page = await browser(IPHONE).visit(`${pathname}${search}`, "GET", { accept: "text/html,application/xhtml+xml,*/*;q=0.8" });
  expect([page.status, page.headers["content-type"], page.headers["cache-control"], page.headers["set-cookie"], page.body]).toEqual([401, "text/html", "no-store", undefined, "<h1>shell</h1>"]);
  expect(await browser(IPHONE).scan(next)).toBe(302);
  // A saved link still opens the phone that used it.
  expect(await first.scan(used)).toBe(302);
  expect((await first.visit("/api/bots")).status).toBe(200);
  expect(await phones()).toHaveLength(2);
}, 60_000);

it("sends a removed phone no more notifications, also when its app sent the address before its own sign-in arrived", async () => {
  const home = makeHome();
  const { call, pc, phones, browser } = await start(home);
  const phone = browser(IPHONE, `orbit_remote=${SHARED}`);
  const save = async (sent: number) => {
    const address = JSON.stringify({ endpoint: "https://fcm.googleapis.com/fcm/send/made-up", keys: { p256dh: "BA", auth: "AA" }, sent });
    const { status, body } = await phone.visit("/api/web-push/subscribe", "POST", { "content-type": "application/json" }, address);
    return [status, JSON.parse(body)];
  };
  const answers = [await save(20), await save(10)];
  const stands = [200, { ok: true, publicKey: JSON.parse((await phone.visit("/api/web-push")).body).publicKey, sent: 20 }];
  expect(answers).toEqual([stands, stands]);
  await phone.visit("/");
  const kept = () => JSON.parse(readFileSync(join(home, "data/web-push-subscriptions.json"), "utf8")).subscriptions;
  expect(kept()).toHaveLength(1);
  expect((await call("DELETE", `/api/phone/devices/${(await phones())[0]!.id}`, pc)).status).toBe(200);
  expect(kept()).toEqual([]);
}, 60_000);
