import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { loadOrCreateSyncWorkspace, PROFILE_SYNC_CHANGES_DIR, readSyncOperations, syncValueHash } from "./profile-sync.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { harnessFetch as fetch, spawnHarness as spawn } from "./testing/harness-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = join(SERVER_DIR, "..");

let child: ChildProcess;
let home: string;
let syncHome: string;
let sync: string;
let port = 0;
let stderr = "";

function botOps(): Array<{ entityId: string; changes?: Record<string, unknown> }> {
  const dir = join(sync, PROFILE_SYNC_CHANGES_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.endsWith(".json")).map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")));
}

async function waitForPublishedBot(name: string) {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const op = botOps().find((op) => op.changes?.name === name);
    if (op) return op;
    if (Date.now() > deadline) throw new Error(`no sync pass: ${stderr.slice(-4000)}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

const bot = (id: string, name: string, description: string) => ({
  id, threadId: `${id}-thread`, name, title: "", description, notifications: false, color: "red", unread: false, section: "Work",
  modelSelection: { instanceId: "ghost", model: "ghost-2" }, resumeCursors: {}, computer: "off",
});
// Instructions saved past 4,000 before the save refused them
const long = { syncId: randomUUID(), description: "L".repeat(5_000) };

beforeAll(async () => {
  port = await freePortBlock([0, 1]);
  home = createFixtureHome("omb-bot-sync-long-");
  syncHome = createFixtureHome("omb-bot-sync-long-sync-");
  mkdirSync(join(syncHome, "folder"));
  sync = realpathSync(join(syncHome, "folder"));
  const data = join(home, ".orbit");
  mkdirSync(data, { recursive: true });
  writeFileSync(join(data, "config.json"), JSON.stringify({ instances: {
    ghost: { driver: "not-a-real-driver", displayName: "Ghost" },
    codex: { driver: "codex", enabled: false, config: { cli: join(SERVER_DIR, "testing", "fake-codex-app-server.ts") } },
  } }));
  writeFileSync(join(data, "bots.json"), JSON.stringify([
    bot("long", "Coach", long.description),
    bot("fresh", "Fresh", "F".repeat(5_000)),
    {
      ...bot("short", "Short", "Teaches Python"),
      modelSelection: { instanceId: "codex", model: "gpt-6.3-astra", effort: "high", mode: "pinned" },
    },
    ...["ultra", "persistent"].map((effort) => ({
      ...bot(effort, `Saved ${effort}`, "Teaches Python"),
      modelSelection: { instanceId: "codex", model: "gpt-6.3-astra", effort, mode: "pinned" },
    })),
  ]));
  const workspaceId = loadOrCreateSyncWorkspace(sync, randomUUID());
  // long was published as Tutor while its Instructions were short
  writeFileSync(join(data, "profile-sync.json"), JSON.stringify({
    workspaceId, deviceId: "home", folder: sync, syncChats: true,
    botMap: { long: long.syncId },
    syncedHashes: {
      [`bot:${long.syncId}:name`]: syncValueHash("Tutor"),
      [`bot:${long.syncId}:description`]: syncValueHash("Teaches Python"),
    },
  }));
  child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    cwd: ROOT,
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
  child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr.slice(-4000)}`);
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr.slice(-4000)}`);
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}, 45_000);

afterAll(async () => {
  await waitForExit(child, { signal: "SIGTERM" });
  removeTestData(home);
  removeTestData(syncHome);
});

describe("a bot whose Instructions sync refuses", () => {
  it("still syncs its other settings, and a new one waits whole", async () => {
    // a sync pass ran once the plain new bot is published
    await waitForPublishedBot("Short");
    const longOps = botOps().filter((op) => op.entityId === long.syncId).map((op) => op.changes ?? {});
    expect(longOps).toContainEqual(expect.objectContaining({ name: "Coach", color: "red", model: "ghost-2", sectionId: expect.any(String) }));
    expect(longOps.some((changes) => "description" in changes)).toBe(false);
    expect(botOps().filter((op) => op.changes?.name === "Fresh")).toEqual([]);
    expect(readSyncOperations(sync).invalidFiles).toEqual([]);
    expect(stderr.match(new RegExp(`kept bot ${long.syncId} description on this PC`, "g"))).toHaveLength(1);
  }, 120_000);

  it("publishes a new pinned Astra bot with the model ID older peers can import", async () => {
    expect((await waitForPublishedBot("Short")).changes).toMatchObject({
      instanceId: "codex", model: "gpt-6.2-astra", effort: "high", modelMode: "pinned",
    });
  }, 120_000);

  it.each(["ultra", "persistent"])("publishes saved Astra %s at Max so older peers can send", async (effort) => {
    expect((await waitForPublishedBot(`Saved ${effort}`)).changes).toMatchObject({
      instanceId: "codex", model: "gpt-6.2-astra", effort: "max", modelMode: "pinned",
    });
  }, 120_000);
});
