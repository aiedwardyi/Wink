import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { Message } from "./store.ts";
import { arrives, closeTwoPcs, HIGH, isNotice, LOW, texts, twoPc, visible, type TwoPc } from "./testing/two-pcs.ts";
import type { LivePacketBatch } from "./thread-sync-v2-store.ts";

const MIDDLE = "5b000000-0000-4000-8000-000000000000";
const source = (file: string) => new URL(file, import.meta.url).href;

afterEach(closeTwoPcs);

/** Runs around each merge the sync worker works out on this PC; "screens" keeps what the chat showed when it was asked and when the answer came. */
const aroundMerge = (answered: string) => `import { parentPort } from "node:worker_threads";
  import { messageDatabase } from "${source("./message-db.ts")}";
  import { ThreadSyncV2 } from "${source("./thread-sync-v2.ts")}";
  const { merge } = ThreadSyncV2.prototype;
  const does = (method, args) => parentPort.emit("message", { method, args });
  const screen = () => {
    const db = messageDatabase();
    db.exec("CREATE TABLE IF NOT EXISTS screens (id INTEGER PRIMARY KEY, lines TEXT)");
    const lines = [];
    for (let id = db.prepare("SELECT active_leaf_id AS id FROM thread_state WHERE thread_id = 'thread'").get()?.id; id;) {
      const row = JSON.parse(db.prepare("SELECT json FROM messages WHERE thread_id = 'thread' AND id = ?").get(id).json);
      lines.unshift(row.text);
      id = row.parentId;
    }
    db.prepare("INSERT INTO screens(lines) VALUES (?)").run(JSON.stringify(lines));
  };
  let asked = 0;
  ThreadSyncV2.prototype.merge = async function (...args) {
    screen();
    let answer = await merge.apply(this, args);
    asked++;
    ${answered}
    screen();
    return answer;
  };`;
const turnStarts = (times: number) => aroundMerge(`if (asked <= ${times}) { does("live", { value: true }); does("append", { text: "Queued " + asked }); }`);
/** As a PC that never joins two lines: it goes on below the end it picks. */
const NEVER_JOINS = aroundMerge("answer = undefined;") + `
  ThreadSyncV2.prototype.leftLines = async () => ({ lines: 0, tools: 0, typed: 0, apart: 0 });`;
/** Lines written on this PC after the other one's line came in and before it shows. */
const writesBetween = (...rows: string[]) => aroundMerge("") + `
      const real = setImmediate;
      let written = false;
      globalThis.setImmediate = (work, ...rest) => real(() => {
        const db = messageDatabase();
        const has = (query) => { try { return db.prepare(query).get(); } catch { return undefined; } };
        if (!written && has("SELECT 1 FROM sync_v2_frontier WHERE kind = 'head' AND writer = '${HIGH}'") && !has("SELECT 1 FROM messages WHERE text = 'Alarm'")) {
          written = true;
          ${rows.map((args) => `does("append", ${args});`).join("\n          ")}
        }
        work(...rest);
      });`;
/** Two lines written on this PC while the other one names the joined end: before that lands here, and before the ends are compared. */
const writesAround = (...texts: [string, string]) => aroundMerge("") + `
      const real = setImmediate;
      const left = ${JSON.stringify(texts)};
      globalThis.setImmediate = (work, ...rest) => real(() => {
        const due = left.length > 1 ? \`SELECT 1 FROM sync_v2_changes c JOIN sync_v2_store s ON s.threadId = c.thread JOIN messages m ON m.thread_id = c.thread
          WHERE c.cursor > s.cursor AND c.kind = 'head' AND m.text = 'Alarm'\` : "SELECT 1 FROM sync_v2_held";
        if (left.length && messageDatabase().prepare(due).get()) does("append", { text: left.shift() });
        work(...rest);
      });`;
/** A first join worked out by hand: `line` goes below `below`, and the chat ends at `end`. */
const puts = (line: string, below: string, end = line) => aroundMerge(`if (asked === 1) {
  const row = (text) => JSON.parse(messageDatabase().prepare("SELECT json FROM messages WHERE thread_id = 'thread' AND text = ?").get(text).json);
  const moved = row("${line}");
  answer = { rows: [{ message: { ...moved, parentId: row("${below}").id }, oldParent: moved.parentId }], tip: row("${end}").id, ends: [] };
}`);
/** What an earlier version leaves behind: only the word that it looked. */
function forgets(pc: TwoPc): void {
  const db = new DatabaseSync(join(pc.dataDir, "messages.db"));
  db.exec("DROP TABLE IF EXISTS screens; DROP TABLE IF EXISTS sync_v2_held; DROP TABLE IF EXISTS sync_v2_looks; DELETE FROM sync_v2_hidden; INSERT INTO sync_v2_hidden VALUES ('thread', '')");
  db.close();
}

function screens(pc: TwoPc): string[][] {
  const db = new DatabaseSync(join(pc.dataDir, "messages.db"), { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'screens'").get()) return [];
    return db.prepare("SELECT lines FROM screens ORDER BY id").all().map((row) => JSON.parse(String(row.lines)));
  } finally {
    db.close();
  }
}

const read = <T>(pc: TwoPc, query: string): T[] => {
  const db = new DatabaseSync(join(pc.dataDir, "messages.db"), { readOnly: true });
  try {
    // SAFETY: Each caller names the columns it selects.
    return db.prepare(query).all() as T[];
  } finally {
    db.close();
  }
};
const heads = (pc: TwoPc) => read<{ n: number }>(pc, `SELECT COUNT(*) AS n FROM sync_v2_packets WHERE writer = '${pc.writer}' AND json_extract(json, '$.kind') = 'head'`)[0]!.n;

/** A line that is its own parent further up. */
function loop(pc: TwoPc): string | undefined {
  const rows = new Map(read<{ id: string; parent: string | null }>(pc, "SELECT id, json_extract(json, '$.parentId') AS parent FROM messages").map((row) => [row.id, row.parent]));
  return [...rows.keys()].find((id) => {
    let at = rows.get(id);
    for (let steps = 0; at && at !== id && steps < rows.size; steps++) at = rows.get(at);
    return at === id;
  });
}

const lines = async (pc: TwoPc) => texts(await pc.snapshot());
const typed = (pc: TwoPc, text: string, at: number) => pc.call<Message>("append", { text, at });
const answers = (pc: TwoPc, text: string, at: number) => pc.call<Message>("append", { role: "bot", text, at });
/** A page link, a picture and an answered question card. */
async function shows(pc: TwoPc, at: number): Promise<string[]> {
  await answers(pc, "[Page](page.html)", at);
  await pc.call("append", { role: "bot", text: "Picture", at: at + 1, patch: { kind: "screen", image: "drawing.png", shown: true } });
  await pc.call("append", { role: "bot", text: "Question", at: at + 2, patch: { kind: "options", card: { title: "Question", subtitle: "Which one?", options: ["A", "B"], askUser: true, staysOpen: true, answered: "A" } } });
  return ["[Page](page.html)", "Picture", "Question"];
}
async function stillShows(pc: TwoPc): Promise<void> {
  const rows = visible(await pc.snapshot());
  expect(rows.find((row) => row.text === "Picture")).toMatchObject({ kind: "screen", image: "drawing.png", shown: true });
  expect(rows.find((row) => row.text === "Question")).toMatchObject({ kind: "options", card: { answered: "A" } });
}
const alarm = (pc: TwoPc, text: string, at: number) => pc.call<Message>("append", { role: "bot", text, at, patch: { kind: "routine.run" } });

async function sends(from: TwoPc, ...to: TwoPc[]): Promise<void> {
  await from.call("flush");
  for (const pc of to) {
    arrives(from, pc);
    await pc.call("poll");
  }
}

/** Everyone sends and reads until nothing moves. */
async function meet(...pcs: TwoPc[]): Promise<void> {
  for (let round = 0; round < 4; round++) for (const pc of pcs) await sends(pc, ...pcs.filter((other) => other !== pc));
}

/** What each PC sends live, once to each of the others. */
function wire() {
  const sent = new Map<string, number>();
  return async (from: TwoPc, to: TwoPc) => {
    const key = `${from.writer} ${to.writer}`;
    for (;;) {
      const batch = await from.call<LivePacketBatch>("packets", { after: sent.get(key) ?? 0 });
      if (!batch.packets.length) return;
      sent.set(key, batch.packets.at(-1)!.seq);
      await to.call("ingest", { batch });
    }
  };
}

async function started(home: TwoPc, ...others: TwoPc[]): Promise<number> {
  for (const pc of [home, ...others]) await pc.call("still");
  const t = Date.now() - 3_600_000;
  await typed(home, "Start", t);
  await sends(home, ...others);
  // each has looked for old lines before the two write
  for (const pc of others) await pc.call("poll");
  return t;
}

/** Home's turn and the laptop's longer alarm, both below the first line. */
async function bothWrite(home: TwoPc, laptop: TwoPc, t: number, long = 1): Promise<string[]> {
  await home.call("live", { value: true });
  const all: Array<[number, string]> = [];
  for (let i = 0; i < long; i++) {
    for (const [pc, text, at] of [[home, "Mine", 10], [home, "My answer", 30], [laptop, "Alarm", 20], [laptop, "Alarm tool", 40], [laptop, "Alarm answer", 50]] as const) {
      const line = long > 1 ? `${text} ${i}` : text;
      const when = t + i * 100 + at;
      if (pc === laptop) await alarm(pc, line, when);
      else if (text === "Mine") await typed(pc, line, when);
      else await answers(pc, line, when);
      all.push([when, line]);
    }
  }
  return ["Start", ...all.sort((a, b) => a[0] - b[0]).map(([, line]) => line)];
}

const holds = (screen: ReadonlyArray<string | undefined>, wanted: readonly string[]) => expect(wanted.filter((line) => !screen.includes(line))).toEqual([]);

describe("a line that was on screen", { timeout: 90_000 }, () => {
  it("stays when a new turn starts before the two lines are joined, and all lines of both PCs show after it", async () => {
    const home = twoPc("home", LOW, { preload: turnStarts(1) });
    const laptop = twoPc("laptop", HIGH);
    const third = twoPc("third", MIDDLE);
    const t = await started(home, laptop, third);
    const all = [...await bothWrite(home, laptop, t), ...await shows(laptop, t + 60)];
    await laptop.call("flush");
    arrives(laptop, home);
    await home.call("live", { value: false });
    await home.call("poll");
    holds(await lines(home), ["Start", "Mine", "My answer", "Queued 1"]);
    for (const screen of screens(home)) holds(screen, ["Start", "Mine", "My answer"]);
    await answers(home, "Queued answer", Date.now());
    await home.call("live", { value: false });
    await home.call("poll");
    expect(await lines(home)).toEqual([...all, "Queued 1", "Queued answer"]);
    await meet(home, laptop, third);
    for (const pc of [home, laptop, third]) {
      const snapshot = await pc.snapshot();
      expect(texts(snapshot)).toEqual([...all, "Queued 1", "Queued answer"]);
      expect(visible(snapshot).filter(isNotice)).toHaveLength(0);
      await stillShows(pc);
    }
  });

  it("stays through ten turns in a row that each start before the two lines are joined", async () => {
    const home = twoPc("home", LOW, { preload: turnStarts(10) });
    const laptop = twoPc("laptop", HIGH);
    const all = await bothWrite(home, laptop, await started(home, laptop));
    const live = wire();
    await live(laptop, home);
    const mine = ["Start", "Mine", "My answer"];
    for (let turn = 1; turn <= 10; turn++) {
      await home.call("live", { value: false });
      await home.call("settle");
      mine.push(`Queued ${turn}`);
      holds(await lines(home), mine);
      await alarm(laptop, `More ${turn}`, Date.now());
      await live(laptop, home);
    }
    for (const screen of screens(home)) holds(screen, ["Start", "Mine", "My answer"]);
    await home.call("live", { value: false });
    await home.call("settle");
    const screen = await lines(home);
    expect(screen.slice(0, all.length)).toEqual(all);
    holds(screen, [...mine, ...Array.from({ length: 10 }, (_, i) => `More ${i + 1}`)]);
    await meet(home, laptop);
    for (const pc of [home, laptop]) expect(await lines(pc)).toEqual(screen);
  });

  it("stays when a turn starts between two pages of a long join", async () => {
    const home = twoPc("home", LOW, { preload: aroundMerge(`if (asked === 1) setImmediate(() => { does("live", { value: true }); does("append", { text: "Queued" }); });`) });
    const laptop = twoPc("laptop", HIGH);
    const all = await bothWrite(home, laptop, await started(home, laptop), 30);
    const mine = all.filter((line) => line === "Start" || /^M/.test(line));
    await laptop.call("flush");
    arrives(laptop, home);
    await home.call("live", { value: false });
    await home.call("poll");
    holds(await lines(home), [...mine, "Queued"]);
    for (const screen of screens(home)) holds(screen, mine);
    await home.call("live", { value: false });
    await meet(home, laptop);
    for (const pc of [home, laptop]) expect(await lines(pc)).toEqual([...all, "Queued"]);
  });

  it("comes back on a PC that joined the rest when one PC wrote on both sides of the split", async () => {
    const home = twoPc("home", LOW, { preload: NEVER_JOINS });
    const laptop = twoPc("laptop", HIGH);
    const third = twoPc("third", MIDDLE);
    const t = await started(home, laptop, third);
    for (const [i, text] of ["Alarm", "Alarm tool", "Alarm answer"].entries()) await alarm(laptop, text, t + 10 + i);
    await typed(home, "Mine", t + 30);
    await answers(home, "My answer", t + 31);
    await sends(home, third);
    await sends(laptop, third, home);
    const joined = ["Start", "Alarm", "Alarm tool", "Alarm answer", "Mine", "My answer"];
    expect(await lines(third)).toEqual(joined);
    // home goes on below the alarm, the way it did when its own lines had left the screen
    expect((await lines(home)).at(-1)).toBe("Alarm answer");
    await typed(home, "Next", t + 50);
    await answers(home, "Next answer", t + 51);
    await sends(home, third);
    expect(await lines(third)).toEqual([...joined, "Next", "Next answer"]);
    await meet(home, laptop, third);
    for (const pc of [home, laptop, third]) expect(await lines(pc)).toEqual([...joined, "Next", "Next answer"]);
  });

  it("comes back without a click when an earlier version had hidden it", async () => {
    const old = twoPc("home", LOW, { preload: NEVER_JOINS });
    const laptop = twoPc("laptop", HIGH, { preload: NEVER_JOINS });
    const all = await bothWrite(old, laptop, await started(old, laptop));
    await laptop.call("flush");
    arrives(laptop, old);
    await old.call("live", { value: false });
    await old.call("poll");
    const queued = await typed(old, "Queued", Date.now());
    await meet(old, laptop);
    await old.close();
    const db = new DatabaseSync(join(old.dataDir, "messages.db"));
    const mine = db.prepare("SELECT id FROM messages WHERE json_extract(json, '$.text') = 'My answer'").get()!.id;
    // the row and the mark an earlier version leaves: the end that went off, and nothing on whether it can join
    db.exec("DROP TABLE IF EXISTS sync_v2_held; DROP TABLE IF EXISTS sync_v2_looks; DELETE FROM sync_v2_hidden");
    for (const leaf of ["", String(mine)]) db.prepare("INSERT INTO sync_v2_hidden VALUES ('thread', ?)").run(leaf);
    db.close();
    const home = twoPc("home", LOW, { folder: old.folder, dataDir: old.dataDir });
    expect(await lines(home)).not.toContain("Mine");
    await home.call("poll");
    expect(await lines(home)).toEqual([...all, queued.text]);
    await meet(home, laptop);
    for (const pc of [home, laptop]) expect(await lines(pc)).toEqual([...all, queued.text]);
  });

  it("comes back once when an earlier version hid lines of a bot only and kept no word of it", async () => {
    const old = twoPc("home", LOW, { preload: NEVER_JOINS });
    const laptop = twoPc("laptop", HIGH, { preload: NEVER_JOINS });
    const t = await started(old, laptop);
    const edited = await typed(old, "Draft", t + 1);
    await old.call("branch", { id: edited.id, text: "Final" });
    await sends(old, laptop);
    await answers(old, "Bot line", t + 100);
    const shown = await shows(old, t + 110);
    await answers(old, "Bot answer", t + 350);
    // the longer line is the one an earlier version showed
    const alarms = Array.from({ length: 8 }, (_, i) => `Alarm ${i}`);
    for (const [i, text] of alarms.entries()) await alarm(laptop, text, t + 200 + i);
    await sends(laptop, old);
    await answers(old, "Later", Date.now());
    await meet(old, laptop);
    expect(await lines(old)).toEqual(["Start", "Final", ...alarms, "Later"]);
    await old.close();
    forgets(old);
    const all = ["Start", "Final", "Bot line", ...shown, ...alarms, "Bot answer", "Later"];
    const stopped = twoPc("home", LOW, { folder: old.folder, dataDir: old.dataDir, preload: `import { ThreadSyncV2 } from "${source("./thread-sync-v2.ts")}";
      ThreadSyncV2.prototype.leftLines = async () => { throw new Error("stopped before the join"); };` });
    await expect(stopped.call("poll")).rejects.toThrow("stopped before the join");
    await stopped.close();
    const home = twoPc("home", LOW, { folder: old.folder, dataDir: old.dataDir });
    await home.call("poll");
    expect(await lines(home)).toEqual(all);
    const { outbox } = await home.snapshot();
    await home.call("poll");
    expect((await home.snapshot()).outbox).toBe(outbox);
    await meet(home, laptop);
    for (const pc of [home, laptop]) {
      expect(await lines(pc)).toEqual(all);
      await stillShows(pc);
    }
  });

  it("comes back with all other old lines in one join on two PCs that look at the same moment", async () => {
    const old = twoPc("home", LOW, { preload: NEVER_JOINS });
    const other = twoPc("laptop", HIGH, { preload: NEVER_JOINS });
    const t = await started(old, other);
    const all: Array<[number, string]> = [[t, "Start"]];
    const says = async (pc: TwoPc, text: string, at: number, patch?: Partial<Message>) => {
      await pc.call("append", { role: "bot", text, at, patch });
      if (patch?.kind !== "activity") all.push([at, text]);
    };
    for (let round = 0; round < 4; round++) {
      const at = t + 1_000 * (round + 1);
      // the last of these ends holds tool steps only
      for (let i = 0; i < 15; i++) await says(old, `Mine ${round}.${i}`, at + i * 10, round === 3 ? { kind: "activity", tool: { name: "Read", ok: true } } : undefined);
      for (let i = 0; i < 15; i++) await says(other, `Alarm ${round}.${i}`, at + i * 10 + 5);
      await sends(other, old);
      await says(old, `Next ${round}`, at + 500);
      await meet(old, other);
    }
    const covered = visible(await old.snapshot()).at(-1)!;
    await old.call("compaction", { compaction: { v: 1, summary: "What was said", coveredThroughId: covered.id, firstKeptId: null, contextWindow: 100_000, estimatedTokensBefore: 1_000, sourceMessageCount: 1 } });
    await meet(old, other);
    const wanted = all.sort((a, b) => a[0] - b[0]).map(([, text]) => text);
    const before = await old.snapshot();
    expect(before.rows.filter((row) => row.text?.startsWith("Mine")).length).toBe(60);
    expect(texts(before).filter((text) => text?.startsWith("Mine"))).toEqual([]);
    expect(await lines(other)).toEqual(texts(before));
    for (const pc of [old, other]) {
      await pc.close();
      forgets(pc);
    }
    const [home, laptop] = [old, other].map((pc) => twoPc(pc === old ? "home" : "laptop", pc.writer, { folder: pc.folder, dataDir: pc.dataDir, preload: turnStarts(0) }));
    const sent = [heads(home!), heads(laptop!)];
    for (const pc of [home!, laptop!]) {
      await pc.call("cursor");
      await pc.call("poll");
    }
    for (const pc of [home!, laptop!]) expect(texts(await pc.snapshot()).filter(Boolean)).toEqual(wanted);
    expect([heads(home!), heads(laptop!)]).toEqual(sent.map((n) => n + 1));
    expect(screens(home!)).toEqual([]);
    await meet(home!, laptop!);
    const settled = await Promise.all([home!, laptop!].map((pc) => pc.snapshot()));
    await meet(home!, laptop!);
    for (const [i, pc] of [home!, laptop!].entries()) {
      const snapshot = await pc.snapshot();
      expect(texts(snapshot).filter(Boolean)).toEqual(wanted);
      expect(snapshot.leaf).toBe(before.leaf);
      expect(snapshot.outbox).toBe(settled[i]!.outbox);
      // the summary was written without the old lines, so the next turn reads them once
      const old = visible(snapshot).filter((row) => row.text?.startsWith("Mine")).map((row) => row.id);
      expect(snapshot.rows.find((row) => row.kind === "compaction")!.compaction).toHaveProperty("uncoveredIds", old);
    }
  });

  it("comes back from an old line without opening its question again", async () => {
    const old = twoPc("home", LOW, { preload: NEVER_JOINS });
    const laptop = twoPc("laptop", HIGH, { preload: NEVER_JOINS });
    const t = await started(old, laptop);
    const card = (subtitle: string) => ({ kind: "options" as const, card: { title: "Question", subtitle, options: ["A", "B"], askUser: true as const } });
    await old.call("append", { role: "bot", text: "Old question", at: t + 100, patch: card("Old?") });
    const reply = await typed(old, "A", t + 300);
    await alarm(laptop, "Alarm", t + 50);
    await laptop.call("append", { role: "bot", text: "New question", at: t + 200, patch: card("New?") });
    await answers(laptop, "Alarm answer", t + 350);
    await sends(laptop, old);
    await answers(old, "Later", t + 400);
    await meet(old, laptop);
    expect(await lines(old)).toEqual(["Start", "Alarm", "New question", "Alarm answer", "Later"]);
    await old.close();
    forgets(old);
    const home = twoPc("home", LOW, { folder: old.folder, dataDir: old.dataDir });
    await home.call("poll");
    await meet(home, laptop);
    for (const pc of [home, laptop]) {
      const rows = visible(await pc.snapshot()).filter((row) => !isNotice(row));
      expect(rows.map((row) => row.text)).toEqual(["Start", "Alarm", "Old question", "New question", "A", "Alarm answer", "Later"]);
      expect(rows.find((row) => row.id === reply.id)!.answersCard).toBe(rows.find((row) => row.text === "Old question")!.id);
    }
  });

  it.each(["poll", "settle"])("stays through a restart after the other PC's lines came in and before the two lines are joined: %s", async (idle) => {
    const home = twoPc("home", LOW, { preload: aroundMerge('if (asked === 1) throw new Error("stopped before the join");') });
    const laptop = twoPc("laptop", HIGH);
    const all = await bothWrite(home, laptop, await started(home, laptop));
    await laptop.call("flush");
    arrives(laptop, home);
    await home.call("live", { value: false });
    await expect(home.call("poll")).rejects.toThrow("stopped before the join");
    holds(await lines(home), ["Start", "Mine", "My answer"]);
    await home.call("restart");
    const snapshot = await home.snapshot();
    holds(texts(snapshot), ["Start", "Mine", "My answer"]);
    expect(snapshot.rows.map((row) => row.text)).toContain("Alarm answer");
    await home.call(idle);
    expect(await lines(home)).toEqual(all);
    await meet(home, laptop);
    for (const pc of [home, laptop]) expect(await lines(pc)).toEqual(all);
  });

  it("stays while the other PC never joins lines and goes on below the end it picks", async () => {
    const home = twoPc("home", LOW);
    const laptop = twoPc("laptop", HIGH, { preload: NEVER_JOINS });
    const t = await started(home, laptop);
    const mine: string[] = ["Start"];
    for (let round = 0; round < 4; round++) {
      const at = t + round * 100;
      for (const [text, offset] of [["Mine", 10], ["My answer", 30]] as const) {
        await answers(home, `${text} ${round}`, at + offset);
        mine.push(`${text} ${round}`);
      }
      for (const [text, offset] of [["Alarm", 20], ["Alarm tool", 40], ["Alarm answer", 50]] as const) await alarm(laptop, `${text} ${round}`, at + offset);
      // the laptop picks an end first, so home's own line is behind a head that knows it
      await sends(home, laptop);
      await alarm(laptop, `Alarm ends ${round}`, at + 60);
      await sends(laptop, home);
      holds(await lines(home), mine);
    }
    await meet(home, laptop);
    const screen = await lines(home);
    holds(screen, mine);
    expect(new Set(screen).size).toBe(1 + 4 * 6);
    expect(await lines(laptop)).toEqual(screen);
  });

  it.each([["edited", true], ["edited while a turn starts here", false]])("gives way to a version the person chose on the other PC: %s", async (_name, quiet) => {
    const home = twoPc("home", LOW, { preload: quiet ? "" : turnStarts(1) });
    const laptop = twoPc("laptop", HIGH);
    const t = await started(home, laptop);
    const draft = await typed(home, "Book Monday", t + 10);
    await answers(home, "Monday it is", t + 11);
    await sends(home, laptop);
    await laptop.call("branch", { id: draft.id, text: "Book Tuesday" });
    await answers(laptop, "Tuesday it is", Date.now());
    await sends(laptop, home);
    const chosen = ["Start", "Book Tuesday", "Tuesday it is"];
    if (!quiet && (await lines(home)).at(-1) === "Queued 1") {
      await home.call("live", { value: false });
      chosen.push("Queued 1");
    }
    await meet(home, laptop);
    for (const pc of [home, laptop]) expect(await lines(pc)).toEqual(chosen);
  });

  it("stays when this PC's own end is the longer one and a new turn starts before the join", async () => {
    const home = twoPc("home", LOW, { preload: turnStarts(1) });
    const laptop = twoPc("laptop", HIGH);
    const t = await started(home, laptop);
    await home.call("live", { value: true });
    await typed(home, "Mine", t + 10);
    await answers(home, "My tool", t + 30);
    await answers(home, "My answer", t + 40);
    await alarm(laptop, "Alarm", t + 20);
    await laptop.call("flush");
    arrives(laptop, home);
    await home.call("live", { value: false });
    await home.call("poll");
    holds(await lines(home), ["Start", "Mine", "My tool", "My answer", "Queued 1"]);
    await home.call("live", { value: false });
    await home.call("poll");
    expect(await lines(home)).toEqual(["Start", "Mine", "Alarm", "My tool", "My answer", "Queued 1"]);
    await meet(home, laptop);
    for (const pc of [home, laptop]) expect(await lines(pc)).toEqual(["Start", "Mine", "Alarm", "My tool", "My answer", "Queued 1"]);
  });

  it("stays when it was written after the other PC's end came in and before that end showed", async () => {
    const home = twoPc("home", LOW, { preload: writesBetween('{ role: "bot", text: "Mine" }') });
    const laptop = twoPc("laptop", HIGH);
    const third = twoPc("third", MIDDLE);
    await started(home, laptop, third);
    await alarm(laptop, "Alarm", Date.now() - 50);
    const batch = await laptop.call<LivePacketBatch>("packets", { after: 0 });
    await home.call("ingest", { batch });
    holds(await lines(home), ["Start", "Mine"]);
    for (const screen of screens(home)) holds(screen, ["Start", "Mine"]);
    await home.call("poll");
    expect(await lines(home)).toEqual(["Start", "Mine", "Alarm"]);
    await meet(home, laptop, third);
    for (const pc of [home, laptop, third]) expect(await lines(pc)).toEqual(["Start", "Mine", "Alarm"]);
  });

  it("stays when the other PC names the joined end again while two more lines are written below it", async () => {
    const home = twoPc("home", LOW, { preload: writesAround("Second", "Third") });
    const laptop = twoPc("laptop", HIGH);
    const t = await started(home, laptop);
    await typed(home, "Mine", t + 10);
    await alarm(laptop, "Alarm", t + 20);
    const [mine, theirs] = [await home.call<LivePacketBatch>("packets", { after: 0 }), await laptop.call<LivePacketBatch>("packets", { after: 0 })];
    await home.call("ingest", { batch: theirs });
    await laptop.call("ingest", { batch: mine });
    await home.call("ingest", { batch: await laptop.call<LivePacketBatch>("packets", { after: theirs.packets.at(-1)!.seq }) });
    expect(await lines(home)).toEqual(["Start", "Mine", "Alarm", "Second", "Third"]);
    await meet(home, laptop);
    for (const pc of [home, laptop]) expect(await lines(pc)).toEqual(["Start", "Mine", "Alarm", "Second", "Third"]);
  });

  it.each([0, 400])("stays when another PC's join puts a shown line below another one, with %i newer lines", async (newer) => {
    const home = twoPc("home", LOW, { preload: aroundMerge("") });
    const laptop = twoPc("laptop", MIDDLE);
    const third = twoPc("third", HIGH);
    const t = await started(home, laptop, third);
    await alarm(laptop, "From the laptop", t + 10);
    await alarm(third, "From the third", t + 20);
    await answers(home, "Mine", t + 30);
    await home.call("batch", { count: newer });
    const mine = ["Mine", ...Array.from({ length: newer }, (_, i) => `row ${i}`)];
    await sends(home, third);
    await sends(laptop, home);
    expect(await lines(home)).toEqual(["Start", "From the laptop", ...mine]);
    expect(await lines(third)).toEqual(["Start", "From the third", ...mine]);
    const before = screens(home).length;
    await sends(third, home);
    for (const screen of screens(home).slice(before)) holds(screen, ["Start", "From the laptop", ...mine]);
    expect(await lines(home)).toEqual(["Start", "From the laptop", "From the third", ...mine]);
    await meet(home, laptop, third);
    for (const pc of [home, laptop, third]) expect(await lines(pc)).toEqual(["Start", "From the laptop", "From the third", ...mine]);
  });

  it.each([[LOW, HIGH], [HIGH, LOW]])("comes to rest in one order when a PC joined two of three lines first (%s, %s)", async (all, two) => {
    const home = twoPc("home", all);
    const laptop = twoPc("laptop", two);
    const third = twoPc("third", MIDDLE);
    const pcs = [home, laptop, third];
    const t = await started(home, laptop, third);
    await alarm(laptop, "Alarm", t + 10);
    await typed(third, "First", t + 20);
    await typed(home, "Second", t + 30);
    await answers(laptop, "Answer", t + 40);
    await answers(home, "Later", t + 50);
    for (const pc of pcs) await pc.call("flush");
    arrives(third, laptop);
    for (const [from, to] of [[laptop, home], [laptop, third], [third, home], [home, third]] as const) arrives(from, to);
    for (let pass = 0; pass < 2; pass++) for (const pc of pcs) await pc.call("poll");
    for (const pc of [home, third]) expect(await lines(pc)).toEqual(["Start", "Alarm", "First", "Second", "Answer", "Later"]);
    expect(await lines(laptop)).toEqual(["Start", "Alarm", "First", "Answer"]);
    const written = () => pcs.map((pc) => read<{ n: number }>(pc, `SELECT COUNT(*) AS n FROM sync_v2_packets WHERE writer = '${pc.writer}'`)[0]!.n);
    const counts: number[][] = [];
    for (let round = 0; round < 12; round++) {
      for (const pc of pcs) await pc.call("flush");
      for (const from of pcs) for (const to of pcs) if (from !== to) arrives(from, to);
      for (const pc of pcs) await pc.call("poll");
      counts.push(written());
    }
    expect(counts.at(-1)).toEqual(counts.at(-4));
    for (const pc of pcs) expect(await lines(pc)).toEqual(["Start", "Alarm", "First", "Second", "Answer", "Later"]);
  });

  it("stays when two PCs each put their own line below the other's at the same time", async () => {
    const home = twoPc("home", LOW, { preload: puts("Mine", "Yours") });
    const laptop = twoPc("laptop", HIGH, { preload: puts("Yours", "Mine") });
    const third = twoPc("third", MIDDLE);
    const t = await started(home, laptop, third);
    await typed(laptop, "Yours", t + 10);
    await typed(home, "Mine", t + 20);
    for (const pc of [home, laptop]) await pc.call("flush");
    arrives(home, laptop);
    arrives(laptop, home);
    for (const pc of [home, laptop]) await pc.call("poll");
    expect(await lines(home)).toEqual(["Start", "Yours", "Mine"]);
    expect(await lines(laptop)).toEqual(["Start", "Mine", "Yours"]);
    // both joins are done before either PC reads the other's
    for (const pc of [home, laptop]) await pc.call("flush");
    arrives(home, laptop);
    arrives(laptop, home);
    for (const pc of [home, laptop]) {
      await pc.call("poll");
      expect(await lines(pc)).toEqual(["Start", "Yours", "Mine"]);
    }
    await meet(home, laptop, third);
    const written = async () => Promise.all([home, laptop, third].map(async (pc) => (await pc.snapshot()).outbox));
    const settled = await written();
    await meet(home, laptop, third);
    expect(await written()).toEqual(settled);
    for (const pc of [home, laptop, third]) expect(await lines(pc)).toEqual(["Start", "Yours", "Mine"]);
  });

  it("stays when a turn starts between two pages of a long join and the other PC's clock is ahead", async () => {
    const home = twoPc("home", LOW, { preload: aroundMerge(`if (asked === 1) setImmediate(() => { does("live", { value: true }); does("append", { text: "Queued" }); });`) });
    const laptop = twoPc("laptop", HIGH);
    const t = await started(home, laptop);
    const all = await bothWrite(home, laptop, t, 30);
    await answers(home, "Last", t + 10_000);
    await alarm(laptop, "Ahead", Date.now() + 60_000);
    await laptop.call("flush");
    arrives(laptop, home);
    await home.call("live", { value: false });
    await home.call("poll");
    await home.call("live", { value: false });
    await home.call("poll");
    expect(loop(home)).toBeUndefined();
    await meet(home, laptop);
    for (const pc of [home, laptop]) {
      expect(loop(pc)).toBeUndefined();
      expect(await lines(pc)).toEqual([...all, "Last", "Ahead", "Queued"]);
    }
  });

  it("stays on a third PC when two joins that cross come in together", async () => {
    const home = twoPc("home", LOW, { preload: puts("Mine", "Your answer", "My answer") });
    const laptop = twoPc("laptop", HIGH, { preload: puts("Yours", "My answer", "Your answer") });
    const third = twoPc("third", MIDDLE);
    const t = await started(home, laptop, third);
    await typed(laptop, "Yours", t + 10);
    await answers(laptop, "Your answer", t + 11);
    await typed(home, "Mine", t + 20);
    await answers(home, "My answer", t + 21);
    await sends(laptop, third);
    await sends(home, third);
    await third.call("head", { id: read<{ id: string }>(third, "SELECT id FROM messages WHERE text = 'Your answer'")[0]!.id });
    for (const pc of [home, laptop]) await pc.call("flush");
    arrives(home, laptop);
    arrives(laptop, home);
    for (const pc of [home, laptop]) await pc.call("poll");
    expect(await lines(home)).toEqual(["Start", "Yours", "Your answer", "Mine", "My answer"]);
    expect(await lines(laptop)).toEqual(["Start", "Mine", "My answer", "Yours", "Your answer"]);
    for (const pc of [home, laptop]) {
      await pc.call("flush");
      arrives(pc, third);
    }
    await third.call("poll");
    expect(loop(third)).toBeUndefined();
    holds(await lines(third), ["Start", "Yours", "Your answer", "Mine", "My answer"]);
    await meet(home, laptop, third);
    for (const pc of [home, laptop, third]) {
      expect(loop(pc)).toBeUndefined();
      expect(await lines(pc)).toEqual(["Start", "Yours", "Your answer", "Mine", "My answer"]);
    }
  });

  it("goes in one order on a PC that joins and on one that only puts its own line last", async () => {
    const at = Date.now() + 60_000;
    const home = twoPc("home", LOW, { preload: writesBetween(`{ role: "bot", text: "Mine", at: ${at + 200} }`, `{ role: "bot", text: "My answer", at: ${at + 201} }`) });
    const laptop = twoPc("laptop", HIGH, { preload: NEVER_JOINS });
    await started(home, laptop);
    await alarm(laptop, "Alarm", at + 100);
    await home.call("ingest", { batch: await laptop.call<LivePacketBatch>("packets", { after: 0 }) });
    await sends(home, laptop);
    await home.call("poll");
    for (const pc of [home, laptop]) expect(await lines(pc)).toEqual(["Start", "Mine", "My answer", "Alarm"]);
    await meet(home, laptop);
    for (const pc of [home, laptop]) {
      expect(loop(pc)).toBeUndefined();
      expect(await lines(pc)).toEqual(["Start", "Mine", "My answer", "Alarm"]);
    }
  });

  it.each([[[1, 2]], [[]]])("keep their order by time, below the first answer, on two PCs of this version when a line typed on one comes in while a bot writes on the other, after its rows %j", async (first) => {
    const home = twoPc("home", LOW);
    const laptop = twoPc("laptop", HIGH);
    const t = await started(home, laptop);
    const live = wire();
    await live(home, laptop);
    await live(laptop, home);
    await home.call("live", { value: true });
    for (const i of first) await answers(home, `Step ${i}`, t + i * 10);
    await typed(laptop, "Typed", t + 25);
    await answers(laptop, "Answer", t + 26);
    await live(laptop, home);
    for (const i of [3, 4, 5]) await answers(home, `Step ${i}`, t + i * 10);
    await live(home, laptop);
    await home.call("live", { value: false });
    await meet(home, laptop);
    const all = first.length ? ["Start", "Step 1", "Step 2", "Typed", "Answer", "Step 3", "Step 4", "Step 5"] : ["Start", "Step 3", "Typed", "Answer", "Step 4", "Step 5"];
    for (const pc of [home, laptop]) {
      expect(loop(pc)).toBeUndefined();
      expect(await lines(pc)).toEqual(all);
    }
    const written = async () => Promise.all([home, laptop].map(async (pc) => (await pc.snapshot()).outbox));
    const settled = await written();
    for (const pc of [home, laptop]) await pc.call("restart");
    await meet(home, laptop);
    expect(await written()).toEqual(settled);
    for (const pc of [home, laptop]) expect(await lines(pc)).toEqual(all);
  });

  it("goes in that one order also when a third PC has written below the line meanwhile", async () => {
    const at = Date.now() + 60_000;
    const home = twoPc("home", LOW, { preload: writesBetween(`{ role: "bot", text: "Mine", at: ${at + 200} }); does("live", { value: true }`, ...[1, 2, 3].map((i) => `{ role: "bot", text: "Mine ${i}", at: ${at + 200 + i} }`)) });
    const laptop = twoPc("laptop", HIGH, { preload: NEVER_JOINS });
    const third = twoPc("third", MIDDLE);
    await started(home, laptop, third);
    await alarm(laptop, "Alarm", at + 100);
    const batch = await laptop.call<LivePacketBatch>("packets", { after: 0 });
    await third.call("ingest", { batch });
    await answers(third, "Below", at + 150);
    await home.call("ingest", { batch });
    await home.call("live", { value: false });
    await sends(home, laptop);
    expect(await lines(laptop)).toEqual(["Start", "Mine", "Mine 1", "Mine 2", "Mine 3", "Alarm"]);
    await home.call("ingest", { batch: await third.call<LivePacketBatch>("packets", { after: 0 }) });
    await home.call("live", { value: false });
    await home.call("settle");
    const all = ["Start", "Mine", "Mine 1", "Mine 2", "Mine 3", "Alarm", "Below"];
    expect(await lines(home)).toEqual(all);
    await meet(home, laptop, third);
    for (const pc of [home, laptop, third]) {
      expect(loop(pc)).toBeUndefined();
      expect(await lines(pc)).toEqual(all);
    }
  });

  it("shows in a chat that was saved with a line below itself", async () => {
    const home = twoPc("home", LOW);
    const t = await started(home);
    await answers(home, "Mine", t + 10);
    await home.close();
    const db = new DatabaseSync(join(home.dataDir, "messages.db"));
    db.exec("UPDATE messages SET json = json_set(json, '$.parentId', (SELECT id FROM messages WHERE text = 'Mine')) WHERE text = 'Start'");
    db.close();
    const again = twoPc("home", LOW, { dataDir: home.dataDir, folder: home.folder, preload: `import { Store } from "${source("./store.ts")}";
      Store.prototype.messagesFor = function (id) { return this.activePath(id); };` });
    const shown = await Promise.race([lines(again), new Promise<string[]>((done) => setTimeout(() => done(["the chat hangs"]), 8_000))]);
    expect(shown).toEqual(["Start", "Mine"]);
  });

  it("costs no walk through the chat for a line written here while the other PC's longer end waits", async () => {
    const home = twoPc("home", LOW, { preload: turnStarts(10) + `
      import { StatementSync } from "node:sqlite";
      import { Store } from "${source("./store.ts")}";
      const { get } = StatementSync.prototype;
      const { appendMessage } = Store.prototype;
      let reads;
      StatementSync.prototype.get = function (...args) {
        if (this.sourceSQL === "SELECT json FROM sync_v2_packets WHERE thread = ? AND writer = ? AND seq = ?") reads++;
        return get.apply(this, args);
      };
      Store.prototype.appendMessage = function (thread, row) {
        reads = 0;
        const written = appendMessage.call(this, thread, row);
        if (row.text.startsWith("Queued")) messageDatabase().exec("CREATE TABLE IF NOT EXISTS reads (n INTEGER); INSERT INTO reads VALUES (" + reads + ")");
        return written;
      };` });
    const laptop = twoPc("laptop", HIGH);
    await started(home, laptop);
    await home.call("batch", { count: 200 });
    await sends(home, laptop);
    await home.call("live", { value: true });
    await answers(home, "Mine", Date.now());
    const live = wire();
    for (const text of ["Alarm", "Alarm tool", "Alarm answer"]) await alarm(laptop, text, Date.now());
    for (let turn = 1; turn <= 10; turn++) {
      await live(laptop, home);
      await home.call("live", { value: false });
      await home.call("settle");
      await alarm(laptop, `More ${turn}`, Date.now());
    }
    holds(await lines(home), ["Start", "Mine", "Queued 1", "Queued 10"]);
    const reads = read<{ n: number }>(home, "SELECT n FROM reads").map((row) => row.n);
    expect(reads).toHaveLength(10);
    // the other PC wrote 13 lines at most since the two parted
    expect(reads.filter((n) => n > 26)).toEqual([]);
  });

  it.each([[2, "in part"], [2, "late"], [3, "in part"], [3, "late"]] as const)("stays when %i lines are saved in one go and reach the other PC %s", async (count, arrival) => {
    const together = Array.from({ length: count }, (_, i) => `Together ${i}`);
    const home = twoPc("home", LOW, { preload: `import { Store } from "${source("./store.ts")}";
      const { appendMessage } = Store.prototype;
      Store.prototype.appendMessage = function (thread, row) {
        if (row.text !== "Together") return appendMessage.call(this, thread, row);
        this.appendTogether(thread, ${JSON.stringify(together)}.map((text) => ({ id: crypto.randomUUID(), role: "bot", kind: "text", text, at: row.at })), () => {});
      };` });
    const laptop = twoPc("laptop", HIGH);
    const t = await started(home, laptop);
    const after = (await home.snapshot()).outbox;
    await answers(home, "Together", t + 10);
    const all = await home.call<LivePacketBatch>("packets", { after });
    expect(all.packets).toHaveLength(2 * count);
    const cut = arrival === "in part" ? 2 : 0;
    if (cut) await laptop.call("ingest", { batch: { ...all, packets: all.packets.slice(0, cut) } });
    await answers(laptop, "Other", t + 20);
    await home.call("ingest", { batch: await laptop.call<LivePacketBatch>("packets", { after: 0 }) });
    holds(await lines(home), ["Start", ...together]);
    await laptop.call("ingest", { batch: { ...all, packets: all.packets.slice(cut) } });
    await meet(home, laptop);
    for (const pc of [home, laptop]) expect(await lines(pc)).toEqual(["Start", ...together, "Other"]);
  });

  it("stays when a join that crosses this PC's own brings a newer line along", async () => {
    const home = twoPc("home", LOW, { preload: puts("Mine", "Yours", "My answer") });
    const laptop = twoPc("laptop", HIGH, { preload: puts("Yours", "My answer") });
    const t = await started(home, laptop);
    await typed(laptop, "Yours", t + 10);
    await typed(home, "Mine", t + 20);
    await answers(home, "My answer", t + 21);
    for (const pc of [home, laptop]) await pc.call("flush");
    arrives(home, laptop);
    arrives(laptop, home);
    for (const pc of [home, laptop]) await pc.call("poll");
    expect(await lines(home)).toEqual(["Start", "Yours", "Mine", "My answer"]);
    await answers(laptop, "Newer", t + 30);
    const before = screens(home).length;
    await sends(laptop, home);
    const seen = screens(home).slice(before);
    expect(seen.length).toBeGreaterThan(0);
    for (const screen of [...seen, await lines(home)]) holds(screen, ["Start", "Yours", "Mine", "My answer"]);
    await meet(home, laptop);
    for (const pc of [home, laptop]) expect(loop(pc)).toBeUndefined();
    const shown = await lines(home);
    holds(shown, ["Start", "Yours", "Mine", "My answer", "Newer"]);
    expect(await lines(laptop)).toEqual(shown);
  });

  it("stays away when the person picked the other version and wrote on there", async () => {
    const old = twoPc("home", LOW, { preload: NEVER_JOINS });
    const laptop = twoPc("laptop", HIGH);
    const t = await started(old, laptop);
    for (const [i, text] of ["Alarm", "Alarm tool", "Alarm answer"].entries()) await alarm(laptop, text, t + 10 + i);
    await typed(old, "Mine", t + 30);
    const mine = await answers(old, "My answer", t + 31);
    await sends(laptop, old);
    expect((await lines(old)).at(-1)).toBe("Alarm answer");
    await old.call("head", { id: mine.id });
    await typed(old, "Next", Date.now());
    await old.close();
    const home = twoPc("home", LOW, { folder: old.folder, dataDir: old.dataDir });
    for (let pass = 0; pass < 2; pass++) await home.call("poll");
    expect(await lines(home)).toEqual(["Start", "Mine", "My answer", "Next"]);
  });

  it("makes no PC write on and on", async () => {
    const home = twoPc("home", LOW);
    const laptop = twoPc("laptop", HIGH);
    const third = twoPc("third", MIDDLE);
    const all = await bothWrite(home, laptop, await started(home, laptop, third));
    await home.call("live", { value: false });
    await home.call("flush");
    const live = wire();
    await live(home, third);
    for (let page = 0; page < 12; page++) {
      for (let i = 0; i < 4; i++) {
        await alarm(laptop, `Page ${page}.${i}`, Date.now());
        all.push(`Page ${page}.${i}`);
      }
      const before = heads(third);
      await live(laptop, third);
      expect(heads(third) - before).toBeLessThanOrEqual(1);
    }
    expect(await lines(third)).toEqual(all);
    await meet(home, laptop, third);
    const pcs = [home, laptop, third];
    const written = async () => Promise.all(pcs.map(async (pc) => (await pc.snapshot()).outbox));
    const settled = await written();
    await meet(...pcs);
    expect(await written()).toEqual(settled);
    for (const pc of pcs) expect(await lines(pc)).toEqual(all);
  });
});
