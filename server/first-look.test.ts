import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { expect, it, vi } from "vitest";

import { coldLoad, picturePages } from "./cold-thread.ts";
import { DATA_DIR } from "./config.ts";
import { prepareModelContext } from "./context-compaction.ts";
import { applySyncedRows, readMessage } from "./message-db.ts";
import { hasThreadPictures, PICTURES_DIR, publishUnsyncedPictures, republishPictures } from "./picture-sync.ts";
import { applyResolvedProjectFolder, checkProjectFolders } from "./project-folder.ts";
import { promptChat, savePromptRows, skipOutside } from "./prompt-chat.ts";
import { cancelQuickAsks } from "./quick-ask.ts";
import { Store, type Message } from "./store.ts";
import { countRows } from "./testing/count-rows.ts";
import { testHome } from "./testing/test-home.ts";
import { createThreadSyncV2Store } from "./thread-sync-v2-store.ts";

const fresh = () => new Store(() => ({ instanceId: "claude", model: "opus" }));
const lines = (count: number) => Array.from({ length: count }, (_, i): Message => ({
  id: `m${i}`, parentId: i ? `m${i - 1}` : null, at: Date.now(), role: i % 2 ? "bot" : "user", kind: "text",
  text: i % 2 ? "The tulips are in the window." : `Please move order ${i} into the window.`,
}));

it("lets the server answer during the first summary of a long chat", async () => {
  const messages = lines(20_000);
  let turns = 0;
  const count = () => { turns++; next = setImmediate(count); };
  let next = setImmediate(count);
  try {
    const result = await prepareModelContext({ messages, contextWindow: 200_000, taskRecordText: "Keep the shop open." });
    expect(result.status).toBe("ready");
    expect(turns).toBeGreaterThan(1);
  } finally {
    clearImmediate(next);
  }
});

it.each(["from", "replyTurnId"] as const)("lets other chats through while checking %s across a long turn", async (key) => {
  const messages = lines(1_000);
  messages[1]!.tool = { name: "Read" };
  messages[1]!.replyTurnId = "first";
  let answered = false;
  let readToEnd: boolean | undefined;
  let now = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  Object.defineProperty(messages[3]!, key, { get: () => {
    now += 20;
    setImmediate(() => { answered = true; });
  } });
  Object.defineProperty(messages[999]!, key, { get: () => { readToEnd ??= answered; } });
  try {
    await prepareModelContext({ messages, contextWindow: 200_000, taskRecordText: "Stock the shop." });
    expect(readToEnd).toBe(true);
  } finally {
    clock.mockRestore();
  }
});

it("never has to grow one map of every row while a chat loads", async () => {
  const { threadId } = fresh().createBot({}, { seedMessages: false });
  const rows = lines(6_000);
  applySyncedRows(threadId, rows, rows.at(-1)!.id);
  const store = fresh();
  let largest = 0;
  const { set } = Map.prototype;
  const writes = vi.spyOn(Map.prototype, "set").mockImplementation(function (this: Map<unknown, unknown>, key, value) {
    if (typeof value === "number" && rows[value]?.id === key) largest = Math.max(largest, this.size);
    return set.call(this, key, value);
  });
  try {
    await coldLoad(store, threadId);
  } finally {
    writes.mockRestore();
  }
  expect(store.loaded(threadId)).toBe(true);
  expect(store.activePath(threadId)).toEqual(rows);
  expect(largest).toBeLessThan(rows.length / 2);
});

it("uses the known places of a chat's rows after an edit and when saving its next start", async () => {
  const store = fresh();
  const { threadId } = store.createBot({}, { seedMessages: false });
  const rows = lines(6_000);
  applySyncedRows(threadId, rows, rows.at(-1)!.id);
  const cold = fresh();
  await coldLoad(cold, threadId);
  let links = 0;
  let kinds = 0;
  for (const row of cold.messagesFor(threadId).slice(0, 3_000)) {
    const { parentId, kind } = row;
    Object.defineProperty(row, "parentId", { get: () => (links++, parentId) });
    Object.defineProperty(row, "kind", { get: () => (kinds++, kind) });
  }
  const edited = cold.branchMessage(threadId, "m4000", "Move the roses.")!;
  const chat = await promptChat(cold, threadId, undefined, () => {});
  expect(chat.at(chat.path())).toBe(edited);
  expect(chat.path().at(-2)?.id).toBe("m3999");
  expect.soft(links).toBeLessThan(10);
  cold.appendCompaction(threadId, { v: 1, summary: "A shop.", coveredThroughId: "m3950", firstKeptId: null, contextWindow: 200_000, estimatedTokensBefore: 1000, sourceMessageCount: 3951 });
  kinds = 0;
  savePromptRows(threadId, cold.activePath(threadId), cold.messagesFor(threadId));
  expect(kinds).toBeLessThan(10);
});

it("skips outside and withdrawn lines without reading the other turns again", async () => {
  const { threadId } = fresh().createBot({}, { seedMessages: false });
  const rows = lines(100);
  Object.assign(rows[6]!, { webhook: true });
  rows[8]!.takenBack = true;
  applySyncedRows(threadId, rows, rows.at(-1)!.id);
  const store = fresh();
  await coldLoad(store, threadId);
  const path = store.activePath(threadId);
  let reads = 0;
  Object.defineProperty(path[0]!, "role", { get: () => (reads++, "user") });
  const skip = new Set<string>();
  skipOutside(path, skip);
  expect([...skip]).toEqual(["m6", "m8"]);
  expect(reads).toBe(0);
});

it("names a pre-task bot from its first typed words without opening the whole chat", () => {
  const store = fresh();
  const bot = store.createBot({}, { seedMessages: false });
  const rows = lines(50);
  rows[0]!.text = "  ";
  rows[2]!.text = "The winter flowers";
  applySyncedRows(bot.threadId, rows, rows.at(-1)!.id);
  delete bot.tasks;
  store.saveBots();
  const cold = fresh();
  expect(cold.activeTask(bot.id)?.title).toBe("The winter flowers");
  expect(cold.loaded(bot.threadId)).toBe(false);
});

it.each([false, true])("names an older task when its history becomes readable again (another save %s)", (save) => {
  const store = fresh();
  const bot = store.createBot({}, { seedMessages: false });
  const other = store.createBot({}, { seedMessages: false });
  applySyncedRows(other.threadId, lines(5), "m4");
  delete bot.tasks;
  delete other.tasks;
  store.saveBots();
  const file = join(DATA_DIR, `messages-${bot.threadId}.json`);
  writeFileSync(file, "[");
  const cold = fresh();
  expect(cold.oldFileWaits(bot.threadId)).toBe(true);
  if (save) cold.createBot({}, { seedMessages: false });
  const text = "Find the yellow flowers";
  writeFileSync(file, JSON.stringify([{ id: "a", role: "user", kind: "text", at: 1, text }]));
  const recovered = fresh();
  expect(recovered.messagesFor(bot.threadId)[0]?.text).toBe(text);
  expect(recovered.activeTask(bot.id)?.title).toBe(text);
});

it("names an older group from its first question without loading the rest", () => {
  const store = fresh();
  const group = store.createGroup("Shop", []);
  const rows = lines(500);
  rows[0]!.text = "The winter flowers";
  rows[20]!.parentId = "m16";
  applySyncedRows(group.threadId, rows, rows.at(-1)!.id);
  delete group.tasks;
  writeFileSync(join(DATA_DIR, "groups.json"), JSON.stringify([group]));
  const count = countRows();
  try {
    const cold = fresh();
    expect(cold.group(group.id)?.tasks?.[0]?.title).toBe("The winter flowers");
    expect(count.rows).toBeLessThan(30);
    expect(cold.loaded(group.threadId)).toBe(false);
  } finally {
    vi.restoreAllMocks();
  }
});

it("uses the displayed order for an older group with more than one root", () => {
  const group = fresh().createGroup("Shop", []);
  const rows = lines(9);
  rows[4]!.parentId = null;
  rows[4]!.text = "A different root";
  applySyncedRows(group.threadId, rows, "m3");
  delete group.tasks;
  writeFileSync(join(DATA_DIR, "groups.json"), JSON.stringify([group]));
  expect(fresh().group(group.id)?.tasks?.[0]?.title).toBe("A different root");
});

it("reads only quick questions and answers when stopping a loaded chat", async () => {
  const { id, threadId } = fresh().createBot({}, { seedMessages: false });
  const rows = lines(100);
  rows[6]!.quick = { state: "asked" };
  applySyncedRows(threadId, rows, rows.at(-1)!.id);
  const store = fresh();
  await coldLoad(store, threadId);
  let reads = 0;
  Object.defineProperty(store.messagesFor(threadId)[0]!, "kind", { get: () => (reads++, "text") });
  const all = vi.spyOn(store, "messagesFor");
  cancelQuickAsks(store, id, [threadId]);
  expect(all).not.toHaveBeenCalled();
  expect(store.row(threadId, "m6")?.quick?.state).toBe("handoff");
  expect(reads).toBe(0);
});

it("lets other chats in during the first search for a project folder", async () => {
  const userTexts = Array.from({ length: 80_000 }, (_, i) => `Please move order ${i} into the window.`);
  let reached = false;
  Object.defineProperty(userTexts, userTexts.length - 1, { get: () => (reached = true, "Roses") });
  const input = { userTexts, searchRoots: [], history: {} };
  const checking = checkProjectFolders(input);
  const readAll = reached;
  const checked = await checking;
  expect(reached).toBe(true);
  expect(readAll).toBe(false);
  reached = false;
  expect(applyResolvedProjectFolder({ ...input, checked, remember: () => {} })).toBeUndefined();
  expect(reached).toBe(false);
});

it("keeps the pin and forgets a ruled-out folder without rereading the chat", async () => {
  const remembered = mkdtempSync(join(DATA_DIR, "roses"));
  let reads = 0;
  const userTexts = ["not Roses"];
  Object.defineProperty(userTexts, 0, { get: () => (reads++, "not Roses") });
  const input = { pin: DATA_DIR, remembered, userTexts, history: {}, searchRoots: [], scoutName: () => "Roses" };
  const checked = await checkProjectFolders(input);
  reads = 0;
  let forgot = false;
  expect(applyResolvedProjectFolder({ ...input, checked, remember: () => {}, forget: () => { forgot = true; } })).toBe(DATA_DIR);
  expect(forgot).toBe(true);
  expect(reads).toBe(0);
});

it("finds no picture rows before the message database exists", async () => {
  const post = Worker.prototype.postMessage;
  const reader = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, read, transfer) {
    post.call(this, read.pictures ? { ...read, file: join(DATA_DIR, "missing.db") } : read, transfer);
  });
  try {
    expect((await picturePages("empty", 0).next()).done).toBe(true);
  } finally {
    reader.mockRestore();
  }
});

it("reads the rows after a chat's only picture just once", async () => {
  const { threadId } = fresh().createBot({}, { seedMessages: false });
  const rows = lines(1_000);
  rows[1]!.image = "roses.png";
  applySyncedRows(threadId, rows, rows.at(-1)!.id);
  const post = vi.spyOn(Worker.prototype, "postMessage");
  try {
    const sent = [];
    for await (const page of picturePages(threadId, 0)) sent.push(...page);
    expect(sent).toEqual([rows[1]]);
    expect(post.mock.calls.filter(([read]) => read.threadId === threadId && read.pictures)).toHaveLength(1);
  } finally {
    post.mockRestore();
  }
});

it("keeps fresh pictures in stored order across pages and branches", async () => {
  const { threadId } = fresh().createBot({}, { seedMessages: false });
  const rows = lines(300);
  const since = rows[0]!.at - 1;
  rows[0]!.at = since;
  for (const row of rows.slice(0, 140)) row.image = `${row.id}.png`;
  rows[143]!.pictures = { "a.png": "saved.png" };
  rows[148]!.text = '<attached-file path="b.png" />';
  rows[155]!.text = "![c](/api/attachments/c.png)";
  rows[156]!.text = '<attached-image path="d.png" />';
  rows[290]!.parentId = rows[20]!.id;
  applySyncedRows(threadId, rows, rows.at(-1)!.id);
  const sent = [];
  for await (const page of picturePages(threadId, since)) sent.push(...page.filter(hasThreadPictures));
  expect(sent).toEqual(rows.filter((row) => row.at > since && hasThreadPictures(row)));
});

it.each([
  { action: "poll", atPage: false }, { action: "republish", atPage: false },
  { action: "poll", atPage: true }, { action: "republish", atPage: true },
  { action: "poll", atPage: true, hidden: true }, { action: "republish", atPage: true, hidden: true },
])("reads a new picture during $action (page boundary $atPage, hidden $hidden)", async ({ action, atPage, hidden }) => {
  const { threadId } = fresh().createBot({}, { seedMessages: false });
  const folder = mkdtempSync(join(testHome(), "pics-"));
  const attachments = join(DATA_DIR, "attachments");
  mkdirSync(attachments, { recursive: true });
  const first = `${action}First.png`;
  const old = `${action}Old.png`;
  const updated = `${action}Fresh.png`;
  for (const name of [first, old, updated]) writeFileSync(join(attachments, name), "flowers");
  const rows: Message[] = [
    { id: "a", at: Date.now(), parentId: null, role: "user", kind: "text", image: first },
    { id: "b", at: Date.now(), parentId: "a", role: "user", kind: "text", image: old },
  ];
  if (hidden) for (const row of rows) {
    row.role = "bot";
    row.summarized = true;
  }
  applySyncedRows(threadId, rows, "b");
  const store = fresh();
  let edited = false;
  async function* pages(id: string, since: number) {
    for await (const page of picturePages(id, since)) {
      const edit = () => {
        store.patchRow(threadId, "b", { image: updated, summarized: false });
        edited = true;
      };
      if (atPage) queueMicrotask(edit);
      else setImmediate(edit);
      yield page;
    }
  }
  let now = 0;
  const syncs = () => true;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => atPage ? 0 : now += 10);
  try {
    if (action === "republish") await republishPictures(folder, DATA_DIR, threadId, pages, syncs);
    else await publishUnsyncedPictures({ folder, dataDir: DATA_DIR, threadIds: [threadId], messagesFor: pages, rowFor: readMessage, sentFiles: async () => [], syncs });
    expect(edited).toBe(true);
    expect(readMessage(threadId, "b")?.image).toBe(updated);
    expect([first, old, updated].filter(name => existsSync(join(folder, PICTURES_DIR, name)))).toEqual(hidden ? [updated] : [first, updated]);
  } finally {
    clock.mockRestore();
  }
});

it.each(["poll", "republish"] as const)("sends pictures on %s without loading a chat", async (action) => {
  const store = fresh();
  const { threadId, id } = store.createBot({}, { seedMessages: false });
  const folder = mkdtempSync(join(testHome(), "pictures-"));
  const name = `${action}.png`;
  mkdirSync(join(DATA_DIR, "attachments"), { recursive: true });
  writeFileSync(join(DATA_DIR, "attachments", name), "tulips");
  const rows = lines(6_000);
  rows[100]!.image = name;
  const cold = fresh();
  const target = { botId: id, botSyncId: "shop" };
  const sync = createThreadSyncV2Store({
    store: cold, dataDir: DATA_DIR, deviceId: "a", folder: () => folder, enabled: () => true,
    target: thread => thread === threadId ? target : null, bots: () => [target],
    running: () => false, project: message => message, imported: () => {}, maintenance: () => {},
  })!;
  try {
    applySyncedRows(threadId, rows, rows.at(-1)!.id);
    await sync[action]();
    const sent = join(folder, PICTURES_DIR, name);
    await expect.poll(() => existsSync(sent)).toBe(true);
    expect(readFileSync(sent, "utf8")).toBe("tulips");
    expect(cold.loaded(threadId)).toBe(false);
  } finally {
    await sync.close();
  }
});
