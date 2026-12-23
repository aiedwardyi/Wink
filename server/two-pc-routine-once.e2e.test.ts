import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";

import { loadOrCreateSyncWorkspace } from "./profile-sync.ts";
import type { Routine } from "./routines.ts";
import type { Message } from "./store.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { harnessFetch as fetch, spawnHarness as spawn } from "./testing/harness-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";
import { closeTwoPcs, HIGH, twoPc } from "./testing/two-pcs.ts";
import type { PcRoutines } from "./testing/two-pcs-worker.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
let app: ChildProcess | undefined;
const homes: string[] = [];

const stop = () => waitForExit(app, { signal: "SIGTERM" });
afterEach(async () => {
  await stop();
  await closeTwoPcs();
  for (const home of homes.splice(0)) removeTestData(home);
});

it("the app gives its copy up once it reads the other PC's answer, and again when it stopped before that was saved", { timeout: 120_000 }, async () => {
  const [home, shared] = [createFixtureHome("routine-once-"), createFixtureHome("routine-once-sync-")];
  homes.push(home, shared);
  mkdirSync(join(shared, "folder"));
  const folder = realpathSync(join(shared, "folder"));
  const data = join(home, ".orbit");
  mkdirSync(data, { recursive: true });
  writeFileSync(join(data, "config.json"), JSON.stringify({ instances: { ghost: { driver: "not-a-real-driver", displayName: "Ghost" } } }));
  writeFileSync(join(data, "bots.json"), JSON.stringify([{
    id: "here", threadId: "thread", name: "Coach", title: "", description: "", notifications: false, color: "red", unread: false, section: "Work",
    modelSelection: { instanceId: "ghost", model: "ghost-2" }, resumeCursors: {}, computer: "off",
  }]));
  writeFileSync(join(data, "profile-sync.json"), JSON.stringify({
    workspaceId: loadOrCreateSyncWorkspace(folder, randomUUID()), deviceId: "pc-b", folder, syncChats: true, botMap: { here: "bot" }, syncedHashes: {},
  }));
  const port = await freePortBlock([0, 1]);
  const url = `http://127.0.0.1:${port}`;
  const start = async () => {
    app = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
      cwd: join(SERVER_DIR, ".."), windowsHide: true, stdio: "ignore",
      env: {
        ...process.env, HOME: home, USERPROFILE: home, OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1),
        OMB_THREAD_SYNC_V2: "1", ORBIT_REMOTE_AUTO: "0", ORBIT_RELAY: "0", ORBIT_NO_WSL: "1",
      },
    });
    await vi.waitFor(async () => expect((await fetch(`${url}/api/health`)).ok).toBe(true), { timeout: 30_000, interval: 150 });
  };
  // SAFETY: The app answers these routes with its own routines and bots.
  const routines = async () => ((await (await fetch(`${url}/api/routines`)).json()) as { routines: Routine[] }).routines.map((routine) => routine.id);
  const card = async (id: string) => ((await (await fetch(`${url}/api/bots`)).json()) as { bots: Array<{ messages: Message[] }> }).bots
    .flatMap((bot) => bot.messages).find((row) => row.card?.requestId === id)?.card;
  const confirm = (requestId: string) => fetch(`${url}/api/bots/here/respond`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId, behavior: "allow" }),
  });

  const other = twoPc("pc-a", HIGH, { folder });
  const [twice, once] = [await other.call<string>("routine"), await other.call<string>("routine")];
  await other.call("flush");
  await start();
  await vi.waitFor(async () => expect(await card(once)).toBeDefined(), { timeout: 30_000, interval: 200 });

  expect((await confirm(once)).status).toBe(200);
  const [alone] = await routines();
  expect((await fetch(`${url}/api/routines/${alone}`, { method: "DELETE" })).status).toBe(200);
  expect(await card(once)).toMatchObject({ answered: "allow" });
  expect((await card(once))!.routineRequest!.resultId).toBeUndefined();

  expect((await confirm(twice)).status).toBe(200);
  expect(await routines()).toHaveLength(1);
  await stop();
  const file = join(data, "routines.json");
  const before = readFileSync(file, "utf8");
  await other.call("routine", { id: twice, text: "allow" });
  await other.call("flush");
  const [kept] = (await other.call<PcRoutines>("routines")).routines;

  await start();
  await vi.waitFor(async () => expect(await routines()).toEqual([]), { timeout: 30_000, interval: 200 });
  expect(await card(twice)).toMatchObject({ answered: "allow", routineRequest: { resultId: kept!.id } });

  await stop();
  writeFileSync(file, before);
  await start();
  expect(await routines()).toEqual([]);
});
