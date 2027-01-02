import fs, { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

import type { createMemorySleep, MemorySleep } from "../memory-sleep.ts";
import type { markTidied, memorySyncDir, MemorySyncLedger, syncBotMemory } from "../memory-sync.ts";
import type { restPlan } from "../note-rest-plan.ts";
import { lineMark } from "../note-rest.ts";
import { applyPicks, currentPicks, PICKS_FILE, type PickChange, type PickEntry } from "../picks.ts";
import { memoryFileRaw, memorySystemPrompt, readMemoryTopic, restingNow, workspaceDir, writeMemoryFile } from "../workspace.ts";

const DAY = 86_400_000;
const HOUR = 3_600_000;
/** One version's night, planner and sync, so an older version can be the second PC. */
export type RestVersion = { old: boolean; createMemorySleep: typeof createMemorySleep; restPlan: typeof restPlan; syncBotMemory: typeof syncBotMemory; memorySyncDir: typeof memorySyncDir; markTidied: typeof markTidied };
export type LifeReport = { broken: string[]; steps: Record<string, number>; stops: Record<string, number>; most: number };

const WRITES = ["renameSync", "openSync", "linkSync", "rmSync", "unlinkSync", "writeFileSync", "appendFileSync", "copyFileSync", "truncateSync"] as const;
const real = Object.fromEntries(WRITES.map((name) => [name, fs[name]]));
let left = Infinity;
let writes = 0;
// from the write it stops at on, nothing reaches the disk any more
for (const name of WRITES) Object.assign(fs, { [name]: (...args: unknown[]) => {
  if (name !== "openSync" || args[1] !== "r") {
    writes += 1;
    if (writes > left) throw new Error(`stopped at ${name}`);
  }
  return Reflect.apply(real[name]!, fs, args);
} });
// a stop here is the app's, not the PC's
Object.assign(fs, { fsyncSync() {} });
syncBuiltinESMExports();

function dice(seed: number) {
  let state = seed;
  return (n: number) => {
    state = (Math.imul(1_664_525, state) + 1_013_904_223) >>> 0;
    return Math.floor((n * state) / 4_294_967_296);
  };
}
// lower case and never a word a kind goes by
const word = (n: number) => `zu${[n % 20, Math.floor(n / 20) % 20, Math.floor(n / 400) % 20].map((at) => "bdfgklmnprstvwxzbdfg"[at]! + "aeiou"[at % 5]!).join("")}`;
const textOf = ({ key, picked, tweaks }: PickEntry) => [`${key}: ${picked}`, ...tweaks.map(({ said }) => said)].join(" + ");
const rowsOf = (text: string) => text.split(/\r?\n/).filter((row) => row.trim());
const subsequence = (small: string[], large: string[]) => {
  let at = 0;
  for (const row of large) if (row === small[at]) at += 1;
  return at === small.length;
};

/** One random life of a bot on two PCs, the first on `mine`; every step is checked. */
export async function restLife(seed: number, dir: string, now: number, mine: RestVersion, other: RestVersion, options: { stops?: boolean } = {}): Promise<LifeReport> {
  const rand = dice(seed);
  const report: LifeReport = { broken: [], steps: {}, stops: {}, most: 0 };
  let clock = now - 75 * DAY;
  let words = 0;
  const fresh = () => word(words++ * 7 + (seed % 7));
  const always = new Set<string>();
  const old = ["- the boat key hangs by the door", "- the red tin holds screws"];

  const pc = (name: string, version: RestVersion) => {
    const bot = `life-${seed}-${name}`;
    const dataDir = join(dir, bot);
    const drive = join(dir, `${bot}-drive`);
    for (const path of [dataDir, drive, join(workspaceDir(bot), "memory")]) mkdirSync(path, { recursive: true });
    const ledger: MemorySyncLedger = { bots: {} };
    const self = {
      name, version, bot, drive, ledger, enabled: true, notes: "", loads: new Set<string>(), written: new Set<string>(), outdated: new Set<string>(), sleep: undefined as unknown as MemorySleep,
      topic: (file: string) => readMemoryTopic(bot, file) ?? "",
      picks: () => currentPicks(self.topic(PICKS_FILE)),
      start() {
        self.sleep = version.createMemorySleep({
          dataDir, bots: () => [bot], live: () => true, enabled: () => self.enabled, busy: () => false, changed() {}, now: () => clock,
          tidied: (_, before, after) => version.markTidied(ledger, "bot-1", before, after),
        });
      },
      send: () => version.syncBotMemory(drive, "bot-1", workspaceDir(bot), ledger, { now: clock, host: bot }),
      file: () => join(version.memorySyncDir(drive, "bot-1"), `${ledger.device}.json`),
    };
    return self;
  };
  type Pc = ReturnType<typeof pc>;
  const pcs = [pc("a", mine), pc("b", other)] as const;
  const fail = (step: string, at: Pc, what: string) => report.broken.push(`${step} on ${at.name}: ${what}`);
  const decide = (at: Pc, changes: PickChange[]) => writeFileSync(join(workspaceDir(at.bot), "memory", PICKS_FILE), applyPicks(at.topic(PICKS_FILE), changes)!.text);
  const choice = (key: string, picked: string): PickChange => ({ kind: "pick", key, picked, said: picked, at: clock });
  const deliver = (from: Pc, to: Pc) => {
    mkdirSync(join(to.version.memorySyncDir(to.drive, "bot-1")), { recursive: true });
    writeFileSync(join(to.version.memorySyncDir(to.drive, "bot-1"), `${from.ledger.device}.json`), readFileSync(from.file()));
    to.send();
  };
  const settle = () => {
    const [a, b] = pcs;
    for (const at of pcs) at.send();
    for (let round = 0; round < 2; round++) {
      deliver(a, b);
      deliver(b, a);
    }
  };

  const check = (step: string, at: Pc) => {
    if (at.version.old) return;
    const raw = memoryFileRaw(at.bot);
    if (raw !== at.notes) fail(step, at, "the notes changed");
    const kept = `${raw}\n${at.topic("dreamed.md")}`;
    for (const row of [...at.written, ...old]) if (!kept.includes(row)) fail(step, at, "a line is gone");
    const current = at.picks();
    const resting = new Set(restingNow(at.bot).filter(({ kind }) => kind === "pick").map(({ id }) => id));
    const prompt = memorySystemPrompt(at.bot, false, at.enabled);
    const shown = new Set(current.filter(({ key, picked }) => prompt.includes(`- ${key} (`) && prompt.includes(picked)).map(({ id }) => id));
    for (const { id, key } of current) {
      if (at.enabled && resting.has(id) === shown.has(id)) fail(step, at, `a choice is on ${shown.has(id) ? "both sides" : "neither side"}`);
      if (!at.enabled && !shown.has(id)) fail(step, at, "a choice is hidden with Auto Notes off");
      if (at.enabled && resting.has(id) && always.has(key)) fail(step, at, "a choice that always loads rests");
      if (at.loads.has(id) && !shown.has(id)) fail(step, at, "a returned or changed choice rests again with no night between");
    }
    for (const answer of at.outdated) if (prompt.includes(answer)) fail(step, at, "an old answer shows");
    if (!at.enabled) return;
    const size = (entries: PickEntry[]) => entries.reduce((sum, entry) => sum + textOf(entry).length, 0);
    const [away, awake] = [current.filter(({ id }) => resting.has(id)), current.filter(({ id }) => !resting.has(id))];
    report.most = Math.max(report.most, size(away) / (size(current) || 1));
    if (size(away) * 5 > size(current)) fail(step, at, "more than a fifth rests");
    const said = new Set(awake.flatMap((entry) => textOf(entry).match(/\d+/g) ?? []));
    if (away.some((entry) => (textOf(entry).match(/\d+/g) ?? []).some((number) => !said.has(number)))) fail(step, at, "a number only a resting choice says");
  };

  /** Runs a step, in half of the lives' steps with the app stopping at one of its writes and starting again. False when it stopped. */
  const act = async (step: string, at: Pc, work: () => unknown): Promise<boolean> => {
    report.steps[step] = (report.steps[step] ?? 0) + 1;
    writes = 0;
    left = options.stops !== false && rand(2) ? rand(12) : Infinity;
    const stopAt = left;
    try {
      await work();
    } catch (error) {
      if (writes <= stopAt) throw error;
    } finally {
      left = Infinity;
    }
    if (writes <= stopAt) return true;
    const place = `${step} ${stopAt + 1}`;
    report.stops[place] = (report.stops[place] ?? 0) + 1;
    at.sleep.dispose();
    at.start();
    return false;
  };

  const steps: Record<string, (at: Pc) => Promise<void>> = {
    async night(at) {
      const plan = await at.version.restPlan(at.bot, {
        folder: workspaceDir, dataDir: join(dir, at.bot), now: () => clock, since: () => now - 100 * DAY, resting: restingNow, routines: () => [],
        rows: (_, from) => Array.from({ length: 20 }, (_, n) => ({ who: "user" as const, at: from + 9 * HOUR + n, text: "hello" })),
        generate: async (prompt) => {
          const rows = [...prompt.matchAll(/^(\d+)(\*?) [NC] /gm)];
          return JSON.stringify({ used: rows.filter(() => !rand(60)).map(([, n]) => Number(n)), broken: [], replaced: [], once: [], keep: [], harm: Object.fromEntries(rows.filter(([, , star]) => star).map(([, n]) => [n, 1])) });
        },
      });
      if (!at.enabled) return;
      const before = memoryFileRaw(at.bot);
      await act("night", at, () => {
        at.sleep.wake?.(at.bot);
        if (plan) at.sleep.rest(at.bot, plan, clock);
      });
      for (const each of pcs) each.loads.clear();
      if (at.version.old) at.notes = memoryFileRaw(at.bot);
      else if (memoryFileRaw(at.bot) !== before) fail("night", at, "it wrote the notes");
    },
    async return(at) {
      const items = restingNow(at.bot).filter(({ kind }) => kind === "pick").filter(() => rand(2));
      let done = false;
      if (await act("return", at, () => { done = at.sleep.back(at.bot, items); }) && done) for (const { id } of items) at.loads.add(id);
    },
    async wake(at) {
      await act("wake", at, () => at.sleep.wake?.(at.bot));
    },
    async undo(at) {
      const run = at.sleep.latest(at.bot);
      const ids = run ? [run.runId, ...(run.older ?? [])] : [];
      if (!ids.length) return;
      const before = rowsOf(memoryFileRaw(at.bot));
      const runId = ids[rand(ids.length)]!;
      await act("undo", at, () => at.sleep.undo(at.bot, runId));
      for (const each of pcs) each.loads.clear();
      at.notes = memoryFileRaw(at.bot);
      if (at.version.old) return;
      const after = rowsOf(at.notes);
      if (!subsequence(before, after)) fail("undo", at, "a line of the notes is gone or moved");
      const added = after.filter((row) => !before.includes(row));
      if (added.some((row) => !old.includes(row) && !/^#|^Old heading/.test(row))) fail("undo", at, "it added a line of its own");
      if (old.some((line) => after.filter((row) => row === line).length > 1)) fail("undo", at, "a line stands twice");
    },
    async tweak(at) {
      const entries = at.picks();
      const entry = entries[rand(entries.length)]!;
      decide(at, [{ kind: "tweak", key: entry.key, said: `more ${fresh()}`, at: clock }]);
      at.loads.add(entry.id);
    },
    async change(at) {
      const entries = at.picks().slice(1);
      const { key, picked } = entries[rand(entries.length)]!;
      const number = /\d+/.exec(picked)?.[0];
      decide(at, [choice(key, [fresh(), number].filter(Boolean).join(" "))]);
      at.outdated.add(picked);
      for (const entry of at.picks()) if (entry.key === key) at.loads.add(entry.id);
    },
    async decide(at) {
      decide(at, [choice(`shade ${fresh()}`, rand(3) ? fresh() : `${fresh()} ${rand(2) ? 40 : 1_000 + words}`)]);
    },
    async write(at) {
      const row = `- note ${fresh()} by ${rand(2) ? "a person" : "a bot"}`;
      const rows = memoryFileRaw(at.bot).split("\n");
      const own = rows.findIndex((each) => at.written.has(each));
      const how = own < 0 ? 0 : rand(3);
      if (how) at.written.delete(rows[own]!);
      if (how < 2) at.written.add(row);
      if (how === 0) rows.splice(1 + rand(rows.length - 1), 0, row);
      else if (how === 1) rows[own] = row;
      else rows.splice(own, 1);
      at.notes = rows.join("\n");
      writeMemoryFile(at.bot, at.notes);
    },
    async start(at) {
      at.sleep.dispose();
      at.start();
    },
    async switch(at) {
      at.enabled = !at.enabled;
      // what the app does with the switch
      if (!at.enabled) await act("switch", at, () => at.sleep.back(at.bot, restingNow(at.bot)));
    },
    async sync() {},
  };

  const [a, b] = pcs;
  let editor: Pc = a;
  const large = rand(3) === 0;
  a.notes = `# Memory\n## Home\n${Array.from({ length: large ? 150 : 6 }, (_, n) => `- never move box ${word(3_000 + n)} ${"plain ".repeat(large ? 20 : 1)}\n`).join("")}`;
  writeMemoryFile(a.bot, a.notes);
  decide(a, [choice("House", `always plain, a shade or a lamp, 8 or 40 zu. ${"plain words ".repeat(24)}`)]);
  for (let n = 0; n < 9 + rand(6); n++) {
    clock += HOUR;
    decide(a, [choice(`lamp ${fresh()}`, [fresh(), [undefined, 8, 40, 2_000 + n][rand(4)]].filter(Boolean).join(" "))]);
  }
  for (const [key, picked] of [["Digest", "every morning"], ["Porch", "on if it rains"], ["Answers", "short"]] as const) {
    clock += HOUR;
    decide(a, [choice(key, picked)]);
    always.add(key);
  }
  clock += 14 * DAY;
  // two lines a version before this one moved out
  writeFileSync(join(workspaceDir(a.bot), "memory", "dreamed.md"), `# Dreamed notes\n\n## 2026-10-20 (run 00000000000000aa)\n${old.join("\n")}\n`);
  writeFileSync(join(workspaceDir(a.bot), "memory", "resting.md"), `# Resting notes\n\n## 2026-10-20 03:00:00 UTC (run 00000000000000aa)\n${old.map((line) => `- rests: note ${lineMark(line)} #00000000 | ${line} | small-unused | last used never\n`).join("")}\n(end of list)\n`);
  for (const at of pcs) at.start();
  settle();
  b.notes = memoryFileRaw(b.bot);
  for (const at of pcs) check("setup", at);

  const names = ["night", "night", "night", "return", "wake", "undo", "tweak", "change", "decide", "write", "write", "start", "switch", "sync", "sync"];
  for (let n = 0; n < 24; n++) {
    clock += HOUR + rand(4) * DAY / 2;
    const step = names[rand(names.length)]!;
    const at = pcs[rand(2)]!;
    // a second edit before the first one crossed is the sync's own matter
    const crosses = ["tweak", "change", "decide", "write", "sync"].includes(step) || rand(2) === 0;
    if (crosses) {
      settle();
      for (const each of pcs) {
        each.notes = memoryFileRaw(each.bot);
        for (const id of pcs.flatMap(({ loads }) => [...loads])) each.loads.add(id);
        each.written = new Set(editor.written);
        each.outdated = new Set(editor.outdated);
        check(`sync before ${step}`, each);
      }
      if (a.notes !== b.notes) fail("sync", a, "the notes differ on the two PCs");
      const hidden = pcs.map(({ bot }) => restingNow(bot).filter(({ kind }) => kind === "pick").map(({ id }) => id).sort().join());
      if (!b.version.old && hidden[0] !== hidden[1]) fail("sync", a, "the two PCs rest different choices");
    }
    if (["change", "write"].includes(step)) editor = at;
    await steps[step]!(at);
    if (["tweak", "change", "decide", "write", "start", "sync"].includes(step)) report.steps[step] = (report.steps[step] ?? 0) + 1;
    for (const each of pcs) check(step, each);
  }
  for (const at of pcs) at.sleep.dispose();
  return report;
}
