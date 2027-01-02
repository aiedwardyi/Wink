import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";

import { loadOrCreateSyncWorkspace } from "./profile-sync.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { harnessFetch as fetch, spawnHarness as spawn } from "./testing/harness-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { openSse } from "./testing/sse.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

let child: ChildProcess;
let home: string;
let syncHome: string;
let sync: string;
let base: string;
let stderr = "";

beforeAll(async () => {
  const port = await freePortBlock([0, 1]);
  base = `http://127.0.0.1:${port}`;
  home = createFixtureHome("omb-late-picture-");
  syncHome = createFixtureHome("omb-late-picture-sync-");
  mkdirSync(join(syncHome, "folder"));
  sync = realpathSync(join(syncHome, "folder"));
  const data = join(home, ".orbit");
  mkdirSync(data, { recursive: true });
  writeFileSync(join(data, "config.json"), JSON.stringify({ instances: { ghost: { driver: "not-a-real-driver", displayName: "Ghost" } } }));
  writeFileSync(join(data, "profile-sync.json"), JSON.stringify({
    workspaceId: loadOrCreateSyncWorkspace(sync, randomUUID()), deviceId: "home", folder: sync, syncChats: true, botMap: {}, syncedHashes: {},
  }));
  child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    cwd: join(SERVER_DIR, ".."),
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      OMB_PORT: String(port),
      OMB_WEBHOOK_PORT: String(port + 1),
      ORBIT_REMOTE_AUTO: "0",
      ORBIT_RELAY: "0",
      ORBIT_NO_WSL: "1",
    },
    windowsHide: true,
  });
  child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-4000); });
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      if ((await fetch(`${base}/api/health`)).ok) return;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline || child.exitCode !== null) throw new Error(`server never came up. stderr:\n${stderr}`);
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}, 45_000);

afterAll(async () => {
  await waitForExit(child, { signal: "SIGTERM" });
  removeTestData(home);
  removeTestData(syncHome);
});

it("tells the window when a picture reaches the folder the person picked", async () => {
  const stream = await openSse(`${base}/api/events`);
  try {
    await stream.until((frame) => frame.kind === "hello");
    expect((await fetch(`${base}/api/attachments/late.png`)).status).toBe(404);
    mkdirSync(join(sync, "pictures"), { recursive: true });
    writeFileSync(join(sync, "pictures", "late.png"), PIXEL);
    expect(await stream.until((frame) => frame.kind === "picture")).toMatchObject({ name: "late.png" });
    const picture = await fetch(`${base}/api/attachments/late.png`);
    expect(Buffer.from(await picture.arrayBuffer()).equals(PIXEL)).toBe(true);
  } finally {
    stream.close();
  }
}, 30_000);

it("serves the whole picture over a short one this PC was left with", async () => {
  const attachments = join(home, ".orbit", "attachments");
  mkdirSync(attachments, { recursive: true });
  writeFileSync(join(attachments, "cut.png"), PIXEL.subarray(0, 40));
  const short = await fetch(`${base}/api/attachments/cut.png`);
  expect(short.headers.get("cache-control")).toBe("no-store");
  expect((await short.arrayBuffer()).byteLength).toBe(40);
  mkdirSync(join(sync, "pictures"), { recursive: true });
  writeFileSync(join(sync, "pictures", "cut.png"), PIXEL);
  const whole = await fetch(`${base}/api/attachments/cut.png`);
  expect(Buffer.from(await whole.arrayBuffer()).equals(PIXEL)).toBe(true);
  expect(whole.headers.get("cache-control")).toContain("immutable");
});
