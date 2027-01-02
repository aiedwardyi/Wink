import type { ChildProcess } from "node:child_process";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { readSyncOperations } from "./profile-sync.ts";
import type { BotRecord, GroupRecord, Message } from "./store.ts";
import { harnessFetch, harnessToken, spawnHarness, stopHarness } from "./testing/harness-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const homes = [createFixtureHome("sync-first-"), createFixtureHome("sync-second-")];
const folder = join(homes[0], "sync");
const recipes = join(homes[1], "Recipes");
const children: ChildProcess[] = [];
const question = "Which colour?";
const answer = "Use blue";
const book = { key: "proof", name: "Proof", summary: "Spelling", triggers: ["proofread"], instructions: "오탈자는 표로 정리해 주세요." };
const selection = { instanceId: "claude", model: "claude-sonnet-5" };

function seed(data: string) {
  const fast = Date.now() + 5 * 60_000;
  const write = (name: string, value: unknown) => writeFileSync(join(data, name + ".json"), JSON.stringify(value));
  const rows = (thread: string, lines: Partial<Message>[]) => write("messages-" + thread, lines.map((line, i) => ({
    id: thread + i, parentId: i ? thread + (i - 1) : null, role: "bot", kind: "text", at: i + 1, ...line,
  })));
  write("bots", ["Scout", "Cook"].map(name => ({
    id: name, name, threadId: name, title: "", description: "", color: "blue", notifications: false,
    modelSelection: selection, resumeCursors: {}, unread: false, computer: "off",
  })));
  rows("Cook", [{ role: "user", text: "Work in " + recipes, at: fast }]);
  rows("Scout", [{ role: "user", text: "Size six", at: fast }, { text: "Hello" }]);
  const task = (threadId: string, createdAt: number) => ({ threadId, title: threadId, createdAt });
  write("groups", ["one", "news", "ask", "pair"].map(id => ({
    id, threadId: id, name: id, createdAt: 1, bulletin: "", defaultResponder: { kind: "mentions" },
    memberIds: id === "pair" ? ["Scout", "Cook"] : ["Scout"], dm: id === "pair", unread: id === "pair",
    tasks: id === "pair" ? undefined : id === "one" ? [{ ...task("two", 2), pinnedMessageId: "two0" }, task("one", 1)] : [task(id, 1)],
  })));
  rows("one", [{ text: "First" }, { text: "Replacement" }]);
  rows("two", [{ text: "Second" }]);
  rows("pair", [{ text: "Started" },
    { kind: "options", card: { askUser: true, staysOpen: true, title: "Q", subtitle: "Which menu?", options: ["A", "B"] } },
    ...Array.from({ length: 50 }, () => ({ text: "Working", from: { botId: "Cook", name: "Cook", color: "blue" } }))]);
  rows("news", [{ role: "user", text: "Check" }, { text: "Started" },
    ...Array.from({ length: 240 }, () => ({ kind: "activity" as const, tool: { name: "read", ok: true } })),
    { text: "Done" }]);
  rows("ask", [{ kind: "options", at: fast, from: { botId: "Scout", name: "Scout", color: "blue" },
    card: { askUser: true, staysOpen: true, title: "Q", subtitle: question, options: ["Yes", "No"] } }]);
}

async function boot(index: number, port: number) {
  const home = homes[index];
  const data = join(home, "data");
  mkdirSync(data);
  if (!index) seed(data);
  const instance = { driver: "claudeAgent", displayName: "Fixture", config: { cli: join(import.meta.dirname, "testing/fake-claude-cli.ts") } };
  writeFileSync(join(data, "config.json"), JSON.stringify({ instances: { claude: instance } }));
  const base = `http://127.0.0.1:${port}`;
  const child = spawnHarness(process.execPath, [join(import.meta.dirname, "index.ts")], {
    cwd: join(import.meta.dirname, ".."),
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
      OMB_DATA_DIR: data, OMB_PORT: String(port), OMB_WEBHOOK_PORT: "0", OMB_THREAD_SYNC_V2: "1",
      ORBIT_REMOTE_AUTO: "0", ORBIT_RELAY: "0", ORBIT_NO_WSL: "1", FAKE_CLAUDE_MODE: "happy",
    },
  });
  children.push(child);
  let log = "";
  child.stderr!.on("data", chunk => { log += chunk; });
  await new Promise<void>((resolve, reject) => {
    child.stdout!.on("data", chunk => { if (String(chunk).includes("wink server on " + base)) resolve(); });
    child.once("exit", () => reject(new Error(log)));
  });
  async function api<T = unknown>(path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    const response = await harnessFetch(base + "/api/" + path, {
      method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
    });
    const result = await response.json();
    expect(response.ok, `${path} ${response.status} ${JSON.stringify(result)}`).toBe(true);
    // SAFETY: The fixture pairs each route with its response shape.
    return result as T;
  }
  const list = async (count = 200): Promise<{ bots: (BotRecord & { messages: Message[]; workspaceDir: string; rememberedProjectCwd: string | null })[]; groups: (GroupRecord & { messages: Message[]; hasMore?: boolean })[] }> =>
    api("bots?messages=" + count, "GET", undefined, { "x-open-chat": "Scout", "x-worker-status": "later" });
  const group = async (id: string, count?: number) => (await list(count)).groups.find(g => g.id === id)!;
  const bot = async (name: string) => (await list()).bots.find(b => b.name === name)!;
  const sync = async () => {
    await api("profile-sync", "PUT", { folder });
    await api("profile-sync/chats", "PUT", { enabled: true });
  };
  return { base, api, bot, group, sync, list, logs: () => log };
}

type Pc = Awaited<ReturnType<typeof boot>>;
let first: Pc, second: Pc;
const arrived = (check: () => Promise<void>) => vi.waitFor(check, { timeout: 30_000, interval: 200 });

beforeAll(async () => {
  mkdirSync(folder);
  mkdirSync(recipes);
  const port = await freePortBlock([0, 1, 2, 3]);
  [first, second] = await Promise.all([boot(0, port), boot(1, port + 2)]);
  await first.api("teams/import", "POST", {
    format: "openmaus.package", version: 1, package: {
      id: "editing", release: "1.0.0", name: "Editing", tagline: "Proofread", summary: "Spelling", category: "Writing",
      author: { name: "Desk" }, license: "MIT", outcomes: ["Clean copy"], setupMinutes: 1, requirements: { apps: [], capabilities: [] },
      agents: [{ key: "editor", name: "Editor", appearance: { color: "blue" }, playbooks: ["proof"] }], playbooks: [book],
    },
  });
  expect((await first.bot("Cook")).messages[0]?.text).toBe("Work in " + recipes);
  expect((await first.api<{ messages: Message[] }>("threads/two/messages")).messages[0]?.id).toBe("two0");
  expect((await first.group("ask")).messages[0]?.card?.subtitle).toBe(question);
  await first.sync();
  await arrived(async () => {
    const heads = readdirSync(folder, { recursive: true, encoding: "utf8" }).filter(path => path.endsWith("head.json"));
    expect(heads.map(path => path.split(/[\\/]/).at(-3)), first.logs()).toEqual(expect.arrayContaining(["one", "two", "news", "ask", "Cook", "Scout"]));
  });
  expect((await first.group("one")).tasks?.find(t => t.threadId === "two")?.pinnedMessageId).toBe("two0");
  await second.sync();
  await arrived(async () => {
    const chats = await second.list();
    expect(chats.bots.find(b => b.name === "Cook")?.messages.some(m => m.text === "Work in " + recipes)).toBe(true);
    expect(chats.groups.find(g => g.id === "ask")?.messages[0]?.card?.subtitle, second.logs()).toBe(question);
    expect(chats.groups.find(g => g.id === "news")?.messages.at(-1)?.text).toBe("Done");
    expect(chats.groups.find(g => g.id === "one")?.tasks).toHaveLength(2);
  });
});

afterAll(async () => {
  await Promise.all(children.map(stopHarness));
  for (const home of homes) removeTestData(home);
});

it("shares room pins and clears without sending inactive pins on update", async () => {
  const pin = async (from: Pc, to: Pc, pinnedMessageId: string | null, bulletin: string) => {
    await from.api("groups/one", "PATCH", { pinnedMessageId, bulletin });
    await from.api("profile-sync", "PUT", { folder });
    await arrived(async () => {
      const edit = readSyncOperations(folder).operations.find(op => op.changes?.bulletin === bulletin);
      expect(edit?.changes?.pinnedMessageId).toBe(pinnedMessageId);
    });
    await to.api("profile-sync", "PUT", { folder });
    await arrived(async () => expect((await to.group("one")).bulletin).toBe(bulletin));
  };
  expect.soft((await second.group("one")).tasks?.find(t => t.threadId === "two")?.pinnedMessageId).toBeUndefined();
  await pin(first, second, "one1", "pinned");
  expect((await second.group("one")).pinnedMessageId).toBe("one1");
  await pin(second, first, null, "cleared");
  expect((await first.group("one")).pinnedMessageId).toBeNull();
  expect((await first.group("one")).tasks?.find(t => t.threadId === "two")?.pinnedMessageId).toBe("two0");
});

it("keeps the assigned playbook through Export and import", async () => {
  expect((await first.bot("Editor")).playbooks).toEqual([book]);
  const { markdown } = await first.api<{ markdown: string }>("teams/export", "POST", { format: "package" });
  const { bots } = await second.api<{ bots: BotRecord[] }>("teams/import", "POST", markdown);
  expect(bots.find(bot => bot.name.startsWith("Editor"))?.playbooks).toEqual([book]);
});

it("skips older replies in a hidden bot room but counts them when a question shows", async () => {
  const hidden = await first.group("pair", 50);
  expect(hidden).toMatchObject({ dm: true, unread: true, hasMore: true });
  expect(hidden).not.toHaveProperty("earlierReplies");
  expect(await first.group("pair", 51)).toMatchObject({ earlierReplies: { count: 1 } });
});

it("counts both replies across a page of activity without moving the read line", async () => {
  await second.api("groups/news", "PATCH", { unread: true, readAt: 1 });
  const page = await second.group("news");
  expect(page.readAt).toBe(1);
  expect(page.hasMore).toBe(true);
  expect(page.messages).toHaveLength(200);
  const { groupUnreadCount } = await vi.importActual<{ groupUnreadCount(group: typeof page): number }>("../src/lib/unread.ts");
  expect(groupUnreadCount(page)).toBe(2);
  expect(groupUnreadCount(await second.group("news", 50))).toBe(2);
  await second.api("groups/news", "PATCH", { unread: true, readAt: 2 });
  expect(groupUnreadCount(await second.group("news"))).toBe(1);
  await second.api("groups/news", "PATCH", { unread: false });
  expect(groupUnreadCount(await second.group("news"))).toBe(0);
});

it("spends a fast PC's folder request on Clear", async () => {
  const bot = await second.bot("Cook");
  const path = "bots/" + bot.id;
  await second.api(path, "PATCH", { cwd: recipes, modelSelection: selection });
  await second.api(path, "PATCH", { cwd: null });
  await second.api(path + "/messages", "POST", { text: "Tell me a joke", threadId: bot.threadId });
  const task = async () => (await second.bot("Cook")).tasks!.find(t => t.threadId === bot.threadId)!;
  await arrived(async () => expect((await task()).cwd).toBeDefined());
  expect.soft((await second.bot("Cook")).rememberedProjectCwd).toBeNull();
  expect((await task()).cwd).toBe(bot.workspaceDir);
});

it("closes a fast PC's open question on the exact words typed here", async () => {
  const bot = await second.bot("Scout");
  const path = "bots/" + bot.id;
  await second.api(path, "PATCH", { modelSelection: selection });
  await second.api(path + "/messages", "POST", { text: answer, threadId: bot.threadId });
  await arrived(async () => expect((await second.bot("Scout")).messages.some(m => m.text === answer)).toBe(true));
  await second.api("internal/ask-user", "POST", {
    fromBotId: bot.id, fromThreadId: bot.threadId, question, answer, close: true,
  }, { authorization: "Bearer " + await harnessToken(second.base) });
  expect((await second.group("ask")).messages[0].card?.answered).toBeTruthy();
});

it("closes a group question on both PCs when the answer got here first", async () => {
  const question = "Which size?";
  const answer = "Size seven";
  const card = async (pc: Pc) => (await pc.api<{ messages: Message[] }>("threads/one/messages")).messages.find(m => m.card?.subtitle === question)?.card;
  await second.api("profile-sync/chats", "PUT", { enabled: false });
  await first.api("internal/ask-user", "POST", {
    fromBotId: (await first.bot("Scout")).id, fromThreadId: "one", question, choices: ["Yes", "No"],
  }, { authorization: "Bearer " + await harnessToken(first.base) });
  await arrived(async () => expect(await card(first)).toBeDefined());
  const bot = await second.bot("Scout");
  await second.api("bots/" + bot.id + "/messages", "POST", { text: answer, threadId: bot.threadId });
  await arrived(async () => expect((await second.bot("Scout")).messages.some(m => m.text === answer)).toBe(true));
  expect(await card(second)).toBeUndefined();
  await second.sync();
  await arrived(async () => expect(await card(second)).toBeDefined());
  const close = async (answer: string) => second.api("internal/ask-user", "POST", {
    fromBotId: bot.id, fromThreadId: bot.threadId, question, answer, close: true,
  }, { authorization: "Bearer " + await harnessToken(second.base) });
  await expect(close("Size six")).rejects.toThrow("internal/ask-user 400");
  await close(answer);
  expect((await card(second))?.answered).toBe("Answered in chat");
  await arrived(async () => expect((await card(first))?.answered).toBe("Answered in chat"));
});
