import type { ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { readSyncOperations, syncOperationFileName } from "./profile-sync.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { spawnHarness as spawn, harnessFetch as fetch } from "./testing/harness-auth.ts";
import { openSse } from "./testing/sse.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = join(SERVER_DIR, "..");

let child: ChildProcess;
let home: string;
let port = 0;
let stderr = "";
const origin = () => `http://127.0.0.1:${port}`;

type RequestBody = Record<string, string | boolean | readonly (string | number)[]>;

const api = async (method: "GET" | "POST" | "PUT" | "PATCH", path: string, body?: RequestBody) => {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`${origin()}${path}`, init);
  return { status: res.status, body: await res.json() };
};

const listedIds = async () =>
  z.object({ bots: z.array(z.object({ id: z.string() }).passthrough()) })
    .parse((await api("GET", "/api/bots?messages=0")).body)
    .bots.map((bot) => bot.id);

async function start() {
  stderr = "";
  child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      OMB_PORT: String(port),
      OMB_WEBHOOK_PORT: String(port + 1),
    },
    windowsHide: true,
  });
  child.stderr?.on("data", (chunk) => {
    stderr += chunk;
  });
  const deadline = Date.now() + 20_000;
  for (;;) {
    try {
      const res = await fetch(`${origin()}/api/health`);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

beforeAll(async () => {
  port = await freePortBlock([0, 1]);
  home = createFixtureHome("omb-bot-order-");
  mkdirSync(join(home, ".orbit"), { recursive: true });
  writeFileSync(
    join(home, ".orbit", "config.json"),
    JSON.stringify({ instances: { ghost: { driver: "not-a-real-driver", displayName: "Ghost" } } }),
  );
  await start();
  for (const name of ["Ada", "Bea", "Cy"]) {
    expect((await api("POST", "/api/bots", { name })).status).toBe(201);
  }
}, 30_000);

afterAll(async () => {
  await waitForExit(child, { signal: "SIGTERM" });
  removeTestData(home);
});

describe("PUT /api/bots/order", () => {
  it("refuses a list that is not exactly the current bots", async () => {
    const ids = await listedIds();
    expect(ids.length).toBeGreaterThanOrEqual(3);
    const refused = [
      ids.slice(1),
      [...ids, ids[0]],
      [ids[0], ...ids.slice(0, -1)],
      [...ids.slice(1), "no-such-bot"],
      [...ids.slice(1), 7],
      ids.join(","),
    ];
    for (const botIds of refused) {
      expect((await api("PUT", "/api/bots/order", { botIds })).status).toBe(400);
    }
    expect(await listedIds()).toEqual(ids);
  });

  it("saves, broadcasts, and keeps a new order across a restart", async () => {
    const reversed = (await listedIds()).reverse();
    const stream = await openSse(`${origin()}/api/events`);
    try {
      await stream.until((frame) => frame.kind === "hello");
      expect((await api("PUT", "/api/bots/order", { botIds: reversed })).status).toBe(200);
      expect(await stream.until((frame) => frame.kind === "bots.order")).toMatchObject({ botIds: reversed });
    } finally {
      stream.close();
    }
    expect(await listedIds()).toEqual(reversed);

    await waitForExit(child, { signal: "SIGTERM" });
    await start();
    expect(await listedIds()).toEqual(reversed);
  });
});

it("fills missing ranks once and publishes only real changes after restart", async () => {
  const [first, second] = await listedIds();
  const created = await api("POST", "/api/groups", { name: "Shared", memberIds: [first] });
  const room = z.object({ group: z.object({ id: z.string() }) }).parse(created.body).group.id;
  const patch = { section: "Work", rank: "a0V" };
  expect((await api("PATCH", "/api/bots/" + first, patch)).status).toBe(200);
  expect((await api("PATCH", "/api/groups/" + room, { rank: "!invalid" })).status).toBe(400);
  expect((await api("PATCH", "/api/bots/" + second, { rank: "a".repeat(33) })).status).toBe(400);
  const seed = { ["bot:" + first]: "V000000S", ["bot:" + second]: "V000001S", ["group:" + room]: "V000002S",
    unassigned: "V000000S", "section:Work": "V000001S" };
  expect((await api("POST", "/api/sidebar/seed", seed)).status).toBe(200);
  expect((await api("PATCH", "/api/bots/sections", { id: "unassigned", rank: "z" })).status).toBe(200);
  expect((await api("POST", "/api/sidebar/seed", seed)).status).toBe(200);
  await waitForExit(child, { signal: "SIGTERM" });
  await start();
  const snapshot = (await api("GET", "/api/bots?messages=0")).body;
  expect(snapshot).toMatchObject({ sidebarRank: 1, sectionRanks: { unassigned: "z", "section:Work": "V000001S" } });
  expect(snapshot).toMatchObject({
    bots: expect.arrayContaining([expect.objectContaining({ id: first, ...patch })]),
    groups: expect.arrayContaining([expect.objectContaining({ id: room, rank: "V000002S" })]),
  });

  const folder = join(home, "sync");
  mkdirSync(folder);
  const sync = async () => {
    expect((await api("PUT", "/api/profile-sync", { folder })).status).toBe(200);
    expect((await api("PUT", "/api/profile-sync/chats", { enabled: true })).status).toBe(200);
    return readSyncOperations(folder).operations;
  };
  await expect.poll(async () => (await sync()).filter((op) => op.changes?.rank).length, { timeout: 12000 }).toBe(5);
  const operations = await sync();
  const ranks = operations.filter((op) => op.changes?.rank);
  expect(ranks).toHaveLength(5);
  for (const op of ranks) {
    expect(Object.keys(op.changes!)).toEqual(["rank"]);
    expect(syncOperationFileName(op)).toMatch(op.entity === "room" ? /\.room$/ : /\.rank$/);
    expect(op.recordedAt === 1).toBe(String(op.changes!.rank).endsWith("S"));
  }
  await api("PATCH", "/api/bots/" + first, { rank: patch.rank });
  await api("PATCH", "/api/groups/" + room, { rank: "V000002S" });
  expect((await sync()).filter((op) => op.changes?.rank)).toHaveLength(5);
  await api("PATCH", "/api/bots/" + second, { rank: "b" });
  await expect.poll(async () => (await sync()).some((op) => op.changes?.rank === "b"), { timeout: 12000 }).toBe(true);
  const newOps = (await sync()).filter((op) => !operations.some((prior) => prior.operationId === op.operationId));
  expect(newOps.map((op) => op.changes)).toEqual([{ rank: "b" }]);
}, 30_000);
