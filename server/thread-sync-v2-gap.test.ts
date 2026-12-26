import { cpSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { arrives, closeTwoPcs, HIGH, LOW, texts, twoPc, type TwoPc } from "./testing/two-pcs.ts";
import type { LivePacketBatch } from "./thread-sync-v2-store.ts";
import type { Message } from "./store.ts";

const MIDDLE = "5b000000-0000-4000-8000-000000000000";
const T = Date.parse("2026-12-24T10:00:00Z");
const worker = new URL("./thread-sync-v2.ts", import.meta.url).href;

afterEach(closeTwoPcs);

const names = (name: string, count: number) => Array.from({ length: count }, (_, i) => `${name} ${i}`);
const lines = async (pc: TwoPc) => texts(await pc.snapshot());

async function takes(pc: TwoPc, from: TwoPc): Promise<void> {
  for (let after = 0; ;) {
    const batch = await from.call<LivePacketBatch>("packets", { after });
    if (!batch.packets.length) return;
    after = batch.packets.at(-1)!.seq;
    await pc.call("ingest", { batch });
  }
}

/** One chat on several PCs. The first one works in it without a pause. */
async function chat(preload = "", ...others: Array<[string, string]>): Promise<[TwoPc, ...TwoPc[]]> {
  const home = twoPc("home", LOW, { preload });
  await home.call("still");
  await home.call("append", { text: "Start", at: T });
  const pcs = others.map(([device, writer]) => twoPc(device, writer));
  for (const pc of pcs) {
    await pc.call("still");
    await takes(pc, home);
  }
  return [home, ...pcs];
}

/** Lines that an earlier version saved and left off the screen without a word. */
async function hides(pc: TwoPc, count: number): Promise<string[]> {
  const end = (await pc.snapshot()).leaf!;
  for (let i = 0; i < count; i++) await pc.call("append", { role: i % 2 ? "bot" : "user", text: `Hidden ${i}`, at: T + 10 + i });
  await pc.call("import", { leaf: end });
  await pc.call("append", { role: "bot", text: "Later", at: T + 500 });
  return names("Hidden", count);
}

function sql(pc: TwoPc, run: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(join(pc.dataDir, "messages.db"));
  try {
    run(db);
  } finally {
    db.close();
  }
}

const lookedThrough = (pc: TwoPc) => sql(pc, (db) => db.exec(`CREATE TABLE IF NOT EXISTS sync_v2_looks (thread TEXT NOT NULL, leaf TEXT NOT NULL, cursor INTEGER NOT NULL, PRIMARY KEY(thread, leaf)) WITHOUT ROWID;
  DELETE FROM sync_v2_looks; INSERT INTO sync_v2_looks SELECT threadId, '', cursor FROM sync_v2_store`));

const laptop: [string, string] = ["laptop", HIGH];
const third: [string, string] = ["third", MIDDLE];

describe("a turn nobody waits for", () => {
  it("lets in the other PCs' lines and the hidden ones in a chat whose helpers never pause", { timeout: 120_000 }, async () => {
    const [home, ...pcs] = await chat("", laptop, third);
    const old = await hides(home, 60);
    await home.call("live", { value: true });
    for (const [i, name] of ["Laptop", "Third"].entries()) {
      for (let n = 0; n < 75; n++) await pcs[i]!.call("append", { role: "bot", text: `${name} ${n}`, at: T + 1000 + n });
      await takes(home, pcs[i]!);
    }
    const own: string[] = [];
    let first: Array<string | undefined> = [];
    for (let i = 0; i < 20; i++) {
      await home.call("append", { role: "bot", text: `[pane worker01] Note ${i}`, at: T + 2000 + i, patch: { kind: "note", origin: "home" } });
      await home.call("letIn");
      if (!i) first = await lines(home);
      await home.call("append", { role: "bot", text: `Answer ${i}`, at: T + 2000 + i });
      own.push(`[pane worker01] Note ${i}`, `Answer ${i}`);
    }
    expect([...first].sort()).toEqual(["Start", ...old, "Later", ...names("Laptop", 75), ...names("Third", 75), own[0]!].sort());
    const shown = await home.snapshot();
    expect(texts(shown).slice(-39)).toEqual(own.slice(-39));
    // "Later" is what the bot said to "Start"
    expect(texts(shown).slice(0, 62)).toEqual(["Start", "Later", ...old]);
    expect([shown.looks, shown.pending]).toEqual([1, 0]);
  });

  it("takes a waiting line although nothing counts as piled, and does not wait for a line that never came", async () => {
    const [home, away, here] = await chat("", laptop, third);
    await home!.call("live", { value: true });
    await away!.call("append", { role: "bot", text: "Delayed", at: T + 10 });
    await here!.call("append", { role: "bot", text: "Available", at: T + 20 });
    const batch = await away!.call<LivePacketBatch>("packets");
    await home!.call("ingest", { batch: { ...batch, packets: batch.packets.slice(1) } });
    await takes(home!, here!);
    await home!.call("letIn");
    expect(await lines(home!)).toEqual(["Start", "Available"]);
    await home!.call("ingest", { batch });
    expect(await lines(home!)).toEqual(["Start", "Available"]);
    await home!.call("letIn");
    expect([...await lines(home!)].sort()).toEqual(["Available", "Delayed", "Start"]);
  });

  it("does not wait for ends that are only booked as hidden", { timeout: 120_000 }, async () => {
    const [home, other] = await chat("", laptop);
    const end = (await home.snapshot()).leaf!;
    const ends: string[] = [];
    for (let i = 0; i < 800; i++) {
      ends.push((await home.call<Message>("append", { role: "bot", text: `Aside ${i}`, at: T + 10 + i })).id);
      await home.call("import", { leaf: end });
    }
    await home.call("append", { role: "bot", text: "Main", at: T + 1000 });
    lookedThrough(home);
    sql(home, (db) => {
      db.exec("CREATE TABLE IF NOT EXISTS sync_v2_hidden (thread TEXT NOT NULL, leaf TEXT NOT NULL, PRIMARY KEY(thread, leaf)) WITHOUT ROWID");
      const book = db.prepare("INSERT OR IGNORE INTO sync_v2_hidden VALUES ('thread', ?)");
      for (const id of ends) book.run(id);
    });
    await home.call("restart");
    await other!.call("append", { role: "bot", text: "Laptop", at: T + 2000 });
    await home.call("live", { value: true });
    await takes(home, other!);
    await home.call("letIn");
    const shown = await home.snapshot();
    expect([...texts(shown)].sort()).toEqual(["Laptop", "Main", "Start"]);
    expect(shown.endsAsked).toBeLessThan(2);
  });

  it("starts at once when a person acts, and the look is due again", async () => {
    const [home] = await chat(`import { ThreadSyncV2 } from "${worker}"; import { parentPort } from "node:worker_threads";
      const look = ThreadSyncV2.prototype.leftLines; let held;
      ThreadSyncV2.prototype.leftLines = function (...args) { return held ? look.apply(this, args) : new Promise((done) => { held = done; }).then(() => look.apply(this, args)); };
      parentPort.on("message", ({ method }) => method === "live" && held?.());`);
    const old = await hides(home, 3);
    await home.call("live", { value: true });
    const start = home.call("letIn");
    await vi.waitFor(async () => expect((await home.snapshot()).looks).toBe(1), { timeout: 30_000 });
    await home.call("startNow");
    await start;
    expect(await lines(home)).toEqual(["Start", "Later"]);
    // a person's own send asks for the other PCs' lines first, and the look still runs
    await home.call("pull");
    await home.call("live", { value: true });
    await vi.waitFor(async () => {
      await home.call("letIn");
      expect(await lines(home)).toEqual(["Start", "Later", ...old]);
    }, { timeout: 30_000 });
  });

  const holdsLook = (chat: string) => `import { ThreadSyncV2 } from "${worker}"; import { parentPort } from "node:worker_threads";
      const look = ThreadSyncV2.prototype.leftLines; let held;
      ThreadSyncV2.prototype.leftLines = function (scope, ...args) { return scope.threadId === "${chat}" && !held ? new Promise((done) => { held = done; }).then(() => look.call(this, scope, ...args)) : look.call(this, scope, ...args); };
      parentPort.on("message", ({ method }) => method === "allowCursor" && held?.());`;

  it("does not hold a person's send in the chat that is looked through", async () => {
    const [home] = await chat(holdsLook("thread"));
    const old = await hides(home, 3);
    const start = home.call("letIn");
    await vi.waitFor(async () => expect((await home.snapshot()).looks).toBe(1), { timeout: 30_000 });
    await home.call("pull");
    expect(await lines(home)).toEqual(["Start", "Later"]);
    await home.call("allowCursor");
    await start;
    expect(await lines(home)).toEqual(["Start", "Later", ...old]);
  });

  it("takes in what is here before a person's send while another chat is looked through", async () => {
    const [home, other] = await chat(holdsLook("slow"), laptop);
    await home.call("seed", { threadId: "slow" });
    await home.call("append", { threadId: "slow", text: "Slow", at: T });
    await home.call("open", { threadId: "slow" });
    const slow = home.call("poll");
    await vi.waitFor(async () => expect((await home.snapshot()).looks).toBe(1), { timeout: 30_000 });
    await home.call("live", { value: true });
    await other!.call("append", { role: "bot", text: "Laptop", at: T + 10 });
    await takes(home, other!);
    await home.call("live", { value: false });
    expect(await lines(home)).not.toContain("Laptop");
    await home.call("pull");
    expect(await lines(home)).toContain("Laptop");
    await home.call("allowCursor");
    await slow;
  });

  /** The sync worker answers in order: what is asked during a look waits for its end. "allowCursor" lets one look go, "startNow" all of them. */
  const busyLooks = `import { ThreadSyncV2 } from "${worker}"; import { parentPort } from "node:worker_threads";
      const ask = ThreadSyncV2.prototype.request; const held = []; const threads = new Set(); let line = Promise.resolve(); let free = false;
      ThreadSyncV2.prototype.request = function (request) {
        threads.add(this.worker);
        line = request.method === "leftLines" && !free ? line.then(() => free || new Promise((done) => held.push(done))) : line;
        return line.then(() => ask.call(this, request));
      };
      parentPort.on("message", ({ method }) => {
        if (method === "dropWorker") for (const thread of threads) thread.terminate();
        if (method === "startNow") free = true;
        if (method === "allowCursor" || free) for (const done of held.splice(0, free ? held.length : 1)) done();
      });`;

  /** Home and laptop share one chat, and home looks through chat "slow" first. */
  async function whileLooking(side: number, ...more: string[]): Promise<{ home: TwoPc; other: TwoPc; poll: Promise<unknown> }> {
    const pcs = [["home", LOW], ["laptop", HIGH]].map(([device, writer]) => twoPc(device!, writer!, { preload: busyLooks }));
    for (const pc of pcs) await pc.call("still");
    await pcs[0]!.call("append", { text: "Start", at: T });
    await takes(pcs[1]!, pcs[0]!);
    const home = pcs[side]!;
    for (const threadId of ["slow", ...more]) {
      await home.call("seed", { threadId });
      await home.call("append", { threadId, text: threadId, at: T });
      await home.call("flush", { threadId });
    }
    await home.call("open", { threadId: "slow" });
    const poll = home.call("poll");
    await vi.waitFor(async () => expect((await home.snapshot()).looks).toBe(1), { timeout: 30_000 });
    return { home, other: pcs[1 - side]!, poll };
  }

  async function writes(from: TwoPc, to: TwoPc, text: string, at: number): Promise<void> {
    await from.call("append", { role: "bot", text, at });
    await from.call("flush");
    arrives(from, to);
  }

  it.each([0, 1])("takes in what only the folder holds before two sends in a row while another chat is looked through (PC %i)", async (side) => {
    const { home, other, poll } = await whileLooking(side);
    await writes(other, home, "Laptop", T + 10);
    const first = home.call("pull").then(() => lines(home));
    await home.call("snapshot");
    await writes(other, home, "Again", T + 20);
    const second = home.call("pull").then(() => lines(home));
    await home.call("allowCursor");
    expect(await first).toContain("Laptop");
    expect(await second).toEqual(["Start", "Laptop", "Again"]);
    await home.call("startNow");
    await poll;
  });

  it.each([["one line", 1, false], ["pages of lines", 400, false], ["lines on both PCs", 1, true], ["pages of lines and one here", 400, true]] as const)("waits for the rest of one look before a send, not for the next chat's (%s)", async (_name, count, both) => {
    const { home, other, poll } = await whileLooking(0, "second", "third");
    if (both) await home.call("append", { role: "bot", text: "Mine", at: T + 5 });
    for (let i = 1; i < count; i++) await other.call("append", { role: "bot", text: `L ${i}`, at: T + 10 + i });
    await writes(other, home, "Laptop", T + 1000);
    const send = home.call("pull").then(() => lines(home));
    await home.call("allowCursor");
    expect(await send).toContain("Laptop");
    await home.call("startNow");
    await poll;
  });

  it("has the send after an edit wait for the look that brings back what stood beside it, and looks no second time", async () => {
    const [home] = await chat(busyLooks);
    const looks = async (count: number) => vi.waitFor(async () => expect((await home.snapshot()).looks).toBe(count), { timeout: 30_000 });
    const asked = await home.call<Message>("append", { text: "Color?", at: T + 10 });
    await home.call("append", { role: "bot", text: "Blue", at: T + 20 });
    await home.call("open", { threadId: "thread" });
    const first = home.call("poll");
    await looks(1);
    await home.call("allowCursor");
    await first;
    await home.call("branch", { id: asked.id, text: "Shade?" });
    await home.call("append", { role: "bot", text: "Navy", at: T + 40 });
    const send = home.call("pull");
    await looks(2);
    await home.call("allowCursor");
    await send;
    expect(await lines(home)).toEqual(["Start", "Shade?", "Navy"]);
    await home.call("poll");
    await looks(2);
  });

  it("brings back what another PC typed beside an edited line before the next send", async () => {
    const [home, other] = await chat(busyLooks, laptop);
    const looks = async (count: number) => vi.waitFor(async () => expect((await home.snapshot()).looks).toBe(count), { timeout: 30_000 });
    const asked = await home.call<Message>("append", { text: "Day?", at: T + 10 });
    await home.call("append", { role: "bot", text: "Monday", at: T + 11 });
    await other!.call("append", { text: "Room?", at: T + 20 });
    await other!.call("append", { role: "bot", text: "Blue", at: T + 21, patch: { replySource: "final_answer" } });
    await takes(home, other!);
    await home.call("open", { threadId: "thread" });
    const first = home.call("poll");
    await looks(1);
    await home.call("allowCursor");
    await first;
    expect(await lines(home)).toEqual(["Start", "Day?", "Monday", "Room?", "Blue"]);
    await home.call("branch", { id: asked.id, text: "Next day?" });
    await home.call("append", { role: "bot", text: "Tuesday", at: Date.now() });
    await home.call("settle");
    const send = home.call("pull").then(() => lines(home));
    await looks(2);
    await home.call("allowCursor");
    expect(await send).toEqual(["Start", "Room?", "Blue", "Next day?", "Tuesday"]);
  });

  /** Home shows its own pair and the laptop's, corrects its question, and reads chat "slow" until "startNow". */
  async function editedWhileReading(): Promise<{ home: TwoPc; other: TwoPc; poll: Promise<unknown> }> {
    const [home, other] = await chat(`import { ThreadSyncV2 } from "${worker}"; import { parentPort } from "node:worker_threads";
      const pull = ThreadSyncV2.prototype.pull; let done; const held = new Promise((resolve) => { done = resolve; }); let reads = 0;
      ThreadSyncV2.prototype.pull = function (scope) { return scope.threadId === "slow" && reads++ ? held.then(() => pull.call(this, scope)) : pull.call(this, scope); };
      parentPort.on("message", ({ method }) => method === "startNow" && done());`, laptop);
    const asked = await home.call<Message>("append", { text: "Day?", at: T + 10 });
    await home.call("append", { role: "bot", text: "Monday", at: T + 11 });
    await other!.call("append", { text: "Room?", at: T + 20 });
    await other!.call("append", { role: "bot", text: "Blue", at: T + 21, patch: { replySource: "final_answer" } });
    await takes(home, other!);
    await home.call("seed", { threadId: "slow" });
    await home.call("append", { threadId: "slow", text: "slow", at: T });
    await home.call("flush", { threadId: "slow" });
    await home.call("poll");
    expect(await lines(home)).toEqual(["Start", "Day?", "Monday", "Room?", "Blue"]);
    await home.call("branch", { id: asked.id, text: "Next day?" });
    await home.call("append", { role: "bot", text: "Tuesday", at: Date.now() });
    await home.call("open", { threadId: "slow" });
    await home.snapshot();
    const poll = home.call("poll");
    await vi.waitFor(async () => expect((await home.snapshot()).pulls).toContain("slow"), { timeout: 30_000 });
    return { home, other: other!, poll };
  }

  it.each(["pull", "letIn"])("shows the next turn what stood beside an edited line while another chat is read (%s)", async (way) => {
    const { home, poll } = await editedWhileReading();
    const settled = home.call("settle");
    await home.call(way);
    expect(await lines(home)).toEqual(["Start", "Room?", "Blue", "Next day?", "Tuesday"]);
    await home.call("live", { value: false });
    await home.call("startNow");
    await Promise.all([settled, poll]);
  });

  it("shows it also when the send brings in newer lines of that PC", async () => {
    const { home, other, poll } = await editedWhileReading();
    await writes(other, home, "Later", T + 30);
    const settled = home.call("settle");
    await home.call("pull");
    expect(await lines(home)).toEqual(["Start", "Next day?", "Tuesday", "Room?", "Blue", "Later"]);
    await home.call("startNow");
    await Promise.all([settled, poll]);
  });

  it("lets two sends through, one behind an edit's look and one in the chat that is read", async () => {
    const { home, poll } = await editedWhileReading();
    const settled = home.call("settle");
    const slow = home.call("pull", { threadId: "slow" });
    await home.call("pull");
    expect(await lines(home)).toContain("Blue");
    await home.call("startNow");
    await Promise.all([settled, slow, poll]);
  });

  it("does not hold a person's send that comes between two looks for the looks still to come", async () => {
    const [home] = await chat(`${busyLooks}
      const pull = ThreadSyncV2.prototype.pull; let reads;
      ThreadSyncV2.prototype.pull = function (scope) { return scope.threadId === "slow" && !reads ? new Promise((done) => { reads = done; }).then(() => pull.call(this, scope)) : pull.call(this, scope); };
      parentPort.on("message", ({ method }) => method === "startNow" && reads?.());`);
    for (const threadId of ["slow", "second"]) {
      await home.call("seed", { threadId });
      await home.call("append", { threadId, text: threadId, at: T });
      await home.call("flush", { threadId });
    }
    await home.call("open", { threadId: "slow" });
    const poll = home.call("poll");
    await vi.waitFor(async () => expect((await home.snapshot()).pulls).toContain("slow"), { timeout: 30_000 });
    await home.call("pull");
    await home.call("startNow");
    await poll;
  });

  it("gives way to a send of its own chat that comes while it waits for another chat's, and looks at the next poll", async () => {
    const [home] = await chat(`import { ThreadSyncV2 } from "${worker}"; import { parentPort } from "node:worker_threads";
      const pull = ThreadSyncV2.prototype.pull; const held = []; let reads = 0;
      ThreadSyncV2.prototype.pull = function (scope) { return pull.call(this, scope).then((read) => reads++ < 2 ? new Promise((done) => { held.push(() => done(read)); console.log("held " + scope.threadId); }) : read); };
      parentPort.on("message", ({ method }) => method === "startNow" && held.shift()?.());`);
    const holds = (threadId: string) => vi.waitFor(async () => expect((await home.snapshot()).logs).toContain(`held ${threadId}`), { timeout: 30_000 });
    for (const threadId of ["slow", "second"]) {
      await home.call("seed", { threadId });
      await home.call("append", { threadId, text: threadId, at: T });
      await home.call("flush", { threadId });
    }
    await home.call("open", { threadId: "slow" });
    const poll = home.call("poll");
    await holds("slow");
    const second = home.call("pull", { threadId: "second" });
    await holds("second");
    await home.call("startNow");
    // enough turns of its event loop for the read chat to reach its look
    for (let i = 0; i < 20; i++) await home.snapshot();
    const slow = home.call("pull", { threadId: "slow" });
    await home.call("startNow");
    await Promise.all([second, slow, poll]);
    expect((await home.snapshot()).looks).toBe(1);
    await home.call("poll");
    expect((await home.snapshot()).looks).toBe(2);
  });

  it("ends a waiting send when the sync worker dies under it, and the next one has the line", async () => {
    const { home, other, poll } = await whileLooking(0);
    await writes(other, home, "Laptop", T + 10);
    const send = home.call("pull").then(() => "in", () => "logged");
    void home.call("dropWorker").catch(() => {});
    await home.call("startNow");
    expect(await send).toBe("logged");
    await poll.catch(() => {});
    await home.call("pull");
    expect(await lines(home)).toEqual(["Start", "Laptop"]);
  });

  it("ends a waiting send when the sync folder changes under it, and the next one reads the new folder", async () => {
    const { home, other, poll } = await whileLooking(0);
    await writes(other, home, "Laptop", T + 10);
    const first = home.call("pull");
    const folder = `${home.folder}-new`;
    cpSync(home.folder, folder, { recursive: true });
    await home.call("move", { text: folder });
    const second = home.call("pull").then(() => lines(home));
    await home.call("startNow");
    await first;
    expect(await second).toEqual(["Start", "Laptop"]);
    await poll.catch(() => {});
  });

  it("is not held by a read for another chat, and leaves its look for the next one", async () => {
    const [home, other] = await chat(`import { ThreadSyncV2 } from "${worker}"; import { parentPort } from "node:worker_threads";
      const pull = ThreadSyncV2.prototype.pull; let held;
      ThreadSyncV2.prototype.pull = function (scope) { return scope.threadId === "slow" && !held ? new Promise((done) => { held = done; }).then(() => pull.call(this, scope)) : pull.call(this, scope); };
      parentPort.on("message", ({ method }) => method === "allowCursor" && held?.());`, laptop);
    await home.call("seed", { threadId: "slow" });
    await home.call("append", { threadId: "slow", text: "Slow", at: T });
    const slow = home.call("pull", { threadId: "slow" });
    await vi.waitFor(async () => expect((await home.snapshot()).pulls).toContain("slow"), { timeout: 30_000 });
    await home.call("live", { value: true });
    await other!.call("append", { role: "bot", text: "Laptop", at: T + 10 });
    await takes(home, other!);
    await home.call("letIn");
    const shown = await home.snapshot();
    expect([texts(shown), shown.looks]).toEqual([["Start", "Laptop"], 0]);
    await home.call("allowCursor");
    await slow;
    await home.call("letIn");
    expect((await home.snapshot()).looks).toBe(1);
  });

  it("takes in the lines that came while the folder's read of the same chat waits its turn", async () => {
    const [home, other] = await chat(`import { ThreadSyncV2 } from "${worker}"; import { parentPort } from "node:worker_threads";
      const merge = ThreadSyncV2.prototype.merge; let held;
      ThreadSyncV2.prototype.merge = function (...args) { return held ? merge.apply(this, args) : new Promise((done) => { held = done; }).then(() => merge.apply(this, args)); };
      parentPort.on("message", ({ method }) => method === "allowCursor" && held?.());`, laptop);
    await home.call("append", { role: "bot", text: "Mine", at: T + 5 });
    await other!.call("append", { role: "bot", text: "Laptop", at: T + 10 });
    const first = takes(home, other!);
    await vi.waitFor(async () => expect((await home.snapshot()).endsAsked).toBe(1), { timeout: 30_000 });
    const read = home.call("pull");
    await home.call("snapshot");
    const { seq } = (await other!.call<LivePacketBatch>("packets")).packets.at(-1)!;
    await other!.call("append", { role: "bot", text: "Again", at: T + 20 });
    const again = home.call("ingest", { batch: await other!.call<LivePacketBatch>("packets", { after: seq }) });
    const start = home.call("letIn").then(() => lines(home));
    await home.call("snapshot");
    await home.call("allowCursor");
    expect([...await start].sort()).toEqual(["Again", "Laptop", "Mine", "Start"]);
    await Promise.all([first, read, again]);
  });

  it("lets in what only the folder brought during the turn before", async () => {
    const [home, other] = await chat("", laptop);
    await home.call("live", { value: true });
    await other!.call("append", { role: "bot", text: "Laptop", at: T + 10 });
    await other!.call("flush");
    arrives(other!, home);
    await home.call("open");
    await home.call("poll");
    expect(await lines(home)).toEqual(["Start"]);
    await home.call("letIn");
    expect(await lines(home)).toEqual(["Start", "Laptop"]);
  });

  it("reads nothing when nothing waits", async () => {
    const [home] = await chat();
    await home.call("letIn");
    const before = await home.snapshot();
    for (let i = 0; i < 5; i++) await home.call("letIn");
    const after = await home.snapshot();
    expect([after.looks, after.lineReads, after.pulls.length, after.outbox]).toEqual([before.looks, before.lineReads, 0, before.outbox]);
  });

  it("starts when a page cannot be saved or the sync worker is gone", async () => {
    const [home, other] = await chat("", laptop);
    await home.call("pull");
    await home.call("live", { value: true });
    await other!.call("append", { role: "bot", text: "Laptop", at: T + 10 });
    await takes(home, other!);
    await home.call("rejectCursor");
    await home.call("letIn");
    expect(await lines(home)).toEqual(["Start"]);
    await home.call("allowCursor");
    await home.call("dropWorker");
    await home.call("letIn");
    expect(await lines(home)).toEqual(["Start", "Laptop"]);
  });
});

describe("a helper's note that waits", () => {
  it.each(["letIn", "pull"])("stays due when another PC's turn goes in below it, also after a restart (%s)", async (way) => {
    const [home, other] = await chat("", laptop);
    await home.call("track");
    await home.call("live", { value: true });
    const note = await home.call<Message>("append", { role: "bot", text: "[pane worker01] Sample ready", at: T + 10, patch: { kind: "note", origin: "home" } });
    await other!.call("append", { text: "Other question", at: T + 20 });
    await other!.call("append", { role: "bot", text: "Other reply", at: T + 30 });
    await takes(home, other!);
    if (way === "pull") await home.call("live", { value: false });
    await home.call(way);
    expect(await lines(home)).toEqual(["Start", note.text, "Other question", "Other reply"]);
    const due = JSON.stringify({ boot: 1, planned: [note.id], waiting: true });
    expect(await home.call("owed")).toBe(due);
    await home.call("restart");
    expect(await home.call("owed")).toBe(due);
  });

  it("still wakes the bot after a restart when it is the first one in its chat and nothing else waits", async () => {
    const [home] = await chat("");
    await home.call("live", { value: true });
    const note = await home.call<Message>("append", { role: "bot", text: "[pane worker01] Sample ready", at: T + 10, patch: { kind: "note", origin: "home" } });
    await home.call("letIn");
    await home.call("restart");
    expect(await home.call("owed")).toBe(JSON.stringify({ boot: 1, planned: [note.id], waiting: true }));
  });
});
