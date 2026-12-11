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
const boundedHeaders = { "x-thread-facts": "1" };
let child: ChildProcess;
let botId: string;
let botTask: string;
let imageTask: string;
let groupId: string;
let archive: string;
let smallArchive: string;
let smallBotId: string;
const offscreenRooms: string[] = [];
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
  smallBotId = store.createBot({ name: "Small chat" }, { seedMessages: false }).id;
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
  const roomRows = Array.from({ length: 3_001 }, (_, index) => row(index));
  for (let index = 0; index < 3; index++) {
    const offscreen = store.createGroup(`Offscreen ${index}`, [botId]);
    offscreenRooms.push(offscreen.id);
    replaceThread(offscreen.threadId, roomRows, "m3000");
  }
  const from = { botId, name: "Scout", color: "blue" } as const;
  roomRows[0] = { ...row(0), role: "user", text: "Start the work" };
  roomRows[1] = { ...row(1), from, turnLineId: "m0", turnEnd: true };
  roomRows[2] = launch;
  roomRows[3] = { ...row(3), kind: "options", from, card: { title: "Choose", subtitle: "Which one?", options: ["Red", "Blue"], askUser: true, staysOpen: true } };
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

it("finding 1 keeps the fleet tail cheap and loads room facts on open", async () => {
  const response = await harnessFetch(`${origin}/api/bots?messages=200`, {
    headers: { ...boundedHeaders, "x-open-chat": smallBotId },
  });
  const { groups } = await response.json() as { groups: (FullWindow & { id: string; threadId: string })[] };
  const rooms = groups.filter(({ id }) => offscreenRooms.includes(id));
  expect(rooms).toHaveLength(3);
  for (const room of rooms) {
    expect(room.messages).toHaveLength(30);
    expect(room.facts).toBeUndefined();
  }
  const legacy = await harnessFetch(`${origin}/api/bots?messages=50`);
  const legacyFleet = await legacy.json() as { groups: (FullWindow & { id: string })[] };
  for (const room of legacyFleet.groups.filter(({ id }) => offscreenRooms.includes(id))) {
    expect(room.messages).toHaveLength(50);
    expect(room.facts).toBeUndefined();
  }
  const opened = await harnessFetch(`${origin}/api/threads/${rooms[0]!.threadId}/messages?open=1`, { headers: boundedHeaders });
  const page = await opened.json() as FullWindow;
  expect(page.messages).toHaveLength(200);
  expect(page.facts.requests).toEqual([]);
});

it("opens an old branch at the leaf and carries its off-page approval inline", async () => {
  const response = await harnessFetch(`${origin}/api/bots/${botId}/tasks/${botTask}`, { method: "POST", headers: boundedHeaders });
  expect(response.ok).toBe(true);
  const { bot } = await response.json() as { bot: FullWindow };
  expect(bot.messages).toHaveLength(200);
  expect(bot.messages.at(-1)?.id).toBe(bot.activeLeafId);
  expect(bot.activeLeafId).toBe("m4000");
  expect(bot.olderCursor).toBe("m3801");
  expect(bot.facts.requests.map(({ id }: Message) => id)).toEqual(["m30"]);
});

it("finding 11 gives a 1.0.327 phone an off-page approval and the newly selected sibling", async () => {
  const task = `${origin}/api/bots/${botId}/tasks/${botTask}`;
  const response = await harnessFetch(task, { method: "POST" });
  const { bot } = await response.json() as { bot: FullWindow };
  expect(bot.messages).toHaveLength(5_001);
  expect(bot.messages.find(({ id }) => id === "m30")?.card?.requestId).toBe("permission");
  expect(bot.facts).toBeUndefined();

  const select = (messageId: string) => harnessFetch(`${origin}/api/bots/${botId}/active-branch`, {
    method: "POST", headers: { ...boundedHeaders, "content-type": "application/json" }, body: JSON.stringify({ messageId }),
  });
  expect((await select("m4001")).ok).toBe(true);
  const cancel = new AbortController();
  const stream = await harnessFetch(`${origin}/api/events?screens=off`, { signal: cancel.signal });
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  let pending = "";
  async function nextFrame() {
    while (!pending.includes("\n\n")) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("Events stream closed");
      pending += chunk.value;
    }
    const end = pending.indexOf("\n\n");
    const data = pending.slice(0, end).split("\n").find((line) => line.startsWith("data: "));
    pending = pending.slice(end + 2);
    return data ? JSON.parse(data.slice(6)) : {};
  }
  try {
    expect((await nextFrame()).kind).toBe("hello");
    expect((await select("m10")).ok).toBe(true);
    let frame = await nextFrame();
    while (frame.kind !== "thread" && !(frame.kind === "bot" && frame.bot?.messages)) frame = await nextFrame();
    expect(frame.kind).toBe("bot");
    expect(frame.bot.activeLeafId).toBe("m4000");
    expect(frame.bot.messages.map(({ id }: Message) => id)).toContain("m4000");
  } finally {
    cancel.abort();
  }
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
  const response = await harnessFetch(`${url}${archive}`, { method: "POST", headers: boundedHeaders });
  expect(response.ok).toBe(true);
  const { group } = await response.json() as { group: FullWindow };
  expect(group.messages).toHaveLength(200);
  expect(group.facts.workerRows).toEqual([launch]);
  expect(group.olderCursor).toBe("m2801");
});

it("finding 7 reconstructs a waiting room member from its off-page turn and originating line", async () => {
  const response = await harnessFetch(`${origin}/api/groups/${groupId}/tasks/${archive}`, { method: "POST", headers: boundedHeaders });
  const { group } = await response.json() as { group: FullWindow };
  expect(group.facts.questions.map((message) => message.from?.botId)).toContain(botId);
  expect(group.facts.roomJobLines).toMatchObject([
    { id: "m0", author: { kind: "host" } },
    { id: "m1", tie: "m0", author: { kind: "bot", id: botId } },
  ]);
});
