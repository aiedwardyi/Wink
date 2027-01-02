import type { ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { WARM_ROW_CAP } from "./cold-thread.ts";
import { DATA_DIR } from "./config.ts";
import { applySyncedRows, closeMessageDb, setActiveLeaf } from "./message-db.ts";
import { Store, type Message } from "./store.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { harnessFetch as fetch, spawnHarness as spawn } from "./testing/harness-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { testHome } from "./testing/test-home.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const PAGE = 200;
// Past the cap a group stays on disk until something reads all of it.
const order = Array.from({ length: WARM_ROW_CAP + 100 }, (_, i) => `l${i}`);
const lines = order.map((id, i): Message => ({ id, at: Date.UTC(2026, 11, 1) + i * 1000, role: i % 2 ? "bot" : "user", kind: "text", text: `line ${i}`, parentId: order[i - 1] ?? null }));

interface Page { messages: Message[]; hasMore: boolean }
const home = testHome();
const rooms: Record<string, string> = {};
let app: ChildProcess | undefined;
let url = "";
let stderr = "";

beforeAll(async () => {
  const store = new Store(() => ({ instanceId: "ghost", model: "ghost-2" }));
  const bot = store.createBot({ name: "Atlas" }, { seedMessages: false });
  // The second PC had the newest question and answer before the lines above them.
  for (const [name, saved] of Object.entries({ first: lines, second: [...lines.slice(-2), ...lines.slice(0, -2)] })) {
    rooms[name] = store.createGroup(name, [bot.id], false, undefined, { completed: true }).threadId;
    applySyncedRows(rooms[name], saved);
    setActiveLeaf(rooms[name], order.at(-1)!);
  }
  store.flushSaves();
  closeMessageDb();
  writeFileSync(join(DATA_DIR, "config.json"), JSON.stringify({ instances: { ghost: { driver: "not-a-real-driver", displayName: "Ghost" } } }));
  const port = await freePortBlock([0, 1]);
  url = `http://127.0.0.1:${port}`;
  app = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    cwd: join(SERVER_DIR, ".."),
    env: {
      ...process.env, HOME: home, USERPROFILE: home, OMB_DATA_DIR: DATA_DIR, OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1),
      OMB_THREAD_SYNC_V2: "1", ORBIT_REMOTE_AUTO: "0", ORBIT_RELAY: "0", ORBIT_NO_WSL: "1",
    },
  });
  app.stderr!.on("data", (chunk) => { stderr += chunk; });
  await vi.waitFor(async () => expect((await fetch(`${url}/api/health`).catch(() => null))?.ok, stderr.slice(-4000)).toBe(true), { timeout: 60_000, interval: 150 });
}, 120_000);

afterAll(() => waitForExit(app, { signal: "SIGTERM" }));

// SAFETY: The app answers these routes with its own groups and rows.
const read = async <T>(path: string) => (await (await fetch(url + path)).json()) as T;
const page = (room: string, query = "") => read<Page>(`/api/threads/${rooms[room]}/messages?limit=${PAGE}${query}`);
const listed = async (room: string) => (await read<{ groups: Array<Page & { threadId: string }> }>(`/api/bots?messages=${PAGE}`)).groups.find((group) => group.threadId === rooms[room])!;
const ids = ({ messages }: Page) => messages.map((row) => row.id);

/** Every older page, asked for from the first row, as the window does. */
async function scroll(room: string, first: Page) {
  const seen = ids(first);
  for (let { hasMore } = first; hasMore && seen.length < order.length * 2;) {
    const older = await page(room, `&before=${seen[0]}`);
    seen.unshift(...ids(older));
    hasMore = older.hasMore;
  }
  const known = new Set(seen);
  return { missing: order.filter((id) => !known.has(id)), twice: seen.filter((id, i) => seen.indexOf(id) !== i), ordered: seen.every((id, i) => id === order[i]) };
}
const whole = { missing: [], twice: [], ordered: true };

describe.each(["first", "second"])("a group longer than a page on the %s PC", (room) => {
  it("opens at its newest lines", async () => {
    expect(ids(await listed(room))).toEqual(order.slice(-PAGE));
  });

  it("opens from the list of old chats at its newest lines", async () => {
    expect(ids(await page(room))).toEqual(order.slice(-PAGE));
  });

  it("jumps to the newest line with the lines above it", async () => {
    expect(ids(await page(room, `&around=${order.at(-1)}`))).toEqual(order.slice(-PAGE));
  });

  it("scrolls to the top with each line once", async () => {
    expect(await scroll(room, await listed(room))).toEqual(whole);
  });

  it("scrolls to the top with each line once when the group comes into memory on the way", async () => {
    const first = await listed(room);
    expect((await fetch(`${url}/api/threads/${rooms[room]}/export`)).ok).toBe(true);
    expect(await scroll(room, first)).toEqual(whole);
  });
});
