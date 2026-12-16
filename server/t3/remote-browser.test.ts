import type { ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { harnessFetch, spawnHarness, stopHarness } from "../testing/harness-auth.ts";
import { freePortBlock } from "../testing/ports.ts";
import { createFixtureHome, removeTestData } from "../testing/test-home.ts";
import { chatRuntime } from "./platform.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
let child: ChildProcess, home: string, origin: string, cookie: string;

beforeAll(async () => {
  const port = await freePortBlock([0, 1]);
  origin = "http://127.0.0.1:" + port;
  home = createFixtureHome("remote-browser-");
  mkdirSync(join(home, ".orbit"), { recursive: true });
  // With every engine off the chat answers without starting one.
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ instances: {
    codex: { driver: "codex", enabled: false }, claude: { driver: "claudeAgent", enabled: false },
  } }));
  writeFileSync(join(home, ".orbit", "bots.json"), JSON.stringify([{
    id: "fixture", threadId: "fixture-thread", name: "Fixture", title: "", description: "", notifications: false,
    color: "purple", unread: false, modelSelection: { instanceId: "codex", model: "gpt-5.4" }, resumeCursors: {}, computer: "off",
  }]));
  // Spawned servers leave the new chat off unless a test asks for it.
  child = spawnHarness(process.execPath, [join(root, "server/index.ts")], { cwd: root, windowsHide: true, env: {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
    OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1), WINK_T3: "1",
    ORBIT_REMOTE_HOST: "wink-test.tail0000.ts.net", ORBIT_REMOTE_AUTO: "0", ORBIT_RELAY: "0", ORBIT_NO_WSL: "1",
  } });
  await vi.waitFor(async () => expect((await harnessFetch(origin + "/api/health")).ok).toBe(true), { timeout: 30_000, interval: 150 });
  cookie = "orbit_remote=" + JSON.parse(readFileSync(join(home, ".orbit", "remote-key.json"), "utf8")).key;
}, 40_000);

afterAll(async () => {
  await stopHarness(child);
  removeTestData(home);
});

async function call(path: string, headers: Record<string, string>, body?: object) {
  const res = await fetch(origin + path, { method: body ? "POST" : "GET", headers, body: body && JSON.stringify(body) });
  return [res.status, await res.json()];
}
const openSendStop = (headers: Record<string, string>) => Promise.all([
  call("/api/t3/screen?botId=fixture&chatId=fixture-thread", headers),
  call("/api/bots/fixture/messages", headers, ["not a message"]),
  call("/api/t3/bots/fixture/interrupt", headers, { threadId: "fixture-thread" }),
]);

it.skipIf(!chatRuntime())("opens the chat, sends and stops for a browser signed in with the remote key", async () => {
  // Nothing is running, so the chat itself answers the stop.
  expect(await openSendStop({ cookie })).toEqual([
    [200, { unavailable: true }], [400, { error: "Expected JSON" }], [409, { error: "The requested turn is no longer current" }],
  ]);
  // The shared stream belongs to the desktop app alone.
  expect((await call("/api/t3/screen/stream", { cookie }))[0]).toBe(404);
  const refused = [401, { error: "unauthorized" }];
  const unsigned: Record<string, string>[] = [{}, { cookie: "orbit_remote=" + "0".repeat(64) }];
  for (const headers of unsigned) {
    expect(await openSendStop(headers)).toEqual([refused, refused, refused]);
  }
});
