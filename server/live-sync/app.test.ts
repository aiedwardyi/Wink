import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { listDevices, writeDeviceRecord } from "../device-sync.ts";
import { FakeGoogle } from "../phone-relay/testing/google-issuer.ts";
import { seatKey } from "../rooms/seat-key.ts";
import { waitForExit } from "../testing/cleanup.ts";
import { spawnTestNode } from "../testing/harness-auth.ts";
import { createFixtureHome, removeTestData, testHome } from "../testing/test-home.ts";
import { createLiveSyncWire, type LiveSyncWire } from "./wire.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
let child: ChildProcess | undefined;
let laptop: LiveSyncWire | undefined;
const dirs: string[] = [];

afterEach(async () => {
  await laptop?.close();
  laptop = undefined;
  await waitForExit(child, { signal: "SIGTERM" });
  child = undefined;
  for (const dir of dirs.splice(0)) removeTestData(dir);
});

async function freePort(): Promise<number> {
  const listener = createServer();
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const port = z.object({ port: z.number() }).parse(listener.address()).port;
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  return port;
}

const call = (port: number, method: string, path: string, headers: Record<string, string> = {}, body?: Record<string, string>) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });

// This PC runs the app with chat sync on; the owner's laptop is a live sync wire in the test, reading the same folder.
async function homeWithLaptop(relay = false) {
  const home = createFixtureHome("live-sync-app-");
  mkdirSync(join(home, "data"));
  mkdirSync(join(home, "ui"));
  writeFileSync(join(home, "ui/index.html"), "<h1>shell</h1>");
  writeFileSync(join(home, "data/config.json"), JSON.stringify({ instances: { ghost: { driver: "not-a-real-driver", displayName: "Ghost" } } }));
  const sync = realpathSync(mkdtempSync(join(testHome(), "live-sync-app-sync-")));
  dirs.push(sync);
  writeFileSync(join(home, "data/profile-sync.json"), JSON.stringify({ workspaceId: "ws-test", deviceId: "home", folder: sync, syncChats: true }));
  const laptopDir = join(home, "laptop");
  mkdirSync(laptopDir);
  const laptopRecord = (lastSeen: number) => writeDeviceRecord(sync, {
    deviceId: "laptop", name: "Laptop", host: relay ? "" : "laptop.tail1234.ts.net", chatSync: 2,
    syncWriter: "fc000000-0000-4000-8000-000000000000", syncKey: seatKey(laptopDir),
  }, lastSeen);
  laptopRecord(Date.now());
  // Google and every other PC are fakes: tokens always refresh, Drive is empty, no tailnet host answers.
  const setup = join(home, "google.mjs");
  writeFileSync(setup, `
    import https from "node:https";
    import { syncBuiltinESMExports } from "node:module";
    import { appendFileSync } from "node:fs";
    if (${relay}) {
      https.request = (options) => {
        appendFileSync(new URL("requests", import.meta.url), options.hostname + options.path + "\\n");
        throw new Error("relay down");
      };
      syncBuiltinESMExports();
    }
    const fetch = globalThis.fetch;
    globalThis.fetch = async (input, options) => {
      const url = String(input?.url ?? input);
      if (url.startsWith("https://oauth2.googleapis.com/")) return Response.json({ access_token: "token", expires_in: 3600 });
      if (url.startsWith("https://")) return url.includes("googleapis.com") ? Response.json({ files: [] }) : new Response(null, { status: 503 });
      return fetch(input, options);
    };
  `);
  const port = await freePort();
  child = spawnTestNode(process.execPath, ["--import", pathToFileURL(setup).href, join(root, "server/index.ts")], {
    cwd: root,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      HOME: home, USERPROFILE: home, OMB_DATA_DIR: join(home, "data"),
      OMB_STATIC_DIR: join(home, "ui"), OMB_PORT: String(port), OMB_WEBHOOK_PORT: "0",
      ORBIT_REMOTE_AUTO: "0", ORBIT_NO_WSL: "1", OMB_THREAD_SYNC_V2: "1",
      ...(relay ? { WINK_TEAM_RELAY: "wink.test" } : { ORBIT_RELAY: "0", ORBIT_REMOTE_HOST: "home.tail1234.ts.net" }),
      WINK_GOOGLE_CLIENT_ID: "client", WINK_GOOGLE_CLIENT_SECRET: "secret",
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });
  let stderr = "";
  child.stdout!.resume();
  child.stderr!.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-4000); });
  const token = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`token timed out: ${stderr}`)), 30_000);
    child!.on("message", (value) => {
      const message = z.object({ type: z.literal("orbit:api-token"), token: z.string() }).safeParse(value);
      if (!message.success) return;
      clearTimeout(timer);
      resolve(message.data.token);
    });
    child!.once("exit", () => {
      clearTimeout(timer);
      reject(new Error(`app exited: ${stderr}`));
    });
  });
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  await vi.waitFor(async () => expect((await call(port, "GET", "/api/health")).status).toBe(200), { timeout: 30_000, interval: 100 });
  const session = { sub: "first", email: "owner@example.invalid", refreshToken: "refresh" };
  const account = relay ? { ...session, idToken: new FakeGoogle().token({ sub: session.sub }) } : session;
  expect((await call(port, "PUT", "/api/internal/google-account", headers, account)).status).toBe(200);
  // The app publishes its chat sync writer once chat sync runs.
  await vi.waitFor(() => expect(JSON.parse(readFileSync(join(sync, "devices/home.json"), "utf8")).syncWriter).toBeTruthy(), { timeout: 30_000, interval: 100 });

  laptop = createLiveSyncWire({
    dataDir: laptopDir,
    deviceId: () => "laptop",
    ownerSub: () => "first",
    workspaceId: () => "ws-test",
    devices: () => listDevices(sync, "laptop", Date.now()),
    sync: () => ({
      writerId: "fc000000-0000-4000-8000-000000000000",
      localPackets: () => null,
      missingPackets: () => null,
      progress: () => [],
      ingestLivePackets: async () => ({ applied: 0, rowsTouched: 0, sqlRowsTouched: 0, conflicts: 0, quarantined: 0, rejected: 0, staged: 0, duplicates: 0, deferred: false }),
    }),
    isThreadEligible: () => true,
    preview: () => {},
    pull: () => {},
    peerUrls: (device) => (device.deviceId === "home" ? [`http://127.0.0.1:${port}`] : []),
    receiverOptions: { allowInsecureHttp: true, retryMinMs: 50, retryMaxMs: 200, staleMs: 0 },
  });
  laptop.recheck();
  const wire = laptop;
  await vi.waitFor(() => expect(wire.peers()).toEqual([{ deviceId: "home", state: "connected" }]), { timeout: 20_000, interval: 50 });
  return { home, port, headers, wire, laptopRecord };
}

describe("live chat sync in the running app", () => {
  it("tries the team relay at sign-in with no tailnet and keeps both PCs out of the phone picker", async () => {
    const { home, port, headers } = await homeWithLaptop(true);
    await vi.waitFor(() => expect(readFileSync(join(home, "requests"), "utf8")).toContain("relay.wink.test/v1/enroll/google"));
    expect(JSON.parse((await call(port, "GET", "/api/phone-relay/status", headers)).body)).toMatchObject({ enabled: false, configured: false, state: "off" });
    expect(JSON.parse((await call(port, "GET", "/api/devices", headers)).body).devices).toEqual([]);
  }, 120_000);

  it("closes a removed PC's live link before the removal answers", async () => {
    const { port, headers, wire, laptopRecord } = await homeWithLaptop();
    // The laptop's presence went quiet long enough for the list to show it offline; no Drive download says so.
    laptopRecord(Date.now() - 20 * 60_000);
    expect((await call(port, "DELETE", "/api/devices/laptop", headers)).status).toBe(200);
    await vi.waitFor(() => expect(wire.peers()[0]?.state).not.toBe("connected"), { timeout: 1_000, interval: 10 });
  }, 120_000);

  it("closes every live link when the sync folder is disconnected", async () => {
    const { port, headers, wire } = await homeWithLaptop();
    expect((await call(port, "DELETE", "/api/profile-sync", headers)).status).toBe(200);
    await vi.waitFor(() => expect(wire.peers()[0]?.state).not.toBe("connected"), { timeout: 1_000, interval: 10 });
  }, 120_000);
});
