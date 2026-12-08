// Zero-token checks of dreaming on real notes, on a synthetic root (no real notes).
// node --test --experimental-strip-types scripts/dream-lab/live.node-test.mjs
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const { LIVE_BOTS, backUp, land, liveBots, liveFile, undo } = await import("./live.ts");
const { readTree, sha } = await import("./notes.ts");

const WINK = "61902933-8564-4a3a-9128-fe3a125fea68";
const OTHER = "22b712f1-4090-4f20-b230-f11da29d4228";
const MEMORY = ["# Memory", "", "## Pinned rules", "- Never post in a group room without asking first.", "", "## Projects", "- The garden blog moved to the new host on 03-14.", "- Kiln schedule: firing starts at 6 am, cool-down takes two days.", "- Old printer setup used the blue cable; replaced in May.", "", "## Places", "- The bakery on Elm Street opens at 7."].join("\r\n");
const BEFORE = { "MEMORY.md": MEMORY, "memory/cabin.md": "- Cabin key is under the third stone.\n" };
const AFTER = {
  "MEMORY.md": MEMORY.replace("- Old printer setup used the blue cable; replaced in May.\r\n", "").replace("- Kiln schedule: firing starts at 6 am, cool-down takes two days.", "- Kiln: see memory/kiln.md"),
  "memory/cabin.md": BEFORE["memory/cabin.md"],
  "memory/kiln.md": "- Kiln schedule: firing starts at 6 am, cool-down takes two days.\n",
};

function setup(bot = WINK) {
  const root = mkdtempSync(join(tmpdir(), "dream-live-test-"));
  const dir = join(root, "workspaces", bot);
  mkdirSync(join(dir, "memory"), { recursive: true });
  for (const [path, text] of Object.entries(BEFORE)) writeFileSync(join(dir, ...path.split("/")), text);
  writeFileSync(join(dir, "config.json"), "{}");
  return { root, dir, backups: mkdtempSync(join(tmpdir(), "dream-live-backups-")) };
}

test("only the named test bots' memory files can be written", () => {
  const { root } = setup();
  assert.deepEqual(Object.keys(LIVE_BOTS).sort(), [WINK, "bfb40619-226a-4ba3-b387-3d41d7d31549"].sort());
  assert.throws(() => liveBots([WINK, OTHER]), /refusing bot/);
  assert.throws(() => liveFile(root, OTHER, "MEMORY.md"), /refusing bot/);
  for (const path of ["config.json", "../bots.json", "memory/../../x.md", "memory/a.txt", "MEMORY.md.bak"]) assert.throws(() => liveFile(root, WINK, path), /refusing to write/);
  assert.equal(liveFile(root, WINK, "memory/kiln.md"), join(root, "workspaces", WINK, "memory", "kiln.md"));
  const other = setup(OTHER);
  const backup = backUp(join(other.backups, "backup-other-1"), { root: other.root, bot: OTHER, files: BEFORE });
  assert.throws(() => land({ root: other.root, bot: OTHER, read: BEFORE, after: AFTER, backup }), /refusing bot/);
  assert.deepEqual(readTree(other.dir), BEFORE);
});

test("a backup holds every read file with its sha-256 and is never reused", () => {
  const { root, backups } = setup();
  const dir = join(backups, "backup-wink-1");
  const backup = backUp(dir, { root, bot: WINK, files: BEFORE });
  for (const each of backup.files) assert.equal(sha(readFileSync(join(dir, "before", ...each.path.split("/")), "utf8")), each.sha256);
  assert.deepEqual(backup.files.map((each) => each.path).sort(), Object.keys(BEFORE).sort());
  assert.throws(() => backUp(dir, { root, bot: WINK, files: BEFORE }), /already exists/);
});

test("a file that changed since the read stops the bot's whole write", () => {
  const { root, dir, backups } = setup();
  const backup = backUp(join(backups, "backup-wink-1"), { root, bot: WINK, files: BEFORE });
  const added = "- the bot wrote this during the night\n";
  writeFileSync(join(dir, "memory", "cabin.md"), BEFORE["memory/cabin.md"] + added);
  const out = land({ root, bot: WINK, read: BEFORE, after: AFTER, backup });
  assert.deepEqual(out, { written: [], changed: ["memory/cabin.md"] });
  assert.equal(readFileSync(join(dir, "MEMORY.md"), "utf8"), MEMORY);
  assert.equal(existsSync(join(dir, "memory", "kiln.md")), false);
  // a side file the night would create, made by the bot meanwhile, stops it too
  writeFileSync(join(dir, "memory", "cabin.md"), BEFORE["memory/cabin.md"]);
  writeFileSync(join(dir, "memory", "kiln.md"), "- the bot's own kiln note\n");
  assert.deepEqual(land({ root, bot: WINK, read: BEFORE, after: AFTER, backup }).changed, ["memory/kiln.md"]);
});

test("undo restores the backup's exact bytes", () => {
  const { root, dir, backups } = setup();
  const backup = backUp(join(backups, "backup-wink-1"), { root, bot: WINK, files: BEFORE });
  assert.deepEqual(land({ root, bot: WINK, read: BEFORE, after: AFTER, backup }), { written: ["MEMORY.md", "memory/kiln.md"], changed: [] });
  assert.deepEqual(readTree(dir), AFTER);
  assert.equal(readFileSync(join(dir, "config.json"), "utf8"), "{}");
  const out = undo({ root, bot: WINK, dir: backup.dir });
  assert.equal(out.exact, true);
  assert.deepEqual(readTree(dir), BEFORE);
  for (const each of backup.files) assert.equal(sha(readFileSync(join(dir, ...each.path.split("/")), "utf8")), each.sha256);
});

test("undo after the bot added a line keeps that line and puts the rest back", () => {
  const { root, dir, backups } = setup();
  const backup = backUp(join(backups, "backup-wink-1"), { root, bot: WINK, files: BEFORE });
  land({ root, bot: WINK, read: BEFORE, after: AFTER, backup });
  const later = "- 12-09: the bot wrote this after the night.";
  writeFileSync(join(dir, "MEMORY.md"), `${AFTER["MEMORY.md"]}\r\n${later}`);
  const out = undo({ root, bot: WINK, dir: backup.dir });
  assert.equal(out.exact, false);
  assert.deepEqual(out.refused, undefined);
  assert.deepEqual(readTree(dir), { ...BEFORE, "MEMORY.md": `${MEMORY}\r\n${later}` });
});

test("undo refuses when a side file the night wrote changed since", () => {
  const { root, dir, backups } = setup();
  const backup = backUp(join(backups, "backup-wink-1"), { root, bot: WINK, files: BEFORE });
  land({ root, bot: WINK, read: BEFORE, after: AFTER, backup });
  writeFileSync(join(dir, "memory", "kiln.md"), `${AFTER["memory/kiln.md"]}- a later kiln note\n`);
  const out = undo({ root, bot: WINK, dir: backup.dir });
  assert.match(out.refused, /memory\/kiln\.md/);
  assert.equal(readFileSync(join(dir, "MEMORY.md"), "utf8"), AFTER["MEMORY.md"]);
});
