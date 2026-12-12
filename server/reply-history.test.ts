import { once } from "node:events";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { insertMessage } from "./message-db.ts";
import { replyActivity } from "./reply-activity.ts";
import { harnessFetch, spawnHarness } from "./testing/harness-auth.ts";
import { createFixtureHome } from "./testing/test-home.ts";
import { openWhatsNew } from "./whats-new.ts";

const now = new Date(2026, 10, 4, 16).getTime();
const earlier = [
  { engine: "claudeAgent", day: "2026-11-04", count: 2 },
  { engine: "codex", day: "2026-11-04", count: 1 },
];

it("shows earlier activity before the first local turn, including days outside the grid", () => {
  mkdirSync(DATA_DIR, { recursive: true });
  const activity = replyActivity(now, undefined, [...earlier, { engine: "codex", day: "2025-01-01", count: 4 }]);
  expect(activity).toMatchObject({ start: "2026-05-10", total: 7, since: "2025-01-01", busiest: { day: "2025-01-01", count: 4 } });
  expect(activity.counts.at(-1)).toBe(3);
  expect(activity.engines).toEqual([{ engine: "codex", count: 5 }, { engine: "claudeAgent", count: 2 }]);
});

it("combines installation day once, breaking ties late and keeping untagged sync rows out of shares", () => {
  mkdirSync(DATA_DIR, { recursive: true });
  for (let i = 0; i < 3; i++) insertMessage("t", { id: String(i), role: "bot", kind: "text", text: "ok", at: now });
  const rows = [...earlier, { engine: "codex", day: "2026-11-03", count: 6 }];
  const synced = replyActivity(now, undefined, rows);
  expect(synced.counts.slice(-2)).toEqual([6, 6]);
  expect(synced).toMatchObject({ busiest: { day: "2026-11-04", count: 6 }, total: 12 });
  expect(synced.engines).toEqual([{ engine: "codex", count: 7 }, { engine: "claudeAgent", count: 2 }]);
  expect(replyActivity(now, () => "claudeAgent", rows).engines[1]?.count).toBe(5);
  expect(replyActivity(now).total).toBe(3);
});

it("captures the pre-store install signal only once, even after bots are cleared", () => {
  const dir = createFixtureHome("first-start-");
  expect(openWhatsNew(dir, "1.0.0").fresh).toBe(true);
  expect(openWhatsNew(dir, "1.0.1").fresh).toBe(false);
  const restored = createFixtureHome("restored-");
  writeFileSync(join(restored, "messages.db"), "");
  expect(openWhatsNew(restored, "1.0.0").fresh).toBe(false);
});

it("serves the first open immediately and fills it from the idle worker without exporting session data", async () => {
  const home = createFixtureHome("history-");
  const data = join(home, ".orbit");
  const port = String(28000 + Math.floor(Math.random() * 10000));
  const folder = join(home, ".claude", "projects", "private-project");
  mkdirSync(folder, { recursive: true });
  const base = { entrypoint: "cli", timestamp: "2024-06-01T12:00:00Z", sessionId: "private-session" };
  writeFileSync(join(folder, "private-session.jsonl"), [
    { ...base, type: "user", message: { role: "user", content: "private-prompt" } },
    { ...base, type: "assistant", message: { role: "assistant", id: "private-id", stop_reason: "end_turn", content: [{ type: "text", text: "private-reply" }] } },
  ].map(row => JSON.stringify(row) + "\n").join(""));
  const server = spawnHarness(process.execPath, [join(import.meta.dirname, "index.ts")], {
    env: { ...process.env, HOME: home, USERPROFILE: home, OMB_PORT: port, OMB_DATA_DIR: data, OMB_APP_VERSION: "1.0.0",
      ORBIT_REMOTE_AUTO: "0", ORBIT_RELAY: "0", ORBIT_NO_WSL: "1" },
    windowsHide: true,
  });
  const get = async () => (await harnessFetch(`http://127.0.0.1:${port}/api/activity`)).json();
  try {
    await vi.waitFor(async () => expect(await get()).toMatchObject({ total: 0 }), { timeout: 15000 });
    expect(existsSync(join(data, "history-cache.json"))).toBe(false);
    await vi.waitFor(async () => expect(await get()).toMatchObject({ total: 1, localOnly: true }), { interval: 250, timeout: 14000 });
    expect(JSON.stringify(await get())).not.toContain("private-");
  } finally {
    if (server.exitCode === null) {
      const exited = once(server, "exit");
      server.kill();
      await exited;
    }
  }
}, 35000);
