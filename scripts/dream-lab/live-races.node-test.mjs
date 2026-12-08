import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const { backUp, land, undo } = await import("./live.ts");
const { readTree } = await import("./notes.ts");

const BOT = "61902933-8564-4a3a-9128-fe3a125fea68";
const FIRST = "memory/a.md";
const SECOND = "memory/b.md";
const MEMORY = "MEMORY.md";
const BEFORE = { [MEMORY]: "# Memory\n- A note to file\n", [FIRST]: "- Topic A\n", [SECOND]: "- Topic B\n" };
const AFTER = { [MEMORY]: "# Memory\n- See memory/a.md\n", [FIRST]: "- Topic A\n- A note to file\n", [SECOND]: "- Topic B, revised\n" };

function setup() {
  const dir = fs.mkdtempSync(join(process.env.ORBIT_SCRATCH ?? tmpdir(), "dream-live-race-"));
  const root = join(dir, "root");
  const ws = join(root, "workspaces", BOT);
  const file = (path) => join(ws, ...path.split("/"));
  fs.mkdirSync(file("memory"), { recursive: true });
  for (const [path, value] of Object.entries(BEFORE)) fs.writeFileSync(file(path), value);
  const backup = backUp(join(dir, "backup"), { root, bot: BOT, files: BEFORE });
  return { ws, file, options: { root, bot: BOT, read: BEFORE, after: AFTER, backup } };
}

function atWrite(targets, before, after) {
  const { openSync, renameSync, writeFileSync } = fs;
  const around = (path, write) => {
    if (targets.includes(path)) before?.(path);
    const result = write();
    if (targets.includes(path)) after?.(path);
    return result;
  };
  fs.renameSync = (from, to) => around(to, () => renameSync(from, to));
  fs.writeFileSync = (path, data, options) => options?.flag === "a"
    ? writeFileSync(path, data, options)
    : around(path, () => writeFileSync(path, data, options));
  fs.openSync = (path, flags, ...args) => flags === "wx" ? around(path, () => openSync(path, flags, ...args)) : openSync(path, flags, ...args);
  syncBuiltinESMExports();
  return () => {
    Object.assign(fs, { openSync, renameSync, writeFileSync });
    syncBuiltinESMExports();
  };
}

test("a read-only second file puts the first write back in the same call", (t) => {
  const { ws, file, options } = setup();
  fs.chmodSync(file(SECOND), 0o444);
  t.after(() => fs.chmodSync(file(SECOND), 0o644));
  if (process.platform !== "win32") {
    t.after(atWrite([file(SECOND)], () => { throw Object.assign(new Error("read-only second file"), { code: "EACCES" }); }));
  }
  assert.throws(() => land(options), { code: process.platform === "win32" ? "EPERM" : "EACCES" });
  assert.deepEqual(readTree(ws), BEFORE);
});

function exitAfterFirstWrite(file, options, late) {
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { land } from ${JSON.stringify(new URL("./live.ts", import.meta.url).href)};
    ${atWrite.toString()}
    const [options, targets, late] = JSON.parse(process.argv[1]);
    atWrite(targets, (path) => { if (late) fs.appendFileSync(path, late); }, () => process.exit(86));
    land(options);
  `, JSON.stringify([options, Object.keys(AFTER).map(file), late])], { encoding: "utf8", windowsHide: true });
  assert.equal(child.status, 86, child.stderr);
}

test("undo restores the first file after the writer exits mid-night", () => {
  const { file, ws, options } = setup();
  exitAfterFirstWrite(file, options);
  const partial = readTree(ws);
  assert.equal(undo({ root: options.root, bot: BOT, dir: options.backup.dir }).exact, true);
  assert.deepEqual(partial, { ...BEFORE, [FIRST]: AFTER[FIRST] });
  assert.deepEqual(readTree(ws), BEFORE);
  assert.equal(fs.readdirSync(ws).some((name) => name.startsWith(".dream-")), false);
});

test("landing carries late lines in MEMORY.md and in a side file", (t) => {
  const { file, ws, options } = setup();
  const late = "- A late note\n";
  const targets = [file(FIRST), file(MEMORY)];
  const appended = new Set();
  t.after(atWrite(targets, (path) => {
    if (appended.has(path)) return;
    appended.add(path);
    fs.appendFileSync(path, late);
  }));
  land(options);
  for (const path of [FIRST, MEMORY]) assert.equal(fs.readFileSync(file(path), "utf8"), AFTER[path] + late);
  const undone = undo({ root: options.root, bot: BOT, dir: options.backup.dir });
  assert.equal(undone.refused, undefined);
  assert.equal(undone.exact, false);
  assert.deepEqual(readTree(ws), { ...BEFORE, [FIRST]: BEFORE[FIRST] + late, [MEMORY]: BEFORE[MEMORY] + late });
});

test("undo recovers an append from the pin if the writer exits at the rename", () => {
  const { file, ws, options } = setup();
  const late = "- Late before exit\n";
  exitAfterFirstWrite(file, options, late);
  const undone = undo({ root: options.root, bot: BOT, dir: options.backup.dir });
  assert.equal(undone.refused, undefined);
  assert.deepEqual(readTree(ws), { ...BEFORE, [FIRST]: BEFORE[FIRST] + late });
});

test("a late rewrite rolls back the night and preserves the rewritten file", (t) => {
  const { file, ws, options } = setup();
  const edit = "- The bot rewrote Topic B\n";
  const target = file(SECOND);
  const { writeFileSync } = fs;
  t.after(atWrite([target], () => writeFileSync(target, edit)));
  assert.throws(() => land(options), /changed during the write/);
  assert.deepEqual(readTree(ws), { ...BEFORE, [SECOND]: edit });
});

test("a stale owner save to an already-written side file rolls back the whole night", (t) => {
  const { file, ws, options } = setup();
  const edit = BEFORE[FIRST] + "- A separate owner note\n";
  const { writeFileSync } = fs;
  let save = true;
  t.after(atWrite([file(MEMORY)], () => {
    if (!save) return;
    save = false;
    writeFileSync(file(FIRST), edit);
  }));
  assert.throws(() => land(options), /changed during the write/);
  assert.deepEqual(readTree(ws), { ...BEFORE, [FIRST]: edit });
});

test("a late same-line extension to a rewritten file refuses the night", (t) => {
  const { file, ws, options } = setup();
  const before = { ...BEFORE, [SECOND]: BEFORE[SECOND].trimEnd() };
  const target = file(SECOND);
  fs.writeFileSync(target, before[SECOND]);
  const backup = backUp(join(options.backup.dir, "..", "no-break"), { root: options.root, bot: BOT, files: before });
  const tail = " extended on the same line\n";
  t.after(atWrite([target], () => fs.appendFileSync(target, tail)));
  assert.throws(() => land({ ...options, read: before, backup }), /changed during the write/);
  assert.deepEqual(readTree(ws), { ...before, [SECOND]: before[SECOND] + tail });
});

test("a side file created in the gap is never replaced", (t) => {
  const { file, ws, options } = setup();
  const path = "memory/new.md";
  const edit = "- A note the bot created\n";
  const target = file(path);
  const { writeFileSync } = fs;
  t.after(atWrite([target], () => writeFileSync(target, edit)));
  assert.throws(() => land({ ...options, after: { ...AFTER, [path]: "- Planned topic\n" } }), { code: "EEXIST" });
  assert.deepEqual(readTree(ws), { ...BEFORE, [path]: edit });
});

test("undo brings back a deleted side file", () => {
  const { ws, options } = setup();
  const after = { ...AFTER };
  delete after[SECOND];
  land({ ...options, after });
  assert.deepEqual(readTree(ws), after);
  assert.equal(undo({ root: options.root, bot: BOT, dir: options.backup.dir }).exact, true);
  assert.deepEqual(readTree(ws), BEFORE);
});

test("a plan to delete a side file refuses if the owner appended to it", () => {
  const { file, ws, options } = setup();
  const after = { ...AFTER };
  delete after[SECOND];
  const appended = BEFORE[SECOND] + "- The owner still needs this file\n";
  fs.writeFileSync(file(SECOND), appended);
  assert.deepEqual(land({ ...options, after }), { written: [], changed: [SECOND] });
  assert.deepEqual(readTree(ws), { ...BEFORE, [SECOND]: appended });
});
