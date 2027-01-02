import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { buildMediaIndex, createMediaIndex } from "./media-index.ts";
import { closeMessageDb } from "./message-db.ts";
import { Store, type Message } from "./store.ts";
import { removeRows } from "./testing/remove-rows.ts";
import { removeTestData } from "./testing/test-home.ts";

// a test can hold every disk size read until it lets go
type Disk = { hold?: Promise<void>; arrived?: () => void };
const disk = vi.hoisted((): Disk => ({}));
vi.mock("node:fs/promises", async (load) => {
  const real = await load<typeof import("node:fs/promises")>();
  return { ...real, stat: async (...args: Parameters<typeof real.stat>) => { disk.arrived?.(); await disk.hold; return real.stat(...args); } };
});

const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });
const HOUR = 3_600_000;
const START = Date.UTC(2026, 0, 1);
const shot = (n: number): Message => ({ id: `m${n}`, at: START + n * HOUR, role: "bot", kind: "text", text: `[shot-${n}.png](C:\\w\\shot-${n}.png)` });
const upload = 'see\n<attached-image path="C:\\att\\abc-1.png" />\n<attached-file path="C:\\att\\notes.docx" name="notes.docx" size="2048" />';

describe("media index", () => {
  beforeEach(() => {
    closeMessageDb();
    removeTestData(DATA_DIR);
    mkdirSync(DATA_DIR, { recursive: true });
  });

  it("lets the server answer other requests while a long chat's list builds", async () => {
    let ran = false;
    const built = buildMediaIndex("t1", Array.from({ length: 10_000 }, (_, n) => shot(n))).then((index) => ({ index, ran }));
    setImmediate(() => { ran = true; });
    const { index, ran: answered } = await built;
    expect(answered).toBe(true);
    expect(index.ids).toHaveLength(10_000);
  });

  it("lists a whole chat in one answer, newest first, each file once", async () => {
    const path: Message[] = [
      { id: "u1", at: START - HOUR, role: "user", kind: "text", text: upload },
      ...Array.from({ length: 5_000 }, (_, n) => shot(n)),
      { id: "b1", at: START + 5_000 * HOUR, role: "bot", kind: "text", text: "Again: [shot-0.png](C:\\w\\shot-0.png), ![chart](https://example.com/chart.png) and [report.pdf](C:\\w\\report.pdf)" },
      { id: "b2", at: START + 5_001 * HOUR, role: "bot", kind: "text", text: "[gone.png](C:\\w\\gone.png)", summarized: true },
    ];

    const index = await buildMediaIndex("t1", path);

    expect(index.ids).toHaveLength(5_004);
    expect(index.ids.slice(0, 4)).toEqual(["b1", "b1", "b1", "m4999"]);
    expect(index.kind.slice(0, 4)).toBe("ulll");
    expect(index.name.slice(0, 4)).toEqual(["chart.png", "shot-0.png", "report.pdf", "shot-4999.png"]);
    expect(index.ref.slice(0, 4)).toEqual(["https://example.com/chart.png","C:\\w\\shot-0.png", "C:\\w\\report.pdf", "C:\\w\\shot-4999.png"]);
    expect(index.at[3]).toBe((START + 4_999 * HOUR) / 1000);
    expect(index.ids.slice(-3)).toEqual(["m1", "u1", "u1"]);
    expect(index.kind.slice(-2)).toBe("af");
    expect(index.name.slice(-2)).toEqual(["abc-1.png", "notes.docx"]);
    expect(index.ref.slice(-2)).toEqual(["", "C:\\att\\notes.docx"]);
  });

  it("answers again only when a file lands, and with the version alone when nothing changed", async () => {
    const store = new Store(selection);
    const { threadId } = store.createBot({}, { seedMessages: false });
    store.appendMessage(threadId, { role: "bot", kind: "text", text: "[a.png](C:\\w\\a.png)" });
    const media = createMediaIndex(store);

    const first = await media(threadId);
    expect("ids" in first && first.ids).toHaveLength(1);
    expect(await media(threadId, first.v)).toEqual({ v: first.v });

    store.appendMessage(threadId, { role: "user", kind: "text", text: "thanks" });
    expect(await media(threadId, first.v)).toEqual({ v: first.v });

    store.appendMessage(threadId, { role: "bot", kind: "text", text: "[b.pdf](C:\\w\\b.pdf)" });
    const next = await media(threadId, first.v);
    expect(next.v).not.toBe(first.v);
    expect("name" in next && next.name).toEqual(["b.pdf", "a.png"]);
  });

  it("keeps the list through plain notes and their edits, then drops a picture edited out", async () => {
    const store = new Store(selection);
    const { threadId } = store.createBot({}, { seedMessages: false });
    const picture = store.appendMessage(threadId, shot(1));
    const path = vi.fn(() => store.activePath(threadId));
    const media = createMediaIndex(store, path);
    const first = await media(threadId);
    for (let i = 0; i < 40; i++) {
      const note = store.appendMessage(threadId, { role: "bot", kind: "note", text: `[pane ${i}] working` });
      expect(await media(threadId, first.v)).toEqual({ v: first.v });
      store.patchMessage(threadId, note.id, { text: "finished" });
    }
    expect(await media(threadId)).toMatchObject({ ids: [picture.id] });
    expect(path).toHaveBeenCalledTimes(1);

    store.patchMessage(threadId, picture.id, { text: "removed" });
    expect(await media(threadId)).toMatchObject({ ids: [] });
  });

  it("drops a deleted picture from a held list", async () => {
    const store = new Store(selection);
    const { threadId } = store.createBot({}, { seedMessages: false });
    const picture = store.appendMessage(threadId, shot(1));
    const media = createMediaIndex(store);
    expect(await media(threadId)).toMatchObject({ ids: [picture.id] });

    removeRows(store, threadId, [picture.id]);
    expect(await media(threadId)).toMatchObject({ ids: [] });
  });

  it("follows a streamed reply and a branch switch", async () => {
    const store = new Store(selection);
    const { threadId } = store.createBot({}, { seedMessages: false });
    const ask = store.appendMessage(threadId, { role: "user", kind: "text", text: "draw it" });
    const reply = store.appendMessage(threadId, { role: "bot", kind: "text", text: "Working" });
    const media = createMediaIndex(store);
    expect(await media(threadId)).toMatchObject({ ids: [] });

    store.patchMessage(threadId, reply.id, { text: "Done: [plot.png](C:\\w\\plot.png)" });
    expect(await media(threadId)).toMatchObject({ ids: [reply.id], name: ["plot.png"] });

    store.branchMessage(threadId, ask.id, "draw it bigger");
    expect(await media(threadId)).toMatchObject({ ids: [] });
  });

  it("carries an attached file's size, and a linked file's from its disk", async () => {
    const store = new Store(selection);
    const { threadId } = store.createBot({}, { seedMessages: false });
    const report = join(DATA_DIR, "report.pdf");
    writeFileSync(report, "x".repeat(300));
    store.appendMessage(threadId, { role: "user", kind: "text", text: upload });
    store.appendMessage(threadId, { role: "bot", kind: "text", text: `[report.pdf](<${report}>), [gone.pdf](C:\\w\\gone.pdf) and [a.png](C:\\w\\a.png)` });

    const index = await createMediaIndex(store)(threadId);

    expect("size" in index && index.size).toEqual([300, null, null, null, 2048]);
  });

  it("follows a linked file that grows or goes, without reading the chat again", async () => {
    const store = new Store(selection);
    const { threadId } = store.createBot({}, { seedMessages: false });
    const report = join(DATA_DIR, "report.pdf");
    writeFileSync(report, "x".repeat(300));
    store.appendMessage(threadId, { role: "bot", kind: "text", text: `[report.pdf](<${report}>)` });
    const path = vi.fn(() => store.activePath(threadId));
    const media = createMediaIndex(store, path);
    const first = await media(threadId);
    expect(first).toMatchObject({ size: [300] });

    writeFileSync(report, "x".repeat(900));
    const note = store.appendMessage(threadId, { role: "bot", kind: "text", text: "Added the missing pages." });
    const grown = await media(threadId, first.v);
    expect(grown).toMatchObject({ size: [900] });
    expect(await media(threadId, grown.v)).toEqual({ v: grown.v });

    rmSync(report);
    store.patchMessage(threadId, note.id, { text: "Moved the report." });
    expect(await media(threadId, grown.v)).toMatchObject({ size: [null] });
    expect(path).toHaveBeenCalledTimes(1);
  });

  it("keeps a file that lands while the first index builds", async () => {
    const store = new Store(selection);
    const { threadId } = store.createBot({}, { seedMessages: false });
    store.appendMessage(threadId, { role: "bot", kind: "text", text: "[a.pdf](C:\\w\\a.pdf)" });
    const media = createMediaIndex(store);

    const building = media(threadId);
    store.appendMessage(threadId, { role: "bot", kind: "text", text: "[b.pdf](C:\\w\\b.pdf)" });
    const first = await building;

    expect("name" in first && first.name).toEqual(["a.pdf"]);
    expect(await media(threadId, first.v)).toMatchObject({ name: ["b.pdf", "a.pdf"] });
  });

  it("lists no local file a teammate's bot named in a hosted group", async () => {
    const text = "[plan.pdf](C:\\w\\plan.pdf) and ![chart](https://example.com/chart.png)";
    const own = { id: "b1", at: START, role: "bot", kind: "text", text, author: { kind: "bot", id: "bot-1", name: "Bot" } } satisfies Message;
    const theirs = { ...own, id: "b2", at: START + HOUR, author: { ...own.author, owner: "p1" } } satisfies Message;
    const index = await buildMediaIndex("t1", [own, theirs], "room-1");
    expect(index.ids.map((id, n) => [id, index.kind[n]])).toEqual([["b2", "u"], ["b1", "l"]]);
  });

  it("lists a hosted group's room files with its own, at the room's own addresses", async () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const group = store.createGroup("TK", [bot.id], false, undefined, undefined, { roomId: "room-1" });
    const shared = { sha256: "x" };
    store.appendMessage(group.threadId, { role: "user", kind: "text", text: "look", roomFiles: [
      { id: "p1", name: "image.png", type: "image/png", bytes: 10, ...shared },
      { id: "d1", name: "plan.pdf", type: "application/pdf", bytes: 2048, ...shared },
      { id: "gone", name: "old.png", type: "image/png", bytes: 1, deleted: true, ...shared },
    ] });
    store.appendMessage(group.threadId, { role: "user", kind: "text", text: '<attached-image path="C:\\att\\abc-1.png" />' });

    const index = await createMediaIndex(store)(group.threadId);

    expect(index).toMatchObject({
      kind: "aur",
      name: ["abc-1.png", "image.png", "plan.pdf"],
      ref: ["", "/api/rooms/room-1/files/p1/preview", "/api/rooms/room-1/files/d1"],
      size: [null, null, 2048],
    });
  });

  it("sends each room file's sniffed type, so a clip with any name opens as a clip", async () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const group = store.createGroup("TK", [bot.id], false, undefined, undefined, { roomId: "room-1" });
    store.appendMessage(group.threadId, { role: "user", kind: "text", text: "", roomFiles: [
      { id: "p1", name: "image.png", type: "image/png", bytes: 10, sha256: "x" },
      { id: "v1", name: "recording.bin", type: "video/mp4", bytes: 4096, sha256: "x" },
      { id: "d1", name: "plan.pdf", type: "application/pdf", bytes: 2048, sha256: "x" },
    ] });

    const index = await createMediaIndex(store)(group.threadId);

    expect(index).toMatchObject({ kind: "urr", name: ["image.png", "recording.bin", "plan.pdf"], type: ["video/mp4", "application/pdf"] });
  });

  it("never lets a slower, older build replace a newer one", async () => {
    const store = new Store(selection);
    const { threadId } = store.createBot({}, { seedMessages: false });
    store.appendMessage(threadId, { role: "bot", kind: "text", text: "[a.pdf](C:\\w\\a.pdf)" });
    const media = createMediaIndex(store);
    await media(threadId);

    let release!: () => void;
    disk.hold = new Promise((resolve) => { release = resolve; });
    const stalled = new Promise<void>((resolve) => { disk.arrived = resolve; });
    store.appendMessage(threadId, { role: "bot", kind: "text", text: "[b.pdf](C:\\w\\b.pdf)" });
    const older = media(threadId);
    await stalled;
    disk.arrived = undefined;
    disk.hold = undefined;
    store.appendMessage(threadId, { role: "bot", kind: "text", text: "[c.pdf](C:\\w\\c.pdf)" });
    const newer = await media(threadId);
    release();
    await older;

    expect("name" in newer && newer.name).toEqual(["c.pdf", "b.pdf", "a.pdf"]);
    expect(await media(threadId, newer.v)).toEqual({ v: newer.v });
  });
});
