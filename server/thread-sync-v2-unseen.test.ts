import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { writeDeviceRecord } from "./device-sync.ts";
import type { Message } from "./store.ts";
import { arrives, closeTwoPcs, HIGH, isNotice, LOW, texts, twoPc, versions, visible, type TwoPc } from "./testing/two-pcs.ts";
import type { LivePacketBatch } from "./thread-sync-v2-store.ts";

const MIDDLE = "5b000000-0000-4000-8000-000000000000";
const DAY = 86_400_000;

afterEach(closeTwoPcs);

/** A line and its answer. */
async function say(pc: TwoPc, text: string, at = Date.now()): Promise<Message> {
  // SAFETY: Appending returns the stored row.
  const row = await pc.call("append", { text, at }) as Message;
  await pc.call("append", { role: "bot", text: `${text} answer`, at: at + 1 });
  return row;
}

async function edits(pc: TwoPc, id: string, text: string): Promise<void> {
  await pc.call("branch", { id, text });
  await pc.call("append", { role: "bot", text: `${text} answer` });
}

/** Everyone sends and reads until nothing moves. */
async function meet(...pcs: TwoPc[]): Promise<void> {
  for (let round = 0; round < 3; round++) {
    for (const pc of pcs) await pc.call("flush");
    for (const pc of pcs) {
      for (const from of pcs) if (from !== pc && from.folder !== pc.folder) arrives(from, pc);
      await pc.call("poll");
    }
  }
}

async function settle(...pcs: TwoPc[]): Promise<void> {
  await meet(...pcs);
  for (const pc of pcs) await pc.call("restart");
  await meet(...pcs);
}

async function shows(pc: TwoPc): Promise<{ lines: Array<string | undefined>; notices: number }> {
  const snapshot = await pc.snapshot();
  return { lines: texts(snapshot), notices: visible(snapshot).filter(isNotice).length };
}

const seen = (folder: string, deviceId: string, at: number, ready = true) =>
  writeDeviceRecord(folder, { deviceId, name: deviceId, host: `${deviceId}.example.com`, ...(ready && { chatSync: 2 as const }) }, at);

/** Home moved to the new format while the laptop, off for four days, wrote below the same answer in the old one. */
async function apart() {
  const now = Date.now();
  const home = twoPc("home", LOW, { auto: true });
  const { folder } = home;
  const laptop = twoPc("laptop", HIGH, { auto: true, folder });
  await say(home, "Base", now - 5 * DAY);
  for (const id of ["home", "laptop"]) seen(folder, id, now, false);
  await home.call("poll");
  await laptop.call("poll");
  seen(folder, "home", now);
  seen(folder, "laptop", now - 4 * DAY, false);
  await home.call("poll");
  await home.call("flush");
  seen(folder, "laptop", now, false);
  const away = await say(laptop, "Away", now - DAY);
  await laptop.call("poll");
  const wakes = async (preload = "") => {
    seen(folder, "laptop", now);
    await laptop.close();
    return twoPc("laptop", HIGH, { auto: true, folder, dataDir: laptop.dataDir, preload });
  };
  return { home, laptop, away, now, wakes };
}

/** The laptop's own last answer is in sight, or its notice is. */
async function answered(laptop: TwoPc, answer = "Away answer"): Promise<void> {
  const { lines, notices } = await shows(laptop);
  expect(lines.includes(answer) || notices > 0).toBe(true);
}

/** Three PCs with one chat; the third wrote below the base while the other two went on and the laptop corrected a question. */
async function threePcs() {
  const home = twoPc("home", LOW);
  const third = twoPc("third", MIDDLE);
  const laptop = twoPc("laptop", HIGH);
  for (const pc of [home, third, laptop]) await pc.call("still");
  const sends = async (from: TwoPc, to: TwoPc) => {
    await from.call("flush");
    arrives(from, to);
    await to.call("poll");
  };
  await say(laptop, "Start");
  await sends(laptop, home);
  await sends(laptop, third);
  const draft = await say(laptop, "Book Monday");
  await sends(laptop, home);
  return { home, third, laptop, draft, sends };
}

/** Home's corrected question goes out of sight once the laptop's lines come; `meanwhile` runs on home each time the worker has looked for such lines, before its answer counts. */
async function correctedApart(meanwhile: string) {
  const source = new URL("./thread-sync-v2.ts", import.meta.url).href;
  const messages = new URL("./message-db.ts", import.meta.url).href;
  const home = twoPc("home", LOW, { preload: `import { parentPort } from "node:worker_threads"; import { messageDatabase } from "${messages}"; import { ThreadSyncV2 } from "${source}";
    const { unseen } = ThreadSyncV2.prototype;
    const does = (method, args) => parentPort.emit("message", { method, args });
    const idOf = (text) => messageDatabase().prepare("SELECT id FROM messages WHERE json_extract(json, '$.text') = ?").get(text).id;
    let looks = 0;
    ThreadSyncV2.prototype.unseen = async function (...args) {
      const answer = await unseen.apply(this, args);
      looks++;
      ${meanwhile}
      return answer;
    };` });
  const laptop = twoPc("laptop", HIGH);
  for (const pc of [home, laptop]) await pc.call("still");
  let sent = 0;
  /** The laptop writes these lines; what it sends live for them. */
  const writes = async (...lines: string[]) => {
    for (const id of lines) await laptop.call("append", { text: id, patch: { id } });
    const batch = await laptop.call<LivePacketBatch>("packets", { after: sent });
    sent += batch.packets.length;
    return batch;
  };
  const takes = (...batches: LivePacketBatch[]) => Promise.all(batches.map((batch) => home.call("ingest", { batch })));
  await takes(await writes("Start", "Mine"));
  await home.call("branch", { id: "Mine", text: "Mine revised" });
  // a bot's own line below the first version keeps the two apart
  await laptop.call("append", { role: "bot", text: "Note", patch: { id: "Note", kind: "note" } });
  return { home, writes, takes };
}

describe("a line written here that other PCs put out of sight", () => {
  it("keeps its notice after every further answer and a restart", { timeout: 60_000 }, async () => {
    const { home, laptop: old, away, now, wakes } = await apart();
    await edits(old, away.id, "Away revised");
    await old.call("poll");
    for (let i = 1; i <= 5; i++) await say(home, `Home ${i}`, now - 2 * DAY + i * 20);
    await home.call("flush");
    const laptop = await wakes();
    await settle(home, laptop);
    expect(await shows(laptop)).toMatchObject({ notices: 1 });
    for (const next of ["More", "And more"]) {
      await say(home, next);
      await settle(home, laptop);
      const screen = await shows(laptop);
      expect(screen.lines).toContain(`${next} answer`);
      expect(screen.lines).not.toContain("Away revised answer");
      expect(screen.notices).toBe(1);
    }
    expect((await laptop.snapshot()).rows.filter(isNotice)).toHaveLength(1);
  });

  it("has no notice again once the person picked a version", { timeout: 60_000 }, async () => {
    const { home, laptop: old, away, now, wakes } = await apart();
    await edits(old, away.id, "Away revised");
    await old.call("poll");
    for (let i = 1; i <= 5; i++) await say(home, `Home ${i}`, now - 2 * DAY + i * 20);
    await home.call("flush");
    const laptop = await wakes();
    await settle(home, laptop);
    const { rows } = await laptop.snapshot();
    const id = (text: string) => rows.find((row) => row.text === text)!.id;
    await laptop.call("head", { id: id("Away revised answer") });
    await laptop.call("head", { id: id("Home 5 answer") });
    await settle(home, laptop);
    await say(home, "More");
    await settle(home, laptop);
    const screen = await shows(laptop);
    expect(screen.lines).toContain("More answer");
    expect(screen.notices).toBe(0);
  });

  it.each([["while it runs", false], ["as the first thing after a restart", true]])("has no notice when another PC corrected it in plain sight, %s", { timeout: 60_000 }, async (_name, restarted) => {
    const home = twoPc("home", LOW);
    const laptop = twoPc("laptop", HIGH);
    await say(home, "Start");
    await meet(home, laptop);
    const draft = await say(laptop, "Book Monday");
    await meet(home, laptop);
    await say(home, "Thanks");
    await meet(home, laptop);
    if (restarted) await laptop.call("restart");
    await edits(home, draft.id, "Book Tuesday");
    await meet(home, laptop);
    expect(await shows(laptop)).toEqual({ lines: ["Start", "Start answer", "Book Tuesday", "Book Tuesday answer"], notices: 0 });
  });

  it("stays a version of the other PC's line when it was written below a notice", { timeout: 60_000 }, async () => {
    const { home, laptop: old, away, now, wakes } = await apart();
    await edits(old, away.id, "Away revised");
    await old.call("poll");
    for (let i = 1; i <= 5; i++) await say(home, `Home ${i}`, now - 2 * DAY + i * 20);
    await home.call("flush");
    const laptop = await wakes();
    await settle(home, laptop);
    await say(home, "More");
    await meet(home, laptop);
    expect(await shows(laptop)).toMatchObject({ notices: 1 });
    const line = (await home.snapshot()).leaf!;
    const mine = await say(laptop, "Mine");
    // too many turns to join the other line by itself
    for (let i = 2; i <= 5; i++) await say(laptop, `Mine ${i}`);
    await meet(home, laptop);
    await edits(home, mine.id, "Theirs");
    await meet(home, laptop);
    expect((await shows(laptop)).lines.at(-1)).toBe("Theirs answer");
    expect((await shows(laptop)).notices).toBe(1);
    const check = async () => {
      const { rows } = await laptop.snapshot();
      const byText = (text: string) => rows.find((row) => row.text === text)!;
      const above = (row: Message): string | null | undefined => {
        const parent = rows.find(({ id }) => id === row.parentId);
        return parent && isNotice(parent) ? above(parent) : row.parentId;
      };
      expect([above(byText("Mine")), above(byText("Theirs"))]).toEqual([line, line]);
      return byText("Mine 5 answer").id;
    };
    await check();
    await laptop.call("restart");
    const id = await check();
    await laptop.call("head", { id });
    expect((await shows(laptop)).lines).toEqual([...(await shows(home)).lines.slice(0, -2), "Mine", "Mine answer", ...[2, 3, 4, 5].flatMap((i) => [`Mine ${i}`, `Mine ${i} answer`])]);
  });

  it("gets its notice when another PC's correction comes after its restart", { timeout: 60_000 }, async () => {
    const { home, third, laptop, draft, sends } = await threePcs();
    await say(third, "Window seat");
    await third.call("flush");
    await third.call("restart");
    await say(home, "Morning only");
    await sends(home, laptop);
    await edits(laptop, draft.id, "Book Tuesday");
    await laptop.call("flush");
    await sends(home, third);
    await settle(third, laptop, home);
    const screen = await shows(third);
    expect(screen.lines.includes("Window seat") || screen.notices > 0).toBe(true);
  });

  it("leaves the corrected answer in sight on all three when only an automatic move lies between", { timeout: 60_000 }, async () => {
    const { home, third, laptop, draft, sends } = await threePcs();
    await say(third, "Window seat");
    await third.call("flush");
    await sends(home, third);
    await edits(laptop, draft.id, "Book Tuesday");
    await settle(third, laptop, home);
    await say(third, "Include breakfast");
    await settle(third, laptop, home);
    for (const pc of [home, third, laptop]) {
      expect((await shows(pc)).lines).toEqual(["Start", "Start answer", "Window seat", "Window seat answer", "Book Tuesday", "Book Tuesday answer", "Include breakfast", "Include breakfast answer"]);
    }
  });

  it("is looked for once an update while this PC writes on, so the other PC's next lines do not wait", { timeout: 60_000 }, async () => {
    const { home, writes, takes } = await correctedApart('if (looks <= 20) does("append", { text: "Typed " + looks });');
    await takes(await writes("Theirs", "Theirs too"), await writes("Next", "And next"));
    expect(await shows(home)).toEqual({ lines: ["Start", "Mine", "Note", "Theirs", "Theirs too", "Next", "And next", "Typed 1", "Typed 2"], notices: 1 });
  });

  it("gets its notice on the version that shows when a line is corrected while the worker looks", { timeout: 60_000 }, async () => {
    const { home, writes, takes } = await correctedApart('if (looks === 1) does("branch", { id: "Theirs", text: "Theirs corrected" });');
    await takes(await writes("Theirs", "Theirs too"));
    expect(await shows(home)).toEqual({ lines: ["Start", "Mine", "Note", "Theirs corrected"], notices: 1 });
  });

  it("has no notice again when the person flips through the versions while the worker looks", { timeout: 60_000 }, async () => {
    const { home, writes, takes } = await correctedApart('if (looks === 1) for (const text of ["Mine revised", "Mine"]) does("head", { id: idOf(text) });');
    await takes(await writes("Theirs", "Theirs too"));
    const { rows, events } = await home.snapshot();
    const picked = events.flatMap((event) => event.type === "thread" && !event.importing ? [rows.find(({ id }) => id === event.activeLeafId)?.text] : []);
    expect(picked).toEqual(["Mine revised", "Theirs too"]);
    await takes(await writes("Next"));
    expect(await shows(home)).toEqual({ lines: ["Start", "Mine", "Note", "Theirs", "Theirs too", "Next"], notices: 0 });
  });

  it("costs the same to look for however many versions the chat already has", { timeout: 60_000 }, async () => {
    const pcs = [twoPc("home", LOW), twoPc("laptop", HIGH)] as const;
    for (const pc of pcs) {
      await pc.call("still");
      await pc.call("move", { text: "" });
    }
    const sent = [0, 0];
    const exchange = async () => {
      for (let moved = true; moved;) {
        moved = false;
        for (const [index, from] of pcs.entries()) {
          const batch = await from.call<LivePacketBatch>("packets", { after: sent[index] });
          if (!batch.packets.length) continue;
          sent[index]! += batch.packets.length;
          moved = true;
          await pcs[1 - index]!.call("ingest", { batch });
        }
      }
    };
    await pcs[0].call("append", { text: "Start" });
    await exchange();
    const reads: number[] = [];
    for (let round = 0, before = 0; round < 12; round++) {
      const asked = await pcs[0].call<Message>("append", { text: `Asked ${round}` });
      await exchange();
      await pcs[0].call("branch", { id: asked.id, text: `Corrected ${round}` });
      await pcs[1].call("append", { role: "bot", text: "Note", patch: { kind: "note" } });
      for (const pc of pcs) for (let line = 0; line < 5; line++) await pc.call("append", { text: `${pc.writer} ${round}.${line}` });
      await exchange();
      const snapshots = await Promise.all(pcs.map((pc) => pc.snapshot()));
      expect(texts(snapshots[0]!)).toEqual(texts(snapshots[1]!));
      expect(snapshots.some((snapshot) => visible(snapshot).some(isNotice))).toBe(true);
      const total = snapshots[0]!.lineReads + snapshots[1]!.lineReads;
      reads.push(total - before);
      before = total;
    }
    // the PC that corrects and the one that goes on take turns on top
    expect(reads.slice(4)).toEqual(reads.slice(2, -2));
  });
});

describe("an update that comes before the one it builds on", () => {
  /** The third PC put a note of the laptop below its own line, and home wrote a line meanwhile. */
  async function moved() {
    const now = Date.now();
    const home = twoPc("home", LOW);
    const third = twoPc("third", MIDDLE);
    const laptop = twoPc("laptop", HIGH);
    const spare = twoPc("spare", "9d000000-0000-4000-8000-000000000000");
    const pcs = [home, third, laptop, spare];
    for (const pc of pcs) await pc.call("still");
    await say(laptop, "Start", now);
    await meet(...pcs);
    await say(home, "Morning", now + 10);
    await say(third, "Window seat", now + 20);
    // SAFETY: Appending returns the stored row.
    const note = await laptop.call("append", { role: "bot", text: "Reminder", at: now + 30 }) as Message;
    await laptop.call("flush");
    arrives(laptop, third);
    await third.call("poll");
    await third.call("flush");
    expect(versions(third, note.id).map((row) => row.parentId)).not.toEqual([note.parentId]);
    await say(spare, "From the spare", now + 40);
    await spare.call("flush");
    /** Home saves and takes in more, and in the end all four show one chat with each line once. */
    const goesOn = async () => {
      arrives(spare, home);
      await home.call("poll");
      await say(home, "Later", now + 50);
      await home.call("flush");
      expect((await home.snapshot()).rows.map((row) => row.text)).toEqual(expect.arrayContaining(["From the spare", "Later"]));
      arrives(third, home);
      arrives(laptop, home);
      await meet(...pcs);
      const lines = ["Start", "Morning", "Window seat", "From the spare", "Later"].flatMap((text) => [text, `${text} answer`]);
      const screen = (await shows(home)).lines;
      for (const pc of pcs) {
        const snapshot = await pc.snapshot();
        expect(snapshot.pending).toBe(0);
        expect(snapshot.rows.filter((row) => !isNotice(row)).map((row) => row.text).sort()).toEqual([...lines, "Reminder"].sort());
        expect(texts(snapshot)).toEqual(screen);
      }
    };
    return { home, third, laptop, goesOn };
  }

  it.each([["the note is still on its way", false], ["the note came first", true]])("does not stop the chat when %s", { timeout: 60_000 }, async (_name, noteFirst) => {
    const { home, third, laptop, goesOn } = await moved();
    if (noteFirst) {
      arrives(laptop, home);
      await home.call("poll");
    }
    arrives(third, home);
    await home.call("poll");
    await goesOn();
  });

  it("does not stop the chat when a PC's last update comes before its earlier ones", { timeout: 60_000 }, async () => {
    const { home, third, laptop, goesOn } = await moved();
    arrives(laptop, home);
    await home.call("poll");
    const batch = await third.call<LivePacketBatch>("packets");
    const last = batch.packets.length - 1;
    await home.call("ingest", { batch: { ...batch, packets: batch.packets.slice(last) } });
    for (const packet of batch.packets.slice(0, last - 1)) await home.call("ingest", { batch: { ...batch, packets: [packet] } });
    await goesOn();
  });
});

describe("a laptop that comes back after four days shows its lines or their notice", () => {
  it("when a third PC took them from its old file first", { timeout: 60_000 }, async () => {
    const { home, now, wakes } = await apart();
    await say(home, "Home", now - 2 * DAY);
    await home.call("flush");
    seen(home.folder, "laptop", now);
    const third = twoPc("third", MIDDLE, { auto: true, folder: home.folder });
    await third.call("poll");
    await third.call("flush");
    const laptop = await wakes();
    await settle(home, third, laptop);
    await answered(laptop);
  });

  it("when it was closed between the move and the choice", { timeout: 60_000 }, async () => {
    const { home, now, wakes } = await apart();
    await say(home, "Home", now - 2 * DAY);
    await home.call("flush");
    const source = new URL("./thread-sync-v2.ts", import.meta.url).href;
    const stopped = await wakes(`import { ThreadSyncV2 } from "${source}"; ThreadSyncV2.prototype.split = async () => process.exit(94);`);
    await expect(stopped.call("poll")).rejects.toThrow("code 94");
    const laptop = await wakes();
    await settle(home, laptop);
    await answered(laptop);
  });

  it("when an older version finished the move without a choice", { timeout: 60_000 }, async () => {
    const { home, now, wakes } = await apart();
    await say(home, "Home", now - 2 * DAY);
    await home.call("flush");
    const source = new URL("./thread-sync-v2.ts", import.meta.url).href;
    const older = await wakes(`import { ThreadSyncV2 } from "${source}"; Object.assign(ThreadSyncV2.prototype, { split: async () => undefined, unseen: async () => ({ ends: [], bare: false }) });`);
    await older.call("poll");
    await older.call("flush");
    const before = await shows(older);
    expect(before).toEqual({ lines: ["Base", "Base answer", "Home", "Home answer"], notices: 0 });
    await older.close();
    const db = new DatabaseSync(join(older.dataDir, "messages.db"));
    db.exec("DROP TABLE IF EXISTS sync_v2_hidden");
    db.close();
    const laptop = await wakes();
    await settle(home, laptop);
    await answered(laptop);
  });

  it("when home deleted the chat, and stays deleted when that covered everything", { timeout: 60_000 }, async () => {
    const { home, now, wakes } = await apart();
    await say(home, "Home", now - 2 * DAY);
    await home.call("create");
    await home.call("delete");
    await home.call("flush");
    const laptop = await wakes();
    await settle(home, laptop);
    await answered(laptop);
    await laptop.call("create");
    await laptop.call("delete");
    await settle(home, laptop);
    for (const pc of [home, laptop]) expect((await pc.snapshot()).tasks.some((task) => task.threadId === "thread")).toBe(false);
  });
});
