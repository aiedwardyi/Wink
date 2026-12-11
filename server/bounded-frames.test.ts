import { once } from "node:events";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { ThreadFacts, ThreadWindow } from "../shared/thread-facts.ts";
import { Store, type Message } from "./store.ts";
import { DATA_DIR } from "./config.ts";
import { closeMessageDb, replaceThread } from "./message-db.ts";
import { harnessFetch, spawnHarness } from "./testing/harness-auth.ts";
import { testHome } from "./testing/test-home.ts";

const root = process.env.ORBIT_FACTS_REFERENCE ?? join(import.meta.dirname, "..");
const port = 28_000 + Math.floor(Math.random() * 10_000);
const origin = `http://127.0.0.1:${port}`;
let child: ChildProcess;
let botId: string;
let botTask: string;
let imageTask: string;
let groupId: string;
let archive: string;
let smallArchive: string;
const row = (index: number): Message => ({ id: `m${index}`, at: index, role: "bot", kind: "text", text: `Row ${index}`, parentId: index ? `m${index - 1}` : null });
const small = Array.from({ length: 12 }, (_, index) => row(index));
const imageRows = Array.from({ length: 451 }, (_, index) => index === 450 ? row(index) : ({
  ...row(index), kind: "screen", shown: true, mime: "image/png", png: "AAAA",
} satisfies Message));
const launch = { ...row(2), kind: "launch", text: "Launched Scout | script\nSession: 12345678-a" } satisfies Message;
type FullWindow = ThreadWindow<Message> & { activeLeafId: string; facts: ThreadFacts<Message> };

beforeAll(async () => {
  mkdirSync(DATA_DIR, { recursive: true });
  const store = new Store(() => ({ instanceId: "fixture", model: "fixture" }));
  const bot = store.createBot({}, { seedMessages: false });
  botId = bot.id;
  botTask = store.createTask(bot.id, "Large branch", false)!.threadId;
  imageTask = store.createTask(bot.id, "Images", false)!.threadId;
  const group = store.createGroup("Room", [botId]);
  groupId = group.id;
  const main = group.threadId;
  smallArchive = store.createGroupTask(groupId, "Small archive")!.threadId;
  archive = store.createGroupTask(groupId, "Large archive")!.threadId;
  store.switchGroupTask(groupId, main);
  store.patchGroup(groupId, { hosted: { roomId: "fixture-room" } });
  replaceThread(smallArchive, small, "m11");
  const roomRows = Array.from({ length: 3_001 }, (_, index) => index === 2 ? launch : row(index));
  replaceThread(archive, roomRows, "m3000");
  const botRows = Array.from({ length: 5_001 }, (_, index) => row(index));
  botRows[4_001] = { ...row(4_001), parentId: null };
  botRows[30] = { ...row(30), kind: "options", card: { title: "Permission", subtitle: "Allow?", options: ["Yes", "No"], requestId: "permission", tool: "shell" } };
  replaceThread(botTask, botRows, "m4000");
  replaceThread(imageTask, imageRows, "m450");
  store.flushSaves();
  closeMessageDb();
  const profile = testHome();
  child = spawnHarness(process.execPath, [join(root, "server", "index.ts")], {
    cwd: root,
    env: { ...process.env, HOME: profile, USERPROFILE: profile, OMB_DATA_DIR: DATA_DIR, OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1), ORBIT_RELAY: "0", ORBIT_REMOTE_AUTO: "0", ORBIT_NO_WSL: "1" },
  });
  child.stdout?.resume();
  await vi.waitFor(async () => expect((await fetch(`${origin}/api/health`)).ok).toBe(true), { timeout: 20_000 });
});

afterAll(async () => {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const stopped = once(child, "exit");
  child.kill();
  await stopped;
});

it("opens an old branch at the leaf and carries its off-page approval inline", async () => {
  const response = await harnessFetch(`${origin}/api/bots/${botId}/tasks/${botTask}`, { method: "POST" });
  expect(response.ok).toBe(true);
  const { bot } = await response.json() as { bot: FullWindow };
  expect(bot.messages).toHaveLength(200);
  expect(bot.messages.at(-1)?.id).toBe(bot.activeLeafId);
  expect(bot.activeLeafId).toBe("m4000");
  expect(bot.olderCursor).toBe("m3801");
  expect(bot.facts.requests.map(({ id }: Message) => id)).toEqual(["m30"]);
});

it("keeps the original hosted archive bytes below the cutoff", async () => {
  const url = `${origin}/api/groups/${groupId}/tasks/`;
  const lean = await harnessFetch(`${url}${smallArchive}?messages=0`, { method: "POST" });
  expect(lean.ok).toBe(true);
  const { group: metadata } = await lean.json() as { group: Record<string, unknown> };
  const legacy = await harnessFetch(`${url}${smallArchive}`, { method: "POST" });
  expect(await legacy.text()).toBe(JSON.stringify({ group: { ...metadata, messages: small, activeLeafId: "m11" } }));
});

it("keeps the original 451-row inline image frame below the cutoff", async () => {
  const url = `${origin}/api/bots/${botId}/tasks/${imageTask}`;
  const lean = await harnessFetch(`${url}?messages=0`, { method: "POST" });
  expect(lean.ok).toBe(true);
  const { bot: metadata } = await lean.json() as { bot: Record<string, unknown> };
  const legacy = await harnessFetch(url, { method: "POST" });
  const body = await legacy.text();
  expect(JSON.parse(body).bot.messages).toHaveLength(imageRows.length);
  expect(body).toBe(JSON.stringify({ bot: { ...metadata, messages: imageRows, activeLeafId: "m450" } }));
});

it("carries complete worker facts in the first frame of a large hosted archive", async () => {
  const url = `${origin}/api/groups/${groupId}/tasks/`;
  const response = await harnessFetch(`${url}${archive}`, { method: "POST" });
  expect(response.ok).toBe(true);
  const { group } = await response.json() as { group: FullWindow };
  expect(group.messages).toHaveLength(200);
  expect(group.facts.workerRows).toEqual([launch]);
  expect(group.olderCursor).toBe("m2801");
});
