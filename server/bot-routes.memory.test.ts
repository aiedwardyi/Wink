import { copyFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import { createBotRoutes } from "./bot-routes.ts";
import { DATA_DIR } from "./config.ts";
import { createMemoryHealthCheck } from "./memory-health.ts";
import { markTalked, memorySyncDir, syncBotMemory, type MemorySyncLedger } from "./memory-sync.ts";
import { validatePickBinding } from "./pick-sources.ts";
import { applyPicks, type PickEntry } from "./picks.ts";
import { Store } from "./store.ts";
import { memoryHealth, readMemoryFile, workspaceDir, writeMemoryFile } from "./workspace.ts";

it("keeps a hand save made after the peer chatted before its snapshot arrived", async () => {
  const botId = "bot-a";
  const syncId = "shared-bot";
  const folder = join(DATA_DIR, "drive");
  const peerFolder = join(DATA_DIR, "peer-drive");
  const peerId = "bot-b";
  const store = new Store(() => ({ instanceId: "fixture", model: "fixture", mode: "automatic" }));
  store.createBot({ name: "Ada" }, { id: botId, seedMessages: false });
  const local: MemorySyncLedger = { bots: {} };
  const peer: MemorySyncLedger = { bots: {} };
  const sync = () => syncBotMemory(folder, syncId, workspaceDir(botId), local, { host: "local" });
  const syncPeer = () => syncBotMemory(peerFolder, syncId, workspaceDir(peerId), peer, { host: "peer" });
  const deliver = (from: string, to: string, device: string) => {
    const name = `${device}.json`;
    mkdirSync(memorySyncDir(to, syncId), { recursive: true });
    copyFileSync(join(memorySyncDir(from, syncId), name), join(memorySyncDir(to, syncId), name));
  };
  mkdirSync(folder);
  mkdirSync(peerFolder);
  writeMemoryFile(botId, "- Shared notes\n");
  sync();
  deliver(folder, peerFolder, local.device!);
  syncPeer();

  const now = Date.now();
  markTalked(peer, syncId, now - 1000);
  writeMemoryFile(peerId, "- Peer chat notes\n");
  syncPeer();

  const noteTalked = (id: string) => { if (id === botId) markTalked(local, syncId, now); };
  const deps: Partial<Parameters<typeof createBotRoutes>[0]> = {
    store,
    memoryHealthCheck: createMemoryHealthCheck({ health: memoryHealth }),
    refreshLookup: vi.fn(async () => {}),
  };
  // SAFETY: putMemory uses only the store, health check, recall refresh and activity callback.
  const routes = createBotRoutes(Object.assign(deps, { noteTalked }) as Parameters<typeof createBotRoutes>[0]);
  const text = "- My hand edit\n";
  const req = new IncomingMessage(new Socket());
  req.push(Buffer.from(JSON.stringify({ text, baseRevision: readMemoryFile(botId).revision })));
  req.push(null);
  const res = new ServerResponse(req);
  const writeHead = vi.spyOn(res, "writeHead");
  await routes.putMemory(req, res, ["", botId]);
  expect(writeHead).toHaveBeenCalledWith(200, expect.anything());
  // recall finds what the save left off the desk
  expect(deps.refreshLookup).toHaveBeenCalledExactlyOnceWith(botId);
  deliver(peerFolder, folder, peer.device!);
  expect(sync()["MEMORY.md"]).toBe("conflict");
  expect(readMemoryFile(botId).text).toBe(text);
});

it("shows an old pick only the screenshots on the message holding its quote, and never rewrites the file", async () => {
  const botId = "bot-shots";
  const store = new Store(() => ({ instanceId: "fixture", model: "fixture", mode: "automatic" }));
  store.createBot({ name: "Shots" }, { id: botId, seedMessages: false });
  const thread = store.bot(botId)!.threadId;
  store.appendMessage(thread, { role: "user", kind: "text", at: MINUTE, text: 'the Reddit cards on the settings page look off\n\n<attached-image path="/shots/settings.png"/>' });
  const pick = store.appendMessage(thread, { role: "user", kind: "text", at: MINUTE + 1, text: 'Reddit cards\n\n<attached-image path="/shots/forum.png"/>' });
  const both = store.appendMessage(thread, { role: "user", kind: "text", at: MINUTE + 2, text: 'also clicking the icon again closes it\n\n<attached-image path="/shots/one.png"/>\n\n<attached-image path="/shots/two.png"/>' });
  const text = [
    "# Decision timeline", "",
    "## 2026-11-17 10:00 | Forum look | current", "- Picked: C - Reddit cards", '- Said: "Reddit cards"', "- Files: /shots/settings.png; /shots/forum.png", `- At: ${pick.at}`, "",
    "## 2026-11-17 10:01 | Forum icon click | current", "- Picked: Clicking again closes it", '- Said: "clicking the icon again closes it"', "- Files: /shots/one.png; /shots/two.png", `- At: ${both.at}`, "",
  ].join("\n");
  const file = join(workspaceDir(botId), "memory", "decisions.md");
  mkdirSync(join(workspaceDir(botId), "memory"), { recursive: true });
  writeFileSync(file, text);
  // SAFETY: memoryTopic uses only the store.
  const routes = createBotRoutes({ store } as Parameters<typeof createBotRoutes>[0]);
  const res = new ServerResponse(new IncomingMessage(new Socket()));
  const end = vi.spyOn(res, "end");
  await routes.memoryTopic(res, ["", botId, "decisions.md"]);
  // SAFETY: the route answers decisions.md with its text and parsed entries.
  const body = JSON.parse(String(end.mock.calls[0]![0])) as { text: string; entries: { files: string[] }[] };
  expect(body.entries.map((entry) => entry.files)).toEqual([["/shots/forum.png"], ["/shots/one.png", "/shots/two.png"]]);
  expect(body.text).toBe(text);
  expect(readFileSync(file, "utf8")).toBe(text);
});

const MINUTE = new Date(2026, 10, 17, 10).getTime();

function timelineRoute(id: string) {
  const store = new Store(() => ({ instanceId: "fixture", model: "fixture", mode: "automatic" }));
  const { threadId } = store.createBot({ name: id }, { id, seedMessages: false });
  const memory = join(workspaceDir(id), "memory");
  const file = join(memory, "decisions.md");
  mkdirSync(memory, { recursive: true });
  // SAFETY: memoryTopic uses only the store.
  const routes = (from: Store) => createBotRoutes({ store: from } as Parameters<typeof createBotRoutes>[0]);
  const read = async (from = store, newest = false) => {
    const res = new ServerResponse(new IncomingMessage(new Socket()));
    const end = vi.spyOn(res, "end");
    const start = performance.now();
    await routes(from).memoryTopic(res, ["", id, "decisions.md"], newest);
    const ms = performance.now() - start;
    // SAFETY: Success cases read the parsed entries from the decisions route.
    return { status: res.statusCode, body: JSON.parse(String(end.mock.calls[0]![0])) as { text: string; entries: PickEntry[] }, ms };
  };
  const say = (thread: string, at: number, file: string, actedAt?: number) => store.appendMessage(thread, {
    role: "user", kind: "text", at, actedAt, text: `I choose B\n\n<attached-image path="${file}"/>`,
  });
  const save = (...picks: Parameters<typeof applyPicks>[1]) => writeFileSync(file, applyPicks("", picks)!.text);
  return { store, threadId, file, read, say, save };
}

const boundPick = (thread: string, answer: { id: string; at: number }, key: string, file: string) => ({
  kind: "pick" as const, thread, messageId: answer.id, questionId: answer.id, at: answer.at, key, picked: "B", said: "I choose B", files: [file],
});

it("hides ambiguous legacy pictures at the same exact timestamp without rewriting the timeline", async () => {
  const { file, threadId, say, read } = timelineRoute("bot-legacy-same-minute");
  say(threadId, MINUTE, "/shots/first.png");
  say(threadId, MINUTE, "/shots/second.png");
  const text = ["# Decision timeline", "", ...["", " (2)"].flatMap((suffix, i) => [
    `## 2026-11-17 10:00${suffix} | Menu ${i} | current`, "- Picked: B", '- Said: "I choose B"', "- Picture: /shots/winner.png", "- Over pictures: /shots/loser.png", "- Files: /shots/first.png; /shots/second.png", "",
  ])].join("\n");
  writeFileSync(file, text);
  const before = statSync(file).mtimeMs;
  const { body } = await read();
  expect(body.entries.map(({ picture, overPictures, files }) => [picture, overPictures, files])).toEqual([[undefined, [], []], [undefined, [], []]]);
  expect(body.text).toBe(text);
  expect(readFileSync(file, "utf8")).toBe(text);
  expect(statSync(file).mtimeMs).toBe(before);
});

it("drops legacy option pictures whose captions disagree with an exact-time pick", async () => {
  const { file, threadId, say, read } = timelineRoute("bot-legacy-option-mismatch");
  const answer = say(threadId, MINUTE, "/shots/settings.png");
  writeFileSync(file, [
    "# Decision timeline", "", "## 2026-11-17 10:00 | Settings | current", "- Picked: B - green cards", '- Said: "I choose B"',
    "- Picture: /shots/forum.png (B - blue cards)", "- Over: A - gray cards", "- Over pictures: /shots/forum-a.png (A - red cards)",
    "- Files: /shots/settings.png", `- At: ${answer.at}`, "",
  ].join("\n"));
  const [pick] = (await read()).body.entries;
  expect(pick).toMatchObject({ picked: "B - green cards", overPictures: [], files: ["/shots/settings.png"] });
  expect(pick?.picture).toBeUndefined();
});

it.each([false, true])("does not borrow either attachment for two old minute-only records, thread saved: %s", async (scoped) => {
  const { file, threadId, say, read } = timelineRoute(`bot-legacy-minute-only-${scoped}`);
  say(threadId, MINUTE, "/shots/first.png");
  say(threadId, MINUTE + 15_000, "/shots/second.png");
  writeFileSync(file, ["# Decision timeline", "", ...["", " (2)"].flatMap((suffix, i) => [
    `## 2026-11-17 10:00${suffix} | Menu ${i} | current`, "- Picked: B", '- Said: "I choose B"', "- Files: /shots/first.png; /shots/second.png", ...scoped ? [`- Thread: ${threadId}`] : [], "",
  ])].join("\n"));
  expect((await read()).body.entries.map(({ files }) => files)).toEqual([[], []]);
});

it("holds files and time on previously saved picks that claim the same answer", async () => {
  const { file, threadId, say, save, read } = timelineRoute("bot-old-shared-answer");
  const answer = say(threadId, MINUTE, "/shots/settings.png");
  save(...["Forum", "Settings"].map((key) => boundPick(threadId, answer, key, "/shots/settings.png")));
  const saved = readFileSync(file, "utf8");
  const { body } = await read();
  expect(body.entries.map(({ key, picked, binding, files, at }) => [key, picked, binding, files, at])).toEqual([
    ["Forum", "B", "unbound", [], undefined], ["Settings", "B", "unbound", [], undefined],
  ]);
  expect(body.text).toBe(saved);
  expect(readFileSync(file, "utf8")).toBe(saved);
});

it.each([false, true])("keeps the screenshot of an old minute-only pick when its minute holds only its own reply, thread saved: %s", async (scoped) => {
  const { file, threadId, say, read } = timelineRoute(`bot-legacy-one-minute-${scoped}`);
  say(threadId, MINUTE + 20_000, "/shots/solo.png");
  writeFileSync(file, ["# Decision timeline", "", "## 2026-11-17 10:00 | Menu | current", "- Picked: B", '- Said: "I choose B"', "- Files: /shots/solo.png", ...scoped ? [`- Thread: ${threadId}`] : [], ""].join("\n"));
  expect((await read()).body.entries.map(({ files, at, binding }) => [files, at, binding])).toEqual([[["/shots/solo.png"], undefined, undefined]]);
});

it("drops a saved time that points at another message, with the screenshot", async () => {
  const { store, file, threadId, read } = timelineRoute("bot-legacy-wrong-time");
  store.appendMessage(threadId, { role: "user", kind: "text", at: MINUTE, text: 'keep the red menu\n\n<attached-image path="/shots/menu.png"/>' });
  store.appendMessage(threadId, { role: "user", kind: "text", at: MINUTE + 60_000, text: "open the settings page" });
  writeFileSync(file, ["# Decision timeline", "", "## 2026-11-17 10:00 | Menu | current", "- Picked: Red menu", '- Said: "keep the red menu"', "- Files: /shots/menu.png", `- At: ${MINUTE + 60_000}`, ""].join("\n"));
  const [pick] = (await read()).body.entries;
  expect(pick).toMatchObject({ binding: "unbound", files: [] });
  expect(pick?.at).toBeUndefined();
});

it("holds the answer two verified picks claim, as an earlier build saved them", async () => {
  const { file, threadId, say, read } = timelineRoute("bot-verified-shared-answer");
  const answer = say(threadId, MINUTE, "/shots/settings.png");
  writeFileSync(file, ["# Decision timeline", "", ...["Forum", "Settings"].flatMap((key, i) => [
    `## 2026-11-17 10:00${i ? " (2)" : ""} | ${key} | current`, "- Picked: B", '- Said: "I choose B"', "- Files: /shots/settings.png", `- At: ${answer.at}`,
    `- Thread: ${threadId}`, `- Message: ${answer.id}`, `- Question: ${answer.id}`, "- Binding: verified", "",
  ])].join("\n"));
  expect((await read()).body.entries.map(({ key, binding, files, at }) => [key, binding, files, at])).toEqual([
    ["Forum", "unbound", [], undefined], ["Settings", "unbound", [], undefined],
  ]);
});

it("resolves an untagged legacy thumbnail to its room's thread from direct chat", async () => {
  const id = "bot-legacy-room";
  const { store, file, say, read } = timelineRoute(id);
  const room = store.createGroup("Review room", [id]);
  const path = "C:\\room\\legacy.png";
  const answer = say(room.threadId, MINUTE + 10, path);
  writeFileSync(file, `# Decision timeline\n\n## 2026-11-17 10:00 | Menu | current\n- Picked: B\n- Said: "I choose B"\n- Files: ${path}\n- At: ${answer.at}\n`);
  expect((await read()).body.entries[0]).toMatchObject({ thread: room.threadId, files: [path] });
});

it("reads the same picks from chats nobody has loaded, the newest first, and leaves them unloaded", async () => {
  const id = "bot-cold-chats";
  const { store, file, threadId, say, read } = timelineRoute(id);
  const room = store.createGroup("Review room", [id]);
  const [tabs, cards] = ["tabs.png", "cards.png"].map((name) => join(DATA_DIR, "attachments", name));
  const lines = ["# Decision timeline", ""];
  for (const [i, thread] of [threadId, room.threadId].entries()) {
    const at = MINUTE + i * 60_000;
    for (const [image, text] of [["tabs.png", "A - tabs"], ["cards.png", "B - cards"]]) {
      const shown = store.appendMessage(thread, { role: "bot", kind: "activity", at: at - 9_000, tool: { name: "mcp__agents__show_image", ok: true, summary: image } });
      store.appendMessage(thread, { role: "bot", kind: "screen", at: at - 9_000, parentId: shown.id, image, text });
    }
    store.appendMessage(thread, { role: "bot", kind: "text", at: at - 8_000, text: "Menu: A - tabs or B - cards?" });
    say(thread, at, "/shots/menu.png");
    lines.push(`## 2026-11-17 10:0${i} | Menu | current`, "- Picked: B - cards", "- Over: A - tabs", '- Said: "I choose B"', `- Picture: ${cards} (B - cards)`, `- Over pictures: ${tabs} (A - tabs)`, "- Files: /shots/menu.png", `- At: ${at}`, "");
  }
  for (let i = 10; i < 30; i++) {
    store.appendMessage(threadId, { role: "user", kind: "text", at: MINUTE + i * 60_000, text: `option ${i}` });
    lines.push(`## 2026-11-17 10:${i} | Item ${i} | current`, `- Picked: ${i}`, `- Said: "option ${i}"`, `- At: ${MINUTE + i * 60_000}`, "");
  }
  writeFileSync(file, lines.join("\n"));
  const { body } = await read();
  expect(body.entries.slice(0, 2).map(({ picture, overPictures, files }) => [picture?.path, overPictures[0]?.path, files])).toEqual([[cards, tabs, ["/shots/menu.png"]], [cards, tabs, ["/shots/menu.png"]]]);
  const cold = new Store(() => ({ instanceId: "fixture", model: "fixture", mode: "automatic" }));
  expect((await read(cold)).body).toEqual(body);
  expect((await read(cold, true)).body).toEqual({ name: "decisions.md", entries: body.entries.slice(-16), more: true, lanes: false });
  expect([threadId, room.threadId].map((thread) => cold.loaded(thread))).toEqual([false, false]);
  expect(readFileSync(file, "utf8")).toBe(lines.join("\n"));
});

it("tells with the newest picks of a result on an old one, and knows a line that waited since before them", async () => {
  const { store, file, threadId, read } = timelineRoute("bot-cold-late");
  const lines = ["# Decision timeline", ""];
  for (let i = 0; i < 20; i++) {
    const at = MINUTE + i * 60_000, waited = i === 19 && { at: MINUTE - 3_600_000, actedAt: at };
    store.appendMessage(threadId, { role: "bot", kind: "text", at: at - 1_000, text: `Which ${i}?` });
    const { id } = store.appendMessage(threadId, { role: "user", kind: "text", at, text: `option ${i}`, ...waited });
    lines.push(`## 2026-11-17 10:${String(i).padStart(2, "0")} | Item ${i} | current`, `- Picked: ${i}`, `- Said: "option ${i}"`, `- At: ${at}`, ...i ? [] : [`<!-- Actual ${JSON.stringify({ text: "It loads well now", who: "person", messageId: id, at: at + 1_000 })} -->`], "");
  }
  writeFileSync(file, lines.join("\n"));
  const cold = new Store(() => ({ instanceId: "fixture", model: "fixture", mode: "automatic" }));
  const whole = (await read(cold)).body.entries;
  expect(whole.at(-1)!.at).toBe(MINUTE + 19 * 60_000);
  expect((await read(cold, true)).body).toEqual({ name: "decisions.md", entries: whole.slice(-16), more: true, lanes: true });
  expect((await read(cold)).body.entries).toEqual(whole);
  store.appendMessage(threadId, { role: "user", kind: "text", at: MINUTE + 5 * 60_000, text: "other words" });
  expect((await read(new Store(() => ({ instanceId: "fixture", model: "fixture", mode: "automatic" })))).body.entries[5]!.at).toBeUndefined();
});

it("returns 500 for a decisions.md read error and 200 for a fresh bot", async () => {
  const { file, read } = timelineRoute("bot-read-error");
  expect(await read()).toMatchObject({ status: 200, body: { text: "", entries: [] } });
  mkdirSync(file);
  expect((await read()).status).toBe(500);
});

it.each([
  ["a minute heading", "bot-stale-minute", () => ["- Files: /shots/menu.png"]],
  ["a minute heading in its thread", "bot-stale-thread", (thread: string) => ["- Files: /shots/menu.png", `- Thread: ${thread}`]],
  ["a text-only pick's At", "bot-stale-at", () => [`- At: ${MINUTE}`]],
] as const)("prints no time when the quote is not at %s", async (_label, id, extra) => {
  const { store, threadId, file, read } = timelineRoute(id);
  store.appendMessage(threadId, { role: "user", kind: "text", at: MINUTE, text: "different work" });
  store.appendMessage(threadId, { role: "user", kind: "text", at: MINUTE + 60_000, text: 'keep the red menu\n\n<attached-image path="/shots/menu.png"/>' });
  writeFileSync(file, ["# Decision timeline", "", "## 2026-11-17 10:00 | Menu | current", "- Picked: Red menu", '- Said: "keep the red menu"', ...extra(threadId), ""].join("\n"));
  const [entry] = (await read()).body.entries;
  expect(entry).toMatchObject({ binding: "unbound", files: [] });
  expect(entry?.at).toBeUndefined();
});

it("keeps the time of text-only picks quoted at their At, two from one line", async () => {
  const { store, threadId, file, read } = timelineRoute("bot-text-at");
  const line = store.appendMessage(threadId, { role: "user", kind: "text", at: MINUTE + 15_000, text: "dark theme and tabs" });
  writeFileSync(file, ["# Decision timeline", "", ...["Theme", "Indent"].flatMap((key, i) => [
    `## 2026-11-17 10:00${i ? " (2)" : ""} | ${key} | current`, `- Picked: ${key === "Theme" ? "Dark" : "Tabs"}`, `- Said: "${key === "Theme" ? "dark theme" : "tabs"}"`, `- At: ${line.at}`, "",
  ])].join("\n"));
  expect((await read()).body.entries.map(({ at, binding }) => [at, binding])).toEqual([[line.at, undefined], [line.at, undefined]]);
});

it("keeps the bound screenshot and At when the answer lands on the exact minute", async () => {
  const { threadId, say, save, read } = timelineRoute("bot-exact-minute");
  const first = say(threadId, MINUTE, "/shots/forum.png");
  const second = say(threadId, MINUTE + 15_000, "/shots/settings.png");
  save(boundPick(threadId, first, "Forum", "/shots/forum.png"), boundPick(threadId, second, "Settings", "/shots/settings.png"));
  expect((await read()).body.entries).toMatchObject([
    { at: MINUTE, files: ["/shots/forum.png"] }, { at: MINUTE + 15_000, files: ["/shots/settings.png"] },
  ]);
});

it("keeps the pick attached to its original task when the user switches tasks", async () => {
  const id = "bot-cross-task";
  const { store, file, threadId, say, save, read } = timelineRoute(id);
  const answer = say(threadId, MINUTE + 1, "/shots/first.png");
  save({ ...boundPick(threadId, answer, "Forum", "/shots/first.png"), thread: undefined, messageId: undefined, questionId: undefined });
  const saved = readFileSync(file, "utf8");
  const files = async () => (await read()).body.entries[0]?.files;
  expect(await files()).toEqual(["/shots/first.png"]);
  const next = store.createTask(id)!;
  say(next.threadId, MINUTE + 2, "/shots/second.png");
  expect(await files()).toEqual(["/shots/first.png"]);
  store.switchTask(id, threadId);
  expect(await files()).toEqual(["/shots/first.png"]);
  expect(readFileSync(file, "utf8")).toBe(saved);
});

it("keeps the saved picture when an older action is delivered later", async () => {
  const { threadId, say, save, read } = timelineRoute("bot-late-delivery");
  const first = say(threadId, MINUTE + 1_000, "/shots/first.png");
  save(boundPick(threadId, first, "Forum", "/shots/first.png"));
  say(threadId, MINUTE + 1_400, "/shots/late.png", MINUTE + 800);
  expect((await read()).body.entries[0]?.files).toEqual(["/shots/first.png"]);
});

it("reads 100 bound picks without reading their 2,000-message transcript", async () => {
  const { store, threadId, save, read } = timelineRoute("bot-read-cost");
  let textReads = 0;
  const rows = Array.from({ length: 2_000 }, (_, i) => ({ id: `m${i}`, role: "user" as const, kind: "text" as const, at: MINUTE + i, get text() {
    textReads++;
    return 'I choose B\n\n<attached-image path="/shots/menu.png"/>';
  } }));
  const transcript = vi.spyOn(store, "messagesFor").mockReturnValue(rows);
  save(...rows.slice(0, 100).map((row, i) => {
    const pick = boundPick(threadId, row, `Menu ${i}`, "/shots/menu.png");
    const binding = validatePickBinding({ ...pick, over: [] }, { id: row.id, thread: threadId, at: row.at, files: pick.files });
    expect(binding).toBeDefined();
    return { ...pick, binding };
  }));
  const samples = [await read(), await read(), await read()];
  console.info(`Timeline 2,000 messages, 100 picks: ${samples.map(({ ms }) => ms.toFixed(1)).join(" / ")} ms (${textReads} text reads)`);
  expect(samples.every(({ body }) => body.entries.length === 100)).toBe(true);
  expect(textReads).toBe(0);
  expect(transcript).not.toHaveBeenCalled();
});
