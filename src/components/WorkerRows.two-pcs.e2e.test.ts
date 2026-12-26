// Two real servers of one person and the workers list each of them shows for the same chat.
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";

import { listedFor } from "./WorkerRows";
import { shownWorkers, workerRuns } from "@/lib/worker-runs";
import { loadOrCreateSyncWorkspace } from "../../server/profile-sync.ts";
import { writeDeviceRecord } from "../../server/device-sync.ts";
import type { BotRecord, Message } from "../../server/store.ts";
import { waitForExit } from "../../server/testing/cleanup.ts";
import { harnessFetch as fetch, harnessToken, spawnHarness as spawn } from "../../server/testing/harness-auth.ts";
import { freePortBlock } from "../../server/testing/ports.ts";
import { createFixtureHome, removeTestData } from "../../server/testing/test-home.ts";
import { closeTwoPcs, HIGH, LOW, twoPc } from "../../server/testing/two-pcs.ts";

// The list's module reads the desktop bridge as it loads.
vi.hoisted(() => vi.stubGlobal("window", {}));

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const HOST_TOKEN = "worker-list-host";
const DAY = 86_400_000;
const running: ChildProcess[] = [];
const hosts: Server[] = [];
const homes: string[] = [];

afterEach(async () => {
  await Promise.all(running.splice(0).map((app) => waitForExit(app, { signal: "SIGTERM" })));
  for (const host of hosts.splice(0)) host.close();
  await closeTwoPcs();
  for (const home of homes.splice(0)) removeTestData(home);
});

const launch = (id: string, name: string): Partial<Message> => ({ role: "bot", kind: "launch", text: `Launched ${name}\nLabel: ${name}\nWorking folder: C:/made-up\nSession: ${id}` });
const stalled = (id: string, name: string): Partial<Message> => ({ role: "bot", kind: "note", workerSessionId: id,
  text: `[pane ${id.slice(0, 8)}] [${name}] STALLED: no screen change for 2 min and no report.` });

/** One PC: its data, its open helpers and the app on it. */
async function pc(deviceId: string, name: string, writer: string, folder: string) {
  const home = createFixtureHome("worker-list-");
  homes.push(home);
  const data = join(home, ".orbit");
  mkdirSync(data, { recursive: true });
  const chat = twoPc(deviceId, writer, { dataDir: data, folder });
  writeDeviceRecord(folder, { deviceId, name, host: `${deviceId}.example.ts.net` }, Date.now());
  const { id: botId } = await chat.call<BotRecord>("bot");
  const open = new Map<string, string>();
  const host = createServer((req, res) => {
    const url = new URL(req.url!, "http://host");
    const sessionId = url.searchParams.get("sessionId") ?? "";
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, enabled: true, count: 0, unknown: 0, counts: {}, runs: [], generations: {}, sessionId, label: open.get(sessionId), cwd: "C:/made-up", state: "live",
      panes: url.pathname.startsWith("/v1/bots") ? [...open].map(([id, label]) => ({ sessionId: id, label, main: false })) : {} }));
  }).listen(0, "127.0.0.1");
  hosts.push(host);
  await new Promise((resolve) => host.once("listening", resolve));
  let app: ChildProcess;
  let url = "";
  const api = async <T,>(path: string, body?: object) => {
    const res = await fetch(`${url}/api/${path}`, body && {
      method: "POST", body: JSON.stringify(body),
      headers: { "content-type": "application/json", authorization: `Bearer ${await harnessToken(url)}`, "x-orbit-terminal-host": HOST_TOKEN },
    });
    expect(res.ok, `${path} ${res.status}`).toBe(true);
    // SAFETY: the test reads only the fields it names.
    return await res.json() as T;
  };
  return {
    chat, open,
    async start() {
      writeFileSync(join(data, "config.json"), JSON.stringify({ instances: { test: { driver: "not-a-real-driver", displayName: "Test" } } }));
      writeFileSync(join(data, "profile-sync.json"), JSON.stringify({
        workspaceId: loadOrCreateSyncWorkspace(folder, randomUUID()), deviceId, folder, syncChats: true, botMap: { [botId]: "bot" }, syncedHashes: {},
      }));
      const port = await freePortBlock([0, 1]);
      url = `http://127.0.0.1:${port}`;
      app = spawn(process.execPath, [join(ROOT, "server", "index.ts")], {
        cwd: ROOT, windowsHide: true, stdio: "ignore",
        env: {
          ...process.env, HOME: home, USERPROFILE: home, OMB_DATA_DIR: data, OMB_USER_DATA: join(home, "user-data"), OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1),
          // SAFETY: The host listens on an IPv4 loopback TCP port.
          OMB_TERMINAL_URL: `http://127.0.0.1:${(host.address() as AddressInfo).port}`, OMB_TERMINAL_TOKEN: HOST_TOKEN, ORBIT_DEVICE_NAME: name,
          OMB_THREAD_SYNC_V2: "1", ORBIT_REMOTE_AUTO: "0", ORBIT_RELAY: "0", ORBIT_NO_WSL: "1",
        },
      });
      running.push(app);
      await vi.waitFor(async () => expect((await fetch(`${url}/api/health`)).ok).toBe(true), { timeout: 30_000, interval: 150 });
    },
    stop: () => waitForExit(app, { signal: "SIGTERM" }),
    /** What the terminal host says once its helpers of the last run are settled. */
    settled: () => api("internal/worker-launch", { mode: "panes", at: Date.now(), open: [...open.keys()] }),
    launch(id: string, name: string) {
      open.set(id, name);
      return api("internal/launch-note", { fromBotId: botId, sessionId: id });
    },
    async list() {
      const { bots } = await api<{ bots: Array<{ id: string; messages: Message[]; workerPermissions?: Message[] }> }>("bots");
      const { messages, workerPermissions } = bots.find((bot) => bot.id === botId)!;
      const livePanes = new Set(open.keys());
      return listedFor({ name: "Coach", runs: shownWorkers(workerRuns(messages, workerPermissions), livePanes), livePanes }).map(({ run, state }) => `${run.nick} ${state} on ${run.pc}`);
    },
  };
}

it("two PCs show the same workers: old ones clear, running ones stay, also when one PC was asleep", { timeout: 240_000 }, async () => {
  const shared = createFixtureHome("worker-list-sync-");
  homes.push(shared);
  mkdirSync(join(shared, "folder"));
  const folder = realpathSync(join(shared, "folder"));
  const [desk, laptop] = [await pc("pc-a", "Desk", LOW, folder), await pc("pc-b", "Laptop", HIGH, folder)];
  const same = async (list: string[]) => {
    await vi.waitFor(async () => expect([await desk.list(), await laptop.list()]).toEqual([list, list]), { timeout: 45_000, interval: 250 });
  };

  const now = Date.now();
  await desk.chat.call("append", { text: "Start the helpers", at: now - 4 * DAY });
  for (let i = 1; i <= 12; i++) {
    const id = randomUUID();
    const on = i > 9 ? laptop.chat : desk.chat;
    if (i === 10) {
      await desk.chat.call("flush");
      await laptop.chat.call("pull");
    }
    await on.call("append", { text: "", at: now - 3 * DAY + i * 1_000, patch: launch(id, `Old${i}`) });
    await on.call("append", { text: "", at: now - 3 * DAY + i * 1_000 + 500, patch: stalled(id, `Old${i}`) });
  }
  await laptop.chat.call("flush");
  await desk.chat.call("pull");
  const live = randomUUID();
  await desk.chat.call("append", { text: "", at: now - 1_000, patch: launch(live, "Live") });
  desk.open.set(live, "Live");
  await desk.chat.call("flush");
  await laptop.chat.call("pull");
  await closeTwoPcs();

  await Promise.all([desk.start(), laptop.start()]);
  await Promise.all([desk.settled(), laptop.settled()]);
  await same(["Live working on Desk"]);

  await desk.stop();
  await laptop.launch(randomUUID(), "Night");
  await laptop.launch(randomUUID(), "Dawn");
  desk.open.clear();
  await desk.start();
  await desk.settled();
  await same(["Night working on Laptop", "Dawn working on Laptop"]);

  await laptop.stop();
  await desk.launch(randomUUID(), "Day");
  laptop.open.clear();
  await laptop.start();
  await laptop.settled();
  await same(["Day working on Desk"]);
});
