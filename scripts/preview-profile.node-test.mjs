import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { seedPreview } from "./preview-profile.mjs";

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), "wink-copy-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const source = join(home, ".orbit");
  const desktop = join(home, "Wink Preview");
  const data = join(desktop, "data");
  await mkdir(data, { recursive: true });
  await mkdir(join(source, "workspaces", "garden"), { recursive: true });
  await mkdir(join(source, "attachments"));
  await writeFile(join(source, "attachments", "photo"), "picture");
  const memory = join("workspaces", "garden", "MEMORY.md");
  await writeFile(join(source, memory), "one note");
  return { home, source, desktop, data, memory };
}

test("first run copies a live WAL database and memory once, without following links", async t => {
  const { home, source, desktop, data, memory } = await fixture(t);
  await symlink(join(source, "workspaces"), join(source, "link"), "junction");
  const db = new DatabaseSync(join(source, "messages.db"));
  try {
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE chat(body); INSERT INTO chat VALUES ('hello')");
    const before = await readFile(join(source, "messages.db-wal"));
    await seedPreview(home, desktop);
    assert.deepEqual(await readFile(join(source, "messages.db-wal")), before);
    const copied = new DatabaseSync(join(data, "messages.db"));
    try {
      assert.equal(copied.prepare("SELECT body FROM chat").get().body, "hello");
    } finally {
      copied.close();
    }
    assert.ok(!(await readdir(data)).includes("link"));
    assert.equal(await readFile(join(data, "attachments", "photo"), "utf8"), "picture");
    assert.equal(await readFile(join(data, memory), "utf8"), "one note");
    await writeFile(join(data, memory), "preview edit");
    await seedPreview(home, desktop);
    assert.equal(await readFile(join(data, memory), "utf8"), "preview edit");
    assert.equal(await readFile(join(source, memory), "utf8"), "one note");
  } finally {
    db.close();
  }
});

test("large copies retain working data and redirect saved paths in the copy only", async t => {
  const { home, source, desktop, data, memory } = await fixture(t);
  const bots = JSON.stringify([{ cwd: join(source, "workspaces", "garden") }]);
  await writeFile(join(source, "bots.json"), bots);
  await writeFile(join(source, "profile-sync.json"), JSON.stringify({ folder: source }));
  await seedPreview(home, desktop, 5);
  assert.ok(!(await readdir(data)).includes("attachments"));
  assert.equal(await readFile(join(data, memory), "utf8"), "one note");
  assert.equal(JSON.parse(await readFile(join(data, "bots.json")))[0].cwd, join(data, "workspaces", "garden"));
  assert.equal(JSON.parse(await readFile(join(data, "profile-sync.json"))).folder, null);
  assert.equal(await readFile(join(source, "bots.json"), "utf8"), bots);
});

test("the copy cannot run routines, phone access or the team relay as this PC", async t => {
  const { home, source, desktop, data } = await fixture(t);
  const daily = { id: "brief", name: "Brief", prompt: "Summarize", botId: "b1", runOn: "maus", enabled: true, schedule: { type: "daily", time: "09:00", weekdays: [1] }, durationMinutes: 30, nextRunAt: 1, createdAt: 1, updatedAt: 1 };
  const wake = { ...daily, id: "wake", name: "Wake", wake: true, schedule: { type: "once", at: 5 }, nextRunAt: 5 };
  const run = { id: "waiting", routineId: "brief", routineName: "Brief", botId: "b1", runOn: "maus", status: "queued", scheduledFor: 1 };
  const routines = JSON.stringify({ routines: [daily, wake], runs: [run, { ...run, id: "done", status: "completed" }], wakeCardsFlagged: true });
  const config = JSON.stringify({ phoneRelay: { base: "team.example", enabled: true }, profile: { name: "Owner" } });
  await writeFile(join(source, "routines.json"), routines);
  await writeFile(join(source, "config.json"), config);
  await seedPreview(home, desktop);
  const copied = JSON.parse(await readFile(join(data, "routines.json")));
  assert.deepEqual(copied.routines.map(({ id, enabled, nextRunAt }) => [id, enabled, nextRunAt]), [["brief", false, null]]);
  assert.deepEqual(copied.runs.map(({ id, status }) => [id, status]), [["waiting", "cancelled"], ["done", "completed"]]);
  assert.equal(copied.wakeCardsFlagged, true);
  const settings = JSON.parse(await readFile(join(data, "config.json")));
  assert.deepEqual(settings.phoneRelay, { base: "team.example", enabled: false });
  assert.equal(settings.profile.name, "Owner");
  assert.equal(await readFile(join(source, "routines.json"), "utf8"), routines);
  assert.equal(await readFile(join(source, "config.json"), "utf8"), config);
});

test("existing Preview data is never overlaid", async t => {
  const { home, desktop, data } = await fixture(t);
  await writeFile(join(data, "bots.json"), "[]");
  await seedPreview(home, desktop);
  assert.deepEqual(await readdir(data), ["bots.json"]);
});
