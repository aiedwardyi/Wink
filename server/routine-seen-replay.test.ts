// A desktop away while another one opens a chat full of seen runs still
// resumes from the replay ring and gets the notification it missed.
import type { ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { spawnHarness as spawn, harnessFetch as fetch } from "./testing/harness-auth.ts";
import { openSse } from "./testing/sse.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = join(SERVER_DIR, "..");
const RUNS = 45;

let child: ChildProcess;
let home: string;
let port = 0;
let stderr = "";
const origin = () => `http://127.0.0.1:${port}`;

const api = async (method: "POST" | "PATCH", path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${origin()}${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
};

beforeAll(async () => {
  port = await freePortBlock([0, 1]);
  home = createFixtureHome("omb-seen-replay-");
  mkdirSync(join(home, ".orbit"), { recursive: true });
  writeFileSync(
    join(home, ".orbit", "config.json"),
    JSON.stringify({ instances: { ghost: { driver: "not-a-real-driver", displayName: "Ghost" } } }),
  );
  const runs = Array.from({ length: RUNS }, (_, index) => ({
    id: `done-${index}`, routineId: "old-routine", routineName: "Old", botId: "gone", runOn: "maus",
    scheduledFor: index + 1, status: "completed", manual: false, createdAt: index + 1, finishedAt: index + 1,
  }));
  writeFileSync(join(home, ".orbit", "routines.json"), JSON.stringify({ routines: [], runs }));
  child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    cwd: ROOT,
    env: { ...process.env, HOME: home, USERPROFILE: home, OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1) },
    windowsHide: true,
  });
  child.stderr?.on("data", (chunk) => {
    stderr += chunk;
  });
  const deadline = Date.now() + 20_000;
  for (;;) {
    try {
      if ((await fetch(`${origin()}/api/health`)).ok) return;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}, 30_000);

afterAll(async () => {
  await waitForExit(child, { signal: "SIGTERM" });
  removeTestData(home);
});

it.each([
  [{ type: "unknown" }, "schedule.type"],
  [{ type: "once", at: "today" }, "schedule.at"],
  [{ type: "daily", time: "26:30" }, "schedule.time"],
  [{ type: "interval", minutes: 0 }, "schedule.minutes"],
  [{ type: "github", repo: "org", event: "opened" }, "schedule.repo"],
] as const)("names the bad schedule field for %j", async (schedule, field) => {
  const reply = await api("POST", "/api/routines", { name: "Nightly", prompt: "Report", botId: "gone", schedule });
  expect(reply.status).toBe(400);
  expect(reply.body.error).toContain(field);
});

describe("seen runs and replay", () => {
  it("keeps a missed notification in replay while a chat with many seen runs is opened", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, {
      name: "Scout",
      notifications: true,
      modelSelection: { instanceId: "ghost", model: "ghost-1" },
    })).status).toBe(200);
    const routine = await api("POST", "/api/routines", {
      name: "Nightly", prompt: "Report", botId: bot.id, runOn: "maus",
      schedule: { type: "once", at: Date.now() + 60_000 },
    });
    expect(routine.status).toBe(201);

    // desktop B goes away here
    const away = await openSse(`${origin()}/api/events`);
    const cursor = (await away.until((frame) => frame.kind === "hello")).cursor;
    away.close();

    const a = await openSse(`${origin()}/api/events`);
    try {
      await a.until((frame) => frame.kind === "hello");
      expect((await api("POST", `/api/routines/${routine.body.routine.id}/run`)).status).toBe(201);
      await a.until((frame) => frame.kind === "notify" && frame.notification?.botId === bot.id, 10_000);

      // desktop A opens the chat: each settled run re-posts every run still ringing, N(N+1)/2 in all
      let posts = 0;
      for (let first = 0; first < RUNS; first++) {
        for (let index = first; index < RUNS; index++) {
          expect((await api("POST", `/api/routine-runs/done-${index}/seen`)).status).toBe(200);
          posts++;
        }
      }
      expect(posts).toBe((RUNS * (RUNS + 1)) / 2);
    } finally {
      a.close();
    }

    const back = await openSse(`${origin()}/api/events?since=${encodeURIComponent(cursor)}`);
    try {
      expect(await back.until((frame) => frame.kind === "hello")).toMatchObject({ resumed: true });
      // a bot patch is an ordering barrier: every replayed frame is in by the time it lands
      expect((await api("PATCH", `/api/bots/${bot.id}`, { name: "Back" })).status).toBe(200);
      await back.until((frame) => frame.kind === "bot" && frame.bot?.id === bot.id && frame.bot?.name === "Back");
      const missed = back.frames.filter((frame) => frame.kind === "notify" && frame.notification?.botId === bot.id);
      expect(missed).toHaveLength(1);
      const seenFrames = back.frames.filter((frame) => frame.kind === "routine.run" && String(frame.run?.id).startsWith("done-"));
      expect(seenFrames).toHaveLength(RUNS);
    } finally {
      back.close();
    }
  }, 120_000);
});
