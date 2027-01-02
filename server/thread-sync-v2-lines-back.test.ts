import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { askStates } from "../shared/open-question.ts";
import { planCompaction } from "./context-compaction.ts";
import type { Message } from "./store.ts";
import { arrives, closeTwoPcs, HIGH, isNotice, LOW, texts, twoPc, visible, type TwoPc } from "./testing/two-pcs.ts";

const MIDDLE = "5b000000-0000-4000-8000-000000000000";
/** As an earlier version: it never joins two lines and never looks for lost ones. */
const EARLIER = `import { ThreadSyncV2 } from "${new URL("./thread-sync-v2.ts", import.meta.url).href}";
  ThreadSyncV2.prototype.merge = async () => undefined;
  ThreadSyncV2.prototype.leftLines = async () => ({ lines: 0, tools: 0, typed: 0, apart: 0 });`;

afterEach(closeTwoPcs);

const earlier = (name: string, writer: string) => twoPc(name, writer, { preload: EARLIER });

/** The same PC after the update: all an earlier version leaves behind is the word that it looked. */
async function updated(pc: TwoPc, name: string): Promise<TwoPc> {
  await pc.close();
  const db = new DatabaseSync(join(pc.dataDir, "messages.db"));
  db.exec("DROP TABLE IF EXISTS sync_v2_held; DROP TABLE IF EXISTS sync_v2_looks; DELETE FROM sync_v2_hidden; INSERT INTO sync_v2_hidden VALUES ('thread', '')");
  db.close();
  return twoPc(name, pc.writer, { folder: pc.folder, dataDir: pc.dataDir });
}

const says = (pc: TwoPc, text: string, at: number, patch?: Partial<Message>) => pc.call<Message>("append", { role: "bot", text, at, patch });
const types = (pc: TwoPc, text: string, at: number) => pc.call<Message>("append", { text, at });
const sums = (pc: TwoPc, summary: string, covered: Message, at: number) => pc.call<Message>("append", { role: "bot", at, patch: { kind: "compaction", compaction: {
  v: 1, summary, coveredThroughId: covered.id, firstKeptId: null, contextWindow: 100_000, estimatedTokensBefore: 1_000, sourceMessageCount: 1 } } });

async function sends(from: TwoPc, ...to: TwoPc[]): Promise<void> {
  await from.call("flush");
  for (const pc of to) {
    arrives(from, pc);
    await pc.call("poll");
  }
}
async function meet(...pcs: TwoPc[]): Promise<void> {
  for (let round = 0; round < 4; round++) for (const pc of pcs) await sends(pc, ...pcs.filter((other) => other !== pc));
}
async function started(home: TwoPc, ...others: TwoPc[]): Promise<number> {
  for (const pc of [home, ...others]) await pc.call("still");
  const t = Date.now() - 3_600_000;
  await types(home, "Start", t);
  await sends(home, ...others);
  return t;
}

const path = async (pc: TwoPc) => visible(await pc.snapshot()).filter((row) => !isNotice(row));
const lines = async (pc: TwoPc) => texts(await pc.snapshot()).filter(Boolean);
const notices = async (pc: TwoPc) => visible(await pc.snapshot()).filter(isNotice).length;
const outbox = async (pc: TwoPc) => (await pc.snapshot()).outbox;
const nextTurn = (messages: Message[]) => {
  const plan = planCompaction({ messages, contextWindow: 100_000 });
  if (plan.needed || plan.status !== "fits") throw new Error("the next turn does not fit");
  return { tokens: plan.estimatedTokens, summary: plan.previous?.value.summary, text: plan.transcript.map((entry) => entry.text).join("\n") };
};
/** Rows that two PCs keep below different lines. */
function torn(pc: TwoPc): number {
  const db = new DatabaseSync(join(pc.dataDir, "messages.db"), { readOnly: true });
  try {
    return db.prepare(`SELECT row_id FROM sync_v2_frontier WHERE thread = 'thread' AND kind = 'row'
      GROUP BY row_id HAVING COUNT(DISTINCT COALESCE(json_extract(json, '$.value.parentId'), '')) > 1`).all().length;
  } finally {
    db.close();
  }
}
/** Two passes: the second one finds nothing new, so the PC has looked by then. */
async function looks(pc: TwoPc): Promise<void> {
  for (let pass = 0; pass < 2; pass++) await pc.call("poll");
}
async function writesNothingAgain(pc: TwoPc, name: string): Promise<void> {
  const [before, written] = [await lines(pc), await outbox(pc)];
  await pc.call("restart");
  await looks(pc);
  expect(await outbox(pc)).toBe(written);
  const again = await updated(pc, name);
  await looks(again);
  expect(await outbox(again)).toBe(written);
  expect(await lines(again)).toEqual(before);
}

const long = (text: string) => `${text} ${"word ".repeat(40)}`.trim();

describe("old lines that come back", { timeout: 120_000 }, () => {
  it.each(["alarm", "note", "open", "none"] as const)("replays the answered correction from the shorter summary after %s", async (afterReply) => {
    const old = earlier("home", LOW);
    const laptop = earlier("laptop", HIGH);
    const t = await started(old, laptop);
    const correction = "Correction, use the east entrance.";
    await types(old, correction, t + 10);
    const answer = await says(old, "Understood.", t + 20);
    await sums(old, "Use the east entrance.", answer, t + 30);
    if (afterReply !== "none") await types(old, "Could we print maps?", t + 35);
    if (afterReply === "alarm" || afterReply === "note") await says(old, "Another report is ready.", t + 36, { turnStart: afterReply });
    let last = await says(laptop, long("Start the report."), t + 40);
    for (let i = 1; i <= 10; i++) last = await says(laptop, long(`Covered ${i}`), t + 40 + i);
    await sums(laptop, "Use the west entrance.", last, t + 60);
    await sends(laptop, old);
    const home = await updated(old, "home");
    await looks(home);
    const after = await path(home);
    expect(after.map((row) => row.text)).toContain(correction);
    expect(nextTurn(after).text).toContain(correction);
    expect(nextTurn(after).text).not.toContain("Could we print maps?");
  });

  it("leave the next turn at the summary that covers the most, not at a shorter one", async () => {
    const old = earlier("home", LOW);
    const laptop = earlier("laptop", HIGH);
    const t = await started(old, laptop);
    const start = (await path(old))[0]!;
    await says(old, long("Late news"), t + 3_000);
    await sums(old, "Only the start.", start, t + 3_100);
    await says(old, long("Other answer"), t + 3_500);
    let last = start;
    for (let i = 1; i <= 32; i++) last = await says(laptop, long(`Covered ${i}`), t + 10 * i);
    await sums(laptop, "Start and 32 lines.", last, t + 400);
    await says(laptop, "Tail", t + 4_500);
    await sends(laptop, old);
    const before = await path(old);
    expect(before.map((row) => row.text)).not.toContain(long("Late news"));
    const home = await updated(old, "home");
    await looks(home);
    const after = await path(home);
    const back = after.filter((row) => row.kind !== "compaction" && !before.some((shown) => shown.id === row.id));
    expect(back.map((row) => row.text)).toEqual([long("Late news"), long("Other answer")]);
    const [was, is] = [nextTurn(before), nextTurn(after)];
    expect(is.summary).toBe("Start and 32 lines.");
    expect(is.text).not.toContain("Covered");
    expect(is.tokens - was.tokens).toBeLessThanOrEqual(nextTurn(back).tokens);
    await writesNothingAgain(home, "home");
  });

  it("leave the next turn at the summary that covers them when the shown one is newer and shorter", async () => {
    const old = earlier("home", LOW);
    const laptop = earlier("laptop", HIGH);
    const t = await started(old, laptop);
    let last: Message | undefined;
    for (let i = 1; i <= 20; i++) last = await says(old, long(`Covered ${i}`), t + 20 + i);
    await sums(old, "Start and 20 lines.", last!, t + 100);
    const shown = await says(laptop, "Shown", t + 10);
    await sums(laptop, "Start and one line.", shown, t + 200);
    for (let i = 1; i <= 25; i++) await says(laptop, `Tail ${i}`, t + 200 + i);
    await sends(laptop, old);
    const before = await path(old);
    expect(before.map((row) => row.text)).not.toContain(long("Covered 1"));
    const home = await updated(old, "home");
    await looks(home);
    const after = await path(home);
    expect(after.map((row) => row.text)).toContain(long("Covered 1"));
    const [was, is] = [nextTurn(before), nextTurn(after)];
    expect(is.summary).toBe("Start and 20 lines.");
    expect(is.text).not.toContain("Covered");
    expect(is.text).toContain("Shown");
    expect(is.tokens - was.tokens).toBeLessThanOrEqual(nextTurn([shown]).tokens);
    await writesNothingAgain(home, "home");
  });

  it.each([["short summaries", false], ["one summary that covers more than the shown one", true]])("cost the next turn no more than their own length when ten of them each carry a summary: %s", async (_name, wide) => {
    const old = earlier("home", LOW);
    const laptop = earlier("laptop", HIGH);
    const t = await started(old, laptop);
    const start = (await path(old))[0]!;
    for (let round = 0; round < 10; round++) {
      const at = t + 10_000 * (round + 1);
      const mine = await says(old, long(`Mine ${round}`), at + 10);
      await sums(old, `Short ${round}.`, round % 2 ? start : mine, at + 20);
      await says(old, long(`More ${round}`), at + 30);
      let last: Message | undefined;
      for (let i = 0; i < 5; i++) last = await says(laptop, long(`Shown ${round}.${i}`), at + i);
      if (round === (wide ? 0 : 8)) await sums(laptop, `All to ${round}.`, last!, at + 5);
      await sends(laptop, old);
      await says(old, `Next ${round}`, at + 100);
      await sends(old, laptop);
    }
    const before = await path(old);
    expect(before.map((row) => row.text).filter((text) => /^(Mine|More)/.test(text ?? ""))).toEqual([]);
    const home = await updated(old, "home");
    await looks(home);
    const after = await path(home);
    const back = after.filter((row) => row.kind !== "compaction" && !before.some((shown) => shown.id === row.id));
    expect(back).toHaveLength(20);
    const [was, is] = [nextTurn(before), nextTurn(after)];
    if (!wide) expect(is.summary).toBe("All to 8.");
    const counts = after.findLast((row) => row.kind === "compaction")!.compaction as { coveredThroughId: string };
    const cut = after.findIndex((row) => row.id === counts.coveredThroughId);
    const read = back.filter((row) => after.indexOf(row) > cut);
    expect(is.tokens - was.tokens).toBeLessThanOrEqual(read.length ? nextTurn(read).tokens : 0);
    await writesNothingAgain(home, "home");
  });

  it.each([["a line of the bot", false], ["a question with its answer", true]])("are told to the bot when the summary was written without them: %s", async (_name, asked) => {
    const old = earlier("home", LOW);
    const laptop = earlier("laptop", HIGH);
    const t = await started(old, laptop);
    if (asked) await types(old, "Which color?", t + 5);
    await says(old, "Forecast is violet", t + 10);
    let last: Message | undefined;
    for (let i = 1; i <= 4; i++) last = await says(laptop, `Beacon ${i}`, t + 20 * i);
    await sums(laptop, "Start and four beacons.", last!, t + 100);
    await sends(laptop, old);
    const home = await updated(old, "home");
    await looks(home);
    const back = [...asked ? ["Which color?"] : [], "Forecast is violet"];
    expect(await lines(home)).toEqual(["Start", ...back, "Beacon 1", "Beacon 2", "Beacon 3", "Beacon 4"]);
    const next = nextTurn(await path(home));
    expect(next.summary).toBe("Start and four beacons.");
    expect(next.text.split("\n").slice(3)).toEqual(back);
    await writesNothingAgain(home, "home");
  });

  it("are not told to the bot when a summary covers the stretch they come back in", async () => {
    const old = earlier("home", LOW);
    const laptop = earlier("laptop", HIGH);
    const t = await started(old, laptop);
    await says(old, "Forecast", t + 10);
    await types(old, "Reserve violet seats", t + 30);
    let last: Message | undefined;
    for (let i = 1; i <= 4; i++) last = await says(laptop, `Beacon ${i}`, t + 20 * i);
    await sums(laptop, "Start and four beacons.", last!, t + 100);
    await sends(laptop, old);
    const before = nextTurn(await path(old));
    const home = await updated(old, "home");
    await looks(home);
    expect(await lines(home)).toEqual(["Start", "Forecast", "Beacon 1", "Reserve violet seats", "Beacon 2", "Beacon 3", "Beacon 4"]);
    // an old "do this" must not start work today
    expect(nextTurn(await path(home))).toEqual(before);
  });

  it.each([["was off meanwhile", false, false], ["looks at the same moment", true, false], ["was off meanwhile, beside a PC on the earlier version", false, true], ["looks at the same moment, beside a PC on the earlier version", true, true]])("come back once on two PCs when the second %s", async (_name, together, third) => {
    const old = earlier("home", LOW);
    const behind = earlier("laptop", HIGH);
    const others = third ? [earlier("third", MIDDLE)] : [];
    const t = await started(old, behind, ...others);
    for (let round = 0; round < 20; round++) {
      const at = t + 1_000 * (round + 1);
      for (let i = 0; i < 2; i++) await says(old, `Mine ${round}.${i}`, at + i * 700);
      for (let i = 0; i < 3; i++) await says(behind, `Alarm ${round}.${i}`, at + i * 10 + 5);
      await sends(behind, old, ...others);
      await says(old, `Next ${round}`, at + 100);
      await sends(old, behind, ...others);
    }
    expect((await lines(old)).filter((text) => text!.startsWith("Mine"))).toEqual([]);
    expect(await lines(behind)).toEqual(await lines(old));
    // the laptop is off while these are written, between the times of the last lost lines
    for (let i = 0; i < 50; i++) await says(old, `Meanwhile ${i}`, t + 20_200 + i * 20);
    // the earlier version told of each split it kept
    const told = [await notices(old), await notices(behind), ...await Promise.all(others.map(notices))];
    const [home, laptop] = [await updated(old, "home"), await updated(behind, "laptop")];
    await looks(home);
    if (together) await looks(laptop);
    for (let i = 0; i < 30; i++) await says(home, `Since ${i}`, Date.now());
    const before = await outbox(laptop);
    await sends(home, laptop, ...others);
    await laptop.call("poll");
    if (!together) expect(await outbox(laptop)).toBe(before);
    await meet(home, laptop, ...others);
    const all = await lines(home);
    expect(all.filter((text) => text!.startsWith("Mine"))).toHaveLength(40);
    expect(new Set(all).size).toBe(1 + 20 * 6 + 50 + 30);
    expect(all).toHaveLength(1 + 20 * 6 + 50 + 30);
    const settled = await Promise.all([home, laptop, ...others].map(outbox));
    await meet(home, laptop, ...others);
    expect(await Promise.all([home, laptop, ...others].map(outbox))).toEqual(settled);
    for (const [i, pc] of [home, laptop, ...others].entries()) {
      expect(await lines(pc)).toEqual(all);
      expect(await notices(pc)).toBeLessThanOrEqual(told[i]!);
    }
    for (const pc of [home, laptop]) expect(torn(pc)).toBe(0);
  });

  it.each([["the first one again", 1], ["the edited one after all", 2], ["the edited one", 0]])("bring the version the person picked last: %s", async (_name, picks) => {
    const old = earlier("home", LOW);
    const laptop = earlier("laptop", HIGH);
    const t = await started(old, laptop);
    await says(old, "Reminder", t + 1);
    const first = await types(old, "First choice", t + 2);
    await says(old, "First reply", t + 3);
    const changed = await old.call<Message>("branch", { id: first.id, text: "Changed choice" });
    await says(old, "Changed reply", Date.now());
    if (picks > 0) await old.call("head", { id: first.id });
    if (picks > 1) await old.call("head", { id: changed.id });
    await types(old, "Use this one", Date.now());
    const kept = picks === 1 ? ["Reminder", "First choice", "First reply", "Use this one"] : ["Reminder", "Changed choice", "Changed reply", "Use this one"];
    expect(await lines(old)).toEqual(["Start", ...kept]);
    for (let i = 1; i <= 8; i++) await says(laptop, `Beacon ${i}`, t + i * 10);
    await sends(laptop, old);
    expect((await lines(old)).at(-1)).toBe("Beacon 8");
    const home = await updated(old, "home");
    await looks(home);
    expect((await lines(home)).filter((text) => !/^(Start|Beacon)/.test(text!))).toEqual(kept);
    await meet(home, laptop);
    await writesNothingAgain(home, "home");
  });

  it("come back when the person had gone back to them and a new line of the other PC took them off again", async () => {
    const old = earlier("home", LOW);
    const laptop = earlier("laptop", HIGH);
    const t = await started(old, laptop);
    const mine = await types(old, "Mine", t + 10);
    for (let i = 1; i <= 2; i++) await says(laptop, `Alarm ${i}`, t + 20 + i);
    await sends(laptop, old);
    expect(await lines(old)).toEqual(["Start", "Alarm 1", "Alarm 2"]);
    await old.call("head", { id: mine.id });
    expect(await lines(old)).toEqual(["Start", "Mine"]);
    await says(laptop, "Alarm 3", t + 30);
    await sends(laptop, old);
    expect(await lines(old)).toEqual(["Start", "Alarm 1", "Alarm 2", "Alarm 3"]);
    const home = await updated(old, "home");
    await looks(home);
    expect(await lines(home)).toEqual(["Start", "Mine", "Alarm 1", "Alarm 2", "Alarm 3"]);
    await writesNothingAgain(home, "home");
  });

  it("come back on a new PC that takes in the files of two others in one go", async () => {
    const old = earlier("home", LOW);
    const laptop = earlier("laptop", HIGH);
    const t = await started(old, laptop);
    await says(old, "Here", t + 10);
    await says(old, "Kept", t + 40);
    for (const [text, at] of [["Other", 20], ["Elsewhere", 30], ["End", 50]] as const) await says(laptop, text, t + at);
    await sends(laptop, old);
    await types(old, "Queued", t + 60);
    await meet(old, laptop);
    expect(await lines(old)).toEqual(["Start", "Other", "Elsewhere", "End", "Queued"]);
    const fresh = twoPc("third", MIDDLE);
    await fresh.call("still");
    await fresh.call("pull");
    for (const pc of [old, laptop]) arrives(pc, fresh);
    await fresh.call("poll");
    await fresh.call("restart");
    await looks(fresh);
    expect(await lines(fresh)).toEqual(["Start", "Here", "Other", "Elsewhere", "Kept", "End", "Queued"]);
    await writesNothingAgain(fresh, "third");
  });

  it.each([["is edited later", true], ["is still on the screen", false]])("stay away when the person left them for a version that %s", async (_name, edits) => {
    const old = earlier("home", LOW);
    const laptop = earlier("laptop", HIGH);
    const t = await started(old, laptop);
    const mine = await types(old, "Mine", t + 10);
    const answer = await says(old, "My answer", t + 11);
    for (let i = 1; i <= 3; i++) await says(laptop, `Alarm ${i}`, t + 20 + i);
    await sends(laptop, old);
    expect((await lines(old)).at(-1)).toBe("Alarm 3");
    await old.call("head", { id: answer.id });
    if (edits) await old.call("branch", { id: mine.id, text: "Mine, edited" });
    await says(old, "New answer", Date.now());
    const kept = ["Start", ...edits ? ["Mine, edited"] : ["Mine", "My answer"], "New answer"];
    expect(await lines(old)).toEqual(kept);
    const home = await updated(old, "home");
    await looks(home);
    expect(await lines(home)).toEqual(kept);
    await writesNothingAgain(home, "home");
  });

  it.each([["options", ["North", "South"]], ["free words", []]])("keep a question open that a line written without seeing it would answer: %s", async (_name, options) => {
    const old = earlier("home", LOW);
    const laptop = earlier("laptop", HIGH);
    const t = await started(old, laptop);
    await says(old, "Old question", t + 10, { kind: "options", card: { title: "Travel", subtitle: "Where?", options, askUser: true, staysOpen: true } });
    await says(laptop, "Direction?", t + 20);
    const strangers = [await types(laptop, "North", t + 30)];
    await says(laptop, "Recorded", t + 40);
    strangers.push(await types(laptop, "Thanks", t + 50));
    await sends(laptop, old);
    const home = await updated(old, "home");
    await looks(home);
    const rows = await path(home);
    expect(rows.map((row) => row.text)).toEqual(["Start", "Old question", "Direction?", "North", "Recorded", "Thanks"]);
    expect([...askStates(rows)].map(([card, state]) => [card.text, state.state])).toEqual([["Old question", "waiting"]]);
    await meet(home, laptop);
    expect([...askStates(await path(laptop))].map(([, state]) => state.state)).toEqual(["waiting"]);
    await writesNothingAgain(home, "home");
  });
});
